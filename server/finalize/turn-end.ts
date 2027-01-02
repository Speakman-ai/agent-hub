/**
 * In-process turn-end bus for Finalize Code Changes.
 *
 * Production wires {@link finalizeTurnEndSubscriber} into the fix-dispatch
 * loop and the rebase conflict `dispatchAndWaitForTurnEnd` seam.
 * {@link notifyFinalizeSessionTurnEnd} is called from `chat.ts` when an
 * assistant turn completes normally; {@link notifyFinalizeSessionSpawnFailed}
 * unblocks fix-dispatch waits when the CLI never started (E2BIG, ENOENT, …).
 */
import type { ProcessTerminationReason } from '../process-termination.js';
import type { TurnEndDetail, TurnEndSubscriber } from './fix-dispatch.js';

type TurnEndOutcome = 'turn_ended' | 'spawn_failed';
type TurnEndListener = (outcome: TurnEndOutcome, detail?: TurnEndDetail) => void;

const listenersBySession = new Map<string, Set<TurnEndListener>>();
type GlobalTurnEndListener = (
  sessionId: string,
  outcome: TurnEndOutcome,
  detail?: TurnEndDetail,
) => void;
const globalTurnEndListeners = new Set<GlobalTurnEndListener>();

/**
 * Shared production {@link TurnEndSubscriber}. One singleton per server
 * process — safe because Finalize runs are keyed by session id.
 */
export const finalizeTurnEndSubscriber: TurnEndSubscriber = {
  subscribe(sessionId: string, onTurnEnd: TurnEndListener): () => void {
    if (!sessionId) return () => undefined;
    let set = listenersBySession.get(sessionId);
    if (!set) {
      set = new Set();
      listenersBySession.set(sessionId, set);
    }
    set.add(onTurnEnd);
    return () => {
      set!.delete(onTurnEnd);
      if (set!.size === 0) listenersBySession.delete(sessionId);
    };
  },
};

/**
 * Subscribe to every session's turn-end. Per-session subscribers still work.
 */
export function subscribeAllTurnEnds(onTurnEnd: GlobalTurnEndListener): () => void {
  globalTurnEndListeners.add(onTurnEnd);
  return () => {
    globalTurnEndListeners.delete(onTurnEnd);
  };
}

function notifyListeners(
  sessionId: string,
  outcome: TurnEndOutcome,
  detail?: TurnEndDetail,
  only?: readonly TurnEndListener[],
): void {
  if (!sessionId) return;
  const set = listenersBySession.get(sessionId);
  if (set && set.size > 0) {
    for (const listener of [...set]) {
      if (only && !only.includes(listener)) continue;
      try {
        if (detail) listener(outcome, detail);
        else listener(outcome);
      } catch {
        // A subscriber threw — do not block other waiters or chat teardown.
      }
    }
  }
  notifyGlobalListeners(sessionId, outcome, detail);
}

function notifyGlobalListeners(
  sessionId: string,
  outcome: TurnEndOutcome,
  detail?: TurnEndDetail,
): void {
  for (const listener of [...globalTurnEndListeners]) {
    try {
      if (detail) listener(sessionId, outcome, detail);
      else listener(sessionId, outcome);
    } catch {
      /* same isolation as per-session listeners */
    }
  }
}

/**
 * Fire all turn-end listeners registered for `sessionId`. Called from the
 * chat handler after `type: 'done'` is broadcast.
 */
export function notifyFinalizeSessionTurnEnd(sessionId: string): void {
  notifyListeners(sessionId, 'turn_ended');
}

/**
 * Unblock fix-dispatch / rebase waits when the agent turn did not complete:
 * the CLI never started (argv too large, missing binary, …), exited with an
 * error, or was killed. `detail.terminationReason` says who killed it so the
 * orchestrator can tell a human Stop from a recoverable interruption.
 */
export function notifyFinalizeSessionSpawnFailed(sessionId: string, detail?: TurnEndDetail): void {
  notifyListeners(sessionId, 'spawn_failed', detail);
}

/**
 * For a turn that replied and then failed: whether it is over is known only
 * once a retry and another engine were tried. Returns what ends it. The waits
 * open now are this turn's; one opened later belongs to the next turn and is
 * left alone. Waits a retry already settled are not told twice.
 */
export function holdFinalizeTurnWaits(sessionId: string): (detail?: TurnEndDetail) => void {
  const mine = [...(listenersBySession.get(sessionId) ?? [])];
  return (detail) => notifyListeners(sessionId, 'spawn_failed', detail, mine);
}

/**
 * Whether a killed turn should settle a pending Finalize wait. A shutdown kill
 * must not: the run has to stay in flight so boot recovery re-triggers it.
 */
export function shouldNotifyFinalizeOfTermination(reason: ProcessTerminationReason): boolean {
  return reason !== 'server_shutdown';
}

/** Test-only reset. */
export function __testResetFinalizeTurnEndListeners(): void {
  listenersBySession.clear();
  globalTurnEndListeners.clear();
}

/** Test-only introspection. */
export function __testFinalizeTurnEndListenerCount(sessionId: string): number {
  return listenersBySession.get(sessionId)?.size ?? 0;
}
