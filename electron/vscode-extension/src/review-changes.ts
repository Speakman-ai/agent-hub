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
import type { ShipOnDemandReview } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { REVIEW_COMMANDS } from './review-threads.js';
import type { ShipStateStore } from './ship-state.js';

export const REVIEW_CHANGES_COMMANDS = {
  reviewChanges: 'agentHub.reviewChanges',
  cancelReview: 'agentHub.cancelReview',
} as const;

const NOT_CONNECTED = 'Agent Hub: this editor is not connected to an Agent Hub session.';
const SHOW_FINDINGS = 'Show findings';
const CANCEL = 'Cancel review';
const OTHER_ENGINE = 'Review with another engine';

const ENGINE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'codex-cli': 'Codex',
  'cursor-agent': 'Cursor',
  'grok-cli': 'Grok',
};

export function engineName(engine: string): string {
  return ENGINE_LABELS[engine] ?? engine;
}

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

/** The notification for a review that ended; null while it runs. */
export function reviewSummary(review: ShipOnDemandReview): string | null {
  const n = review.findingCount;
  switch (review.status) {
    case 'running':
      return null;
    case 'approved':
      return n
        ? `On-demand review approved, with ${plural(n, 'note')}.`
        : 'On-demand review approved. No findings.';
    case 'changes_requested':
      return `On-demand review: ${plural(n, 'finding')}.`;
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
}

export function registerReviewChanges(
  context: vscode.ExtensionContext,
  deps: ReviewChangesDeps,
): { render(): void } {
  const { send, shipState } = deps;
  const now = deps.now ?? Date.now;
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
      review.ranOn ? ` on ${review.ranOn}` : ''
    }. Nothing is committed or pushed. Click to cancel.`;
    item.show();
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

  async function reviewChanges(
    opts: { engine?: string; rememberEngine?: boolean } = {},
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
    const reply = await send(
      opts.engine
        ? { type: 'startReview', engine: opts.engine, rememberEngine: opts.rememberEngine === true }
        : { type: 'startReview' },
    );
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
    vscode.commands.registerCommand(REVIEW_CHANGES_COMMANDS.cancelReview, () => cancel()),
  );
  return { render };
}
