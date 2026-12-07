import type { ActiveChatProcess } from './active-chat-process.js';
import { markSessionTermination } from './process-termination.js';
import type { ProcessTerminationReason } from './process-termination.js';
import { sessionModeChanged } from './session-mode.js';
import { requestReactChainCancel } from './react-chain-cancel.js';
import { abortBrowserLogin } from './browser-login-handoff.js';
import { abortChromeConnect } from './chrome-extension/chrome-connect-handoff.js';
import { abortApprovalsForSession } from './approval-requests.js';

/** How long a SIGTERMed CLI gets to exit before Stop escalates to SIGKILL. */
export const CANCEL_SIGKILL_GRACE_MS = 5000;

export interface SessionChatCancelDeps {
  sessionId: string;
  activeProcesses: Map<string, ActiveChatProcess>;
  /** Injectable for tests; defaults to `setTimeout`. */
  scheduleEscalation?: (fn: () => void, ms: number) => unknown;
  /** Recorded so the close handler explains why the run stopped. Defaults to `user_cancel`. */
  reason?: Extract<ProcessTerminationReason, 'user_cancel' | 'mode_change'>;
}

/**
 * WebSocket `cancel` / Stop: SIGTERM the in-flight CLI for this session.
 * Marks `user_cancel` so the chat `close` handler can log source + system line.
 *
 * Always requests a ReAct chain-cancel — even when no CLI process is active.
 * Stop can land between turns (host actions running in the close handler, or
 * the setImmediate gap before the next auto-continuation spawns) where the
 * SIGTERM has nothing to kill; the flag is what stops the chain in that window.
 *
 * SIGTERM alone is not enough. Every terminal frame the client needs to leave
 * its streaming state is emitted from the chat `close` handler, so a child that
 * traps or blocks SIGTERM leaves the session spinning forever with no way back
 * short of a reload. Escalate to SIGKILL — which cannot be caught — once the
 * grace window passes and the child is still registered (the `close` handler
 * removes it, so a live entry means it never exited).
 */
export function cancelSessionChatRun(deps: SessionChatCancelDeps): void {
  const { sessionId, activeProcesses } = deps;
  const proc = activeProcesses.get(sessionId);
  // The reason rides on the chain flag whether or not a process is still
  // registered: a registered process may already have exited (its close
  // handler is still cleaning up) and will not report a signal. Whichever path
  // writes the cancel line takes the notice, so it is written once.
  requestReactChainCancel(sessionId, deps.reason);
  // A turn parked on a sign-in handoff or an approval has no CLI to kill;
  // release it.
  abortBrowserLogin(sessionId, 'stopped');
  abortChromeConnect(sessionId, 'the user stopped this turn');
  abortApprovalsForSession(sessionId, 'stopped');
  if (!proc) return;
  const reason = deps.reason ?? 'user_cancel';
  markSessionTermination(sessionId, reason);
  console.info(`[chat] ${reason}: sending SIGTERM session=${sessionId}`);
  proc.kill('SIGTERM');

  const schedule = deps.scheduleEscalation ?? ((fn, ms) => setTimeout(fn, ms).unref?.());
  schedule(() => {
    if (activeProcesses.get(sessionId) !== proc) return;
    console.warn(
      `[chat] ${reason}: SIGTERM ignored after ${CANCEL_SIGKILL_GRACE_MS}ms, escalating to SIGKILL session=${sessionId}`,
    );
    proc.kill('SIGKILL');
  }, CANCEL_SIGKILL_GRACE_MS);
}

export type ModeSnapshot = { session_mode?: string | null; ask_mode?: number | null };

/**
 * Decide, right before a turn launches its CLI, whether it must not launch.
 * Turn setup awaits a lot (worktree, RAG, snapshots); a Stop or mode switch
 * landing there has no CLI to signal, so this is the last point to honour it.
 *
 * - the stored mode differs from the one the prompt was built for: stop with
 *   `mode_change`, whoever changed it;
 * - the chain was cancelled: stop, with the reason recorded on the flag (none
 *   for a plain Stop or an org revocation, which explain themselves).
 */
export function launchCancelDecision(input: {
  builtFor: ModeSnapshot;
  current: ModeSnapshot | undefined;
  chainCancelled: boolean;
  takeNotice: () => ProcessTerminationReason | null;
}): { cancel: false } | { cancel: true; reason: ProcessTerminationReason | null } {
  const notice = input.chainCancelled ? input.takeNotice() : null;
  if (input.current && sessionModeChanged(input.builtFor, input.current)) {
    return { cancel: true, reason: 'mode_change' };
  }
  if (input.chainCancelled) return { cancel: true, reason: notice };
  return { cancel: false };
}
