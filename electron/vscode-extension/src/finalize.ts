/**
 * Finalize from the editor: the `Agent Hub: Finalize` command, a status bar
 * item that follows the run, and a notification when it finishes. Starting
 * and cancelling go to Electron main over the bridge, which calls the
 * session's Hub; state comes from the ship state store.
 */
import * as vscode from 'vscode';
import {
  isFinalizeLevel,
  isPlainWebUrl,
  type FinalizeLevel,
  type ShipReviewEngine,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import {
  createRunNotifier,
  engineRetryItems,
  finalizePhase,
  keepEngineItems,
  finalizeStatus,
  levelPickItems,
  mergeEnd,
  mergedShowLeft,
  runInProgress,
  type EngineRetryItem,
  type FinalizeNotice,
  type FinalizeStarting,
  type KeepEngineItem,
  type LevelPickItem,
} from './finalize-status.js';
import type { ShipStateStore } from './ship-state.js';

export const FINALIZE_COMMAND = 'agentHub.finalize';

/** How long the status bar says "starting" before giving up on the run showing up. */
export const STARTING_TIMEOUT_MS = 3 * 60_000;

const NOT_CONNECTED = 'Agent Hub: this editor is not connected to an Agent Hub session.';
const OTHER_ENGINE = 'Review with another engine';

export interface FinalizeDeps {
  send: BridgeSend | null;
  shipState: ShipStateStore;
  /** Show the session chat in the panel, where the Finalize timeline is. */
  focusChat(): Promise<void>;
}

export function registerFinalize(context: vscode.ExtensionContext, deps: FinalizeDeps): void {
  const { send, shipState } = deps;
  const notifier = createRunNotifier(context.workspaceState);
  let starting: (FinalizeStarting & { previousRunId: string | null }) | null = null;
  let startingTimer: ReturnType<typeof setTimeout> | null = null;

  // Beside the card and branch item (priority 100), never in its slot.
  const item = vscode.window.createStatusBarItem(
    'agentHub.finalize',
    vscode.StatusBarAlignment.Left,
    99,
  );
  item.name = 'Agent Hub Finalize';

  function clearStarting(): void {
    starting = null;
    if (startingTimer) clearTimeout(startingTimer);
    startingTimer = null;
  }

  // Brings the status bar back to idle once "PR #N merged" has shown.
  let mergedTimer: ReturnType<typeof setTimeout> | null = null;
  // When this window first saw each run's PR merged; the display counts from there.
  const mergedSeen = new Map<string, number>();

  function render(): void {
    if (mergedTimer) clearTimeout(mergedTimer);
    mergedTimer = null;
    const run = shipState.current()?.run;
    const now = Date.now();
    if (run && mergeEnd(run) === 'merged' && !mergedSeen.has(run.id)) mergedSeen.set(run.id, now);
    const seenAt = run ? (mergedSeen.get(run.id) ?? null) : null;
    const left = run && !starting ? mergedShowLeft(run, now, seenAt) : 0;
    if (left > 0) mergedTimer = setTimeout(render, left + 50);
    const view = finalizeStatus(shipState.current(), starting, now, seenAt);
    item.text = view.text;
    item.tooltip = view.tooltip;
    item.command = view.clickStarts ? FINALIZE_COMMAND : 'agentHub.focusChat';
    item.backgroundColor =
      view.tone === 'error'
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : view.tone === 'warning'
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined;
  }

  async function notify(notice: FinalizeNotice): Promise<void> {
    const offer = notice.reviewEngine;
    if (offer?.engineChoices.length) {
      const choice = await vscode.window.showErrorMessage(
        notice.message,
        OTHER_ENGINE,
        'View details',
      );
      if (choice === OTHER_ENGINE) await finalize();
      if (choice === 'View details') await deps.focusChat();
      return;
    }
    if (notice.prUrl && isPlainWebUrl(notice.prUrl)) {
      const choice = await vscode.window.showInformationMessage(notice.message, 'Open PR');
      if (choice === 'Open PR') await vscode.env.openExternal(vscode.Uri.parse(notice.prUrl));
      return;
    }
    const show =
      notice.severity === 'error'
        ? vscode.window.showErrorMessage
        : notice.severity === 'warning'
          ? vscode.window.showWarningMessage
          : vscode.window.showInformationMessage;
    const action = notice.severity === 'info' ? 'View in panel' : 'View details';
    const choice = await show(notice.message, action);
    if (choice === action) await deps.focusChat();
  }

  async function refused(verb: string, message: string): Promise<void> {
    const choice = await vscode.window.showErrorMessage(
      `Agent Hub: Finalize ${verb}. ${message}`,
      'Open panel',
    );
    if (choice === 'Open panel') await deps.focusChat();
  }

  /** A start being sent from this window, or accepted with its run not in the state yet. */
  let startInFlight = false;

  function runNowInProgress(): boolean {
    if (startInFlight || starting) return true;
    const run = shipState.current()?.run;
    return !!run && runInProgress(run);
  }

  /** Every path that finds a run in progress ends here instead of starting another. */
  async function offerInProgress(): Promise<void> {
    const latest = shipState.current()?.run;
    const run = latest && runInProgress(latest) ? latest : null;
    const phase = run ? (finalizePhase(run) ?? 'queued') : null;
    // Until the run shows up there is nothing to cancel yet.
    const actions = run ? ['View progress', 'Cancel run'] : ['View progress'];
    const choice = await vscode.window.showInformationMessage(
      `Agent Hub: Finalize is already running${phase ? ` (${phase})` : ''}.`,
      ...actions,
    );
    if (choice === 'View progress') await deps.focusChat();
    if (choice === 'Cancel run' && send) {
      const reply = await send({ type: 'cancelFinalize' });
      if (!reply.ok) await refused('was not cancelled', reply.message);
    }
  }

  /**
   * After a machine review could not start its engine, the person picks
   * another one (or Finalize as before); Finalize never switches on its own.
   * Undefined: dismissed. Null: Finalize as before.
   */
  async function pickReviewEngine(
    offer: ShipReviewEngine,
  ): Promise<{ engine: string; remember: boolean } | null | undefined> {
    const picked = await vscode.window.showQuickPick<EngineRetryItem & vscode.QuickPickItem>(
      engineRetryItems(offer),
      {
        title: 'Agent Hub: Finalize',
        placeHolder: `${offer.message} Review with which engine?`,
        ignoreFocusOut: true,
      },
    );
    if (!picked) return undefined;
    if (!picked.engine) return null;
    const keep = await vscode.window.showQuickPick<KeepEngineItem & vscode.QuickPickItem>(
      keepEngineItems(picked.engine, offer.machine),
      { placeHolder: picked.label, ignoreFocusOut: true },
    );
    if (!keep) return undefined;
    return { engine: picked.engine, remember: keep.keep };
  }

  async function finalize(): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    // Also a run about to push on its own: a new start would race it, and the
    // level change before a start would change what that push does.
    if (runNowInProgress()) return offerInProgress();
    const context = await send({ type: 'context' });
    const current = context.ok ? (context.context?.finalizeLevel ?? null) : null;
    const offer = shipState.current()?.run?.reviewEngine;
    if (offer?.engineChoices.length) {
      const engine = await pickReviewEngine(offer);
      if (engine === undefined) return;
      if (engine) {
        // The same run again with another review engine, at the level it had.
        const runLevel = shipState.current()?.run?.level;
        const level: FinalizeLevel = isFinalizeLevel(current)
          ? current
          : isFinalizeLevel(runLevel)
            ? runLevel
            : 'manual';
        return startRun(level, engine);
      }
    }
    const picked = await vscode.window.showQuickPick<LevelPickItem & vscode.QuickPickItem>(
      levelPickItems(current),
      {
        title: 'Agent Hub: Finalize',
        placeHolder: 'How far should Finalize go?',
        ignoreFocusOut: true,
      },
    );
    if (!picked) return;
    return startRun(picked.level, null);
  }

  async function startRun(
    level: FinalizeLevel,
    engine: { engine: string; remember: boolean } | null,
  ): Promise<void> {
    if (!send) return;
    // A run may have started from the panel or automation while a picker was open.
    if (runNowInProgress()) return offerInProgress();
    // Taken before the request: the new run's state can arrive before the reply.
    const previousRunId = shipState.current()?.run?.id ?? null;
    startInFlight = true;
    let reply: Awaited<ReturnType<BridgeSend>>;
    try {
      reply = await send(
        engine
          ? {
              type: 'startFinalize',
              level,
              reviewerEngine: engine.engine,
              rememberReviewerEngine: engine.remember,
            }
          : { type: 'startFinalize', level },
      );
    } finally {
      startInFlight = false;
    }
    if (!reply.ok) {
      // Main read the Hub and found a run in progress; it changed nothing.
      if (reply.error === 'run-in-progress') return offerInProgress();
      await refused('did not start', reply.message);
      return;
    }
    notifier.expectNewRun(previousRunId);
    const latest = shipState.current();
    const latestRunId = latest?.run?.id ?? null;
    if (latestRunId !== previousRunId && latest) {
      // The new run's state came in before this reply, possibly already over:
      // look at it again now that it counts as this window's run.
      const notice = notifier.observe(latest);
      if (notice) void notify(notice);
    } else {
      // No new run yet: say it is starting until it shows up.
      clearStarting();
      starting = { status: reply.finalize?.status ?? 'queued', previousRunId };
      startingTimer = setTimeout(() => {
        clearStarting();
        render();
      }, STARTING_TIMEOUT_MS);
    }
    render();
    // The hand-off says what happens next; a queued run speaks through the status bar.
    if (reply.finalize?.message && reply.finalize.status === 'handing_off') {
      void vscode.window.showInformationMessage(`Agent Hub: ${reply.finalize.message}`);
    }
  }

  const listener = shipState.onDidChange((next) => {
    if (starting && next.run && next.run.id !== starting.previousRunId) clearStarting();
    render();
    const notice = notifier.observe(next);
    if (notice) void notify(notice);
  });

  render();
  // The app bar displays Finalize. Its command, notifications and pickers remain available.

  context.subscriptions.push(
    item,
    listener,
    vscode.commands.registerCommand(FINALIZE_COMMAND, () => finalize()),
    { dispose: clearStarting },
    { dispose: () => mergedTimer && clearTimeout(mergedTimer) },
  );
}
