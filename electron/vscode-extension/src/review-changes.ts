/**
 * `Agent Hub: Review changes`: an on-demand review of the session's current
 * changes, uncommitted work included, by the project's reviewer on this
 * machine. Nothing is committed or pushed and no Finalize run is created.
 *
 * Starting and cancelling go to Electron main over the bridge, which calls
 * the session's Hub. Progress comes from the ship state: a status bar item
 * shows the elapsed time while the review runs (click to cancel), and one
 * notification sums up each review when it ends. The findings themselves are
 * comment threads and checks view entries (review-threads.ts).
 */
import * as vscode from 'vscode';
import {
  shipDiffOnlyLabel,
  type ShipOnDemandReview,
  type ShipReviewBranch,
  type ShipReviewBranches,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { engineLabel } from './finalize-status.js';
import { REVIEW_COMMANDS } from './review-threads.js';
import type { ShipStateStore } from './ship-state.js';

export const REVIEW_CHANGES_COMMANDS = {
  reviewChanges: 'agentHub.reviewChanges',
  reviewChangesAgainst: 'agentHub.reviewChangesAgainst',
  cancelReview: 'agentHub.cancelReview',
} as const;

const NOT_CONNECTED = 'Agent Hub: this editor is not connected to an Agent Hub session.';
const SHOW_FINDINGS = 'Show findings';
const CANCEL = 'Cancel review';
const OTHER_ENGINE = 'Review with another engine';

export const engineName = engineLabel;

/** `m:ss`, or `h:mm:ss` past an hour. */
export function elapsedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `against release/2.3 (origin)`, `against wip (local only)`, `against main`, or empty. */
export function baseText(
  review: Pick<ShipOnDemandReview, 'baseBranch' | 'baseSource' | 'baseRemote'>,
): string {
  if (!review.baseBranch) return '';
  const where =
    review.baseSource === 'remote'
      ? ` (${review.baseRemote || 'origin'})`
      : review.baseSource === 'local'
        ? ' (local only)'
        : '';
  return `against ${review.baseBranch}${where}`;
}

/** What the branch quick pick returns: a branch or the project default. */
export type BranchPickItem = vscode.QuickPickItem & {
  pick: { kind: 'branch'; name: string } | { kind: 'default' };
};

/** How long typing waits before the Hub is asked for matching branches. */
export const BRANCH_SEARCH_DELAY_MS = 250;

function branchDetail(b: ShipReviewBranch): string {
  return [
    b.isDefault ? 'default' : null,
    b.remembered ? 'last used' : b.recent ? 'recent' : null,
    b.remotes?.length ? b.remotes.join(', ') : b.remote ? 'remote' : b.local ? 'local only' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The quick pick entries for Review changes against...: the way back to the
 * default first when a choice is remembered, then the branches the Hub
 * matched, then the typed name when it is not one of them. The Hub already
 * searched, so every entry stays shown whatever the editor's own filter says.
 */
export function branchPickItems(list: ShipReviewBranches, typed = ''): BranchPickItem[] {
  const items: BranchPickItem[] = [];
  if (list.baseChoice) {
    items.push({
      label: `$(discard) Use project default${list.defaultBranch ? ` (${list.defaultBranch})` : ''}`,
      pick: { kind: 'default' },
      alwaysShow: true,
    });
  }
  for (const b of list.branches) {
    items.push({
      label: `$(git-branch) ${b.name}`,
      description: branchDetail(b),
      // Picking the default branch is the same as Use project default.
      pick: b.isDefault ? { kind: 'default' } : { kind: 'branch', name: b.name },
      alwaysShow: true,
    });
  }
  const name = typed.trim();
  if (name && !list.branches.some((b) => b.name === name)) {
    items.push({
      label: `$(edit) Review against ${name}`,
      description: 'not listed; refused if it does not exist',
      pick: { kind: 'branch', name },
      alwaysShow: true,
    });
  }
  return items;
}

/** The notification for a review that ended; null while it runs. */
export function reviewSummary(review: ShipOnDemandReview): string | null {
  const text = reviewResultText(review);
  if (!text) return null;
  const ran = review.status === 'approved' || review.status === 'changes_requested';
  const diffOnly = ran ? shipDiffOnlyLabel(review.diffOnly) : null;
  return diffOnly ? `${text} ${diffOnly}` : text;
}

function reviewResultText(review: ShipOnDemandReview): string | null {
  const n = review.findingCount;
  switch (review.status) {
    case 'running':
      return null;
    case 'approved': {
      const against = baseText(review);
      const head = `On-demand review${against ? ` ${against}` : ''}`;
      return n ? `${head} approved, with ${plural(n, 'note')}.` : `${head} approved. No findings.`;
    }
    case 'changes_requested': {
      const against = baseText(review);
      return `On-demand review${against ? ` ${against}` : ''}: ${plural(n, 'finding')}.`;
    }
    case 'no_changes':
      return review.message ?? 'Nothing to review: there are no changes.';
    case 'cancelled':
      return 'On-demand review cancelled.';
    case 'failed':
      return `On-demand review did not finish: ${review.message ?? 'unknown error'}`;
  }
}

export interface ReviewChangesDeps {
  send: BridgeSend | null;
  shipState: ShipStateStore;
  /** Clock for the elapsed time; tests pass a fixed one. */
  now?: () => number;
  /** Delay before typing asks the Hub for matching branches; tests pass 0. */
  branchSearchDelayMs?: number;
}

export function registerReviewChanges(
  context: vscode.ExtensionContext,
  deps: ReviewChangesDeps,
): { render(): void } {
  const { send, shipState } = deps;
  const now = deps.now ?? Date.now;
  const searchDelay = deps.branchSearchDelayMs ?? BRANCH_SEARCH_DELAY_MS;
  const item = vscode.window.createStatusBarItem(
    'agentHub.review',
    vscode.StatusBarAlignment.Left,
    98,
  );
  item.name = 'Agent Hub review';
  item.command = REVIEW_CHANGES_COMMANDS.cancelReview;

  /** Reviews seen running in this window; each gets one notification when it ends. */
  const watching = new Set<string>();

  const running = (): ShipOnDemandReview | null => {
    const review = shipState.current()?.onDemandReview ?? null;
    return review?.status === 'running' ? review : null;
  };

  function render(): void {
    const review = running();
    if (!review) {
      item.hide();
      return;
    }
    const started = Date.parse(review.startedAt);
    const elapsed = Number.isNaN(started) ? '' : ` ${elapsedText(now() - started)}`;
    item.text = `$(sync~spin) Reviewing${elapsed}`;
    item.tooltip = `On-demand review of the current changes${
      review.baseBranch ? ` against ${review.baseBranch}` : ''
    }${review.ranOn ? ` on ${review.ranOn}` : ''}. Nothing is committed or pushed. Click to cancel.`;
    // Review progress appears in the app status bar; commands remain registered.
  }

  async function notify(review: ShipOnDemandReview): Promise<void> {
    const text = reviewSummary(review);
    if (!text) return;
    const show =
      review.status === 'failed'
        ? vscode.window.showWarningMessage
        : vscode.window.showInformationMessage;
    const choices = review.status === 'failed' ? (review.engineChoices ?? null) : null;
    const actions = [
      ...(review.findingCount > 0 ? [SHOW_FINDINGS] : []),
      ...(choices?.length ? [OTHER_ENGINE] : []),
    ];
    const picked = await show(`Agent Hub: ${text}`, ...actions);
    if (picked === SHOW_FINDINGS) {
      await vscode.commands.executeCommand(REVIEW_COMMANDS.showFindings);
    } else if (picked === OTHER_ENGINE && choices) {
      await reviewWithOtherEngine(choices, review.ranOn);
    }
  }

  /**
   * The person picks the engine, and whether to keep it for this machine.
   * The review never switches engine on its own.
   */
  async function reviewWithOtherEngine(choices: string[], machine: string | null): Promise<void> {
    const engine = await vscode.window.showQuickPick(
      choices.map((id) => ({ label: engineName(id), id })),
      { placeHolder: 'Review with which engine?' },
    );
    if (!engine) return;
    let rememberEngine = false;
    if (machine) {
      const keep = await vscode.window.showQuickPick(
        [
          { label: 'Just this review', keep: false },
          { label: `Use ${engine.label} for every review on ${machine}`, keep: true },
        ],
        { placeHolder: `Run this review with ${engine.label}` },
      );
      if (!keep) return;
      rememberEngine = keep.keep;
    }
    await reviewChanges({ engine: engine.id, rememberEngine });
  }

  function onState(): void {
    const review = shipState.current()?.onDemandReview ?? null;
    if (review?.status === 'running') watching.add(review.id);
    else if (review && watching.delete(review.id)) void notify(review);
    render();
  }

  async function cancel(): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    const reply = await send({ type: 'cancelReview' });
    if (!reply.ok) void vscode.window.showInformationMessage(`Agent Hub: ${reply.message}`);
  }

  /**
   * Review changes against...: the branches from the machine with the code,
   * the remembered one first, or a typed name. The Hub refuses one that does
   * not exist.
   */
  async function reviewChangesAgainst(): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    const reply = await send({ type: 'reviewBranches' });
    if (!reply.ok) {
      void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
      return;
    }
    const list: ShipReviewBranches = reply.branches ?? {
      supported: false,
      message: null,
      defaultBranch: null,
      baseChoice: null,
      branches: [],
    };
    const picked = await pickBranch(list);
    if (!picked) return;
    await reviewChanges({ baseBranch: picked.kind === 'default' ? null : picked.name });
  }

  /**
   * The branch quick pick. Typing asks the Hub for matching branches, so
   * branches past the first page are found too; an answer to older text is
   * dropped. Resolves with the pick, or null when closed.
   */
  function pickBranch(first: ShipReviewBranches): Promise<BranchPickItem['pick'] | null> {
    const qp = vscode.window.createQuickPick<BranchPickItem>();
    qp.matchOnDescription = true;
    qp.placeholder =
      first.supported || !first.message
        ? 'Search or type the branch to review against'
        : first.message;
    let list = first;
    let asked = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const render = () => {
      qp.items = branchPickItems(list, qp.value);
    };
    const search = async (value: string, mine: number) => {
      qp.busy = true;
      const query = value.trim();
      const reply = await send!({ type: 'reviewBranches', ...(query ? { query } : {}) });
      if (mine !== asked) return;
      qp.busy = false;
      if (reply.ok && reply.branches) list = reply.branches;
      render();
    };
    qp.onDidChangeValue((value) => {
      if (timer) clearTimeout(timer);
      render();
      if (!list.supported) return;
      const mine = ++asked;
      timer = setTimeout(() => void search(value, mine), searchDelay);
    });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (pick: BranchPickItem['pick'] | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        asked++;
        resolve(pick);
      };
      qp.onDidAccept(() => {
        finish(qp.selectedItems[0]?.pick ?? null);
        qp.hide();
      });
      qp.onDidHide(() => {
        finish(null);
        qp.dispose();
      });
      render();
      qp.show();
    });
  }

  async function reviewChanges(
    opts: { engine?: string; rememberEngine?: boolean; baseBranch?: string | null } = {},
  ): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    if (running()) {
      const picked = await vscode.window.showInformationMessage(
        'Agent Hub: an on-demand review is already running for this session.',
        CANCEL,
      );
      if (picked === CANCEL) await cancel();
      return;
    }
    const reply = await send({
      type: 'startReview',
      ...(opts.engine ? { engine: opts.engine, rememberEngine: opts.rememberEngine === true } : {}),
      ...(opts.baseBranch !== undefined ? { baseBranch: opts.baseBranch } : {}),
    });
    if (!reply.ok) {
      void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
      return;
    }
    const review = reply.review;
    if (review?.status === 'running') {
      watching.add(review.id);
      if (reply.alreadyRunning) {
        void vscode.window.showInformationMessage(
          'Agent Hub: an on-demand review is already running for this session.',
        );
      }
    } else if (review) {
      // It ended before the reply came back (nothing to review, refused on the machine).
      void notify(review);
    }
    render();
  }

  const current = shipState.current()?.onDemandReview;
  if (current?.status === 'running') watching.add(current.id);
  render();
  // The elapsed time.
  const timer = setInterval(() => {
    if (running()) render();
  }, 1_000);

  context.subscriptions.push(
    item,
    { dispose: () => clearInterval(timer) },
    shipState.onDidChange(() => onState()),
    vscode.commands.registerCommand(REVIEW_CHANGES_COMMANDS.reviewChanges, () => reviewChanges()),
    vscode.commands.registerCommand(REVIEW_CHANGES_COMMANDS.reviewChangesAgainst, () =>
      reviewChangesAgainst(),
    ),
    vscode.commands.registerCommand(REVIEW_CHANGES_COMMANDS.cancelReview, () => cancel()),
  );
  return { render };
}
