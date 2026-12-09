/**
 * The turn-end tail: work that runs after a turn's CLI has exited but before
 * the session's next turn may start (auto-commit, dependency installs, the
 * sibling rebase, the branch follow). The session no longer counts as busy
 * then, so without this marker a queue drain fired from elsewhere (a session
 * worktree lock release, for one) could start the next turn while the tail
 * still inspects or changes the checkout. The tail drains the queue itself
 * when it finishes.
 *
 * A marker that is never ended (a tail that threw) expires, so a lost end can
 * delay a queued message but not strand it.
 */
export const TURN_TAIL_MAX_MS = 15 * 60_000;

const pending = new Map<string, number>();

export function beginTurnTail(sessionId: string, now = Date.now()): void {
  pending.set(sessionId, now);
}

export function endTurnTail(sessionId: string): void {
  pending.delete(sessionId);
}

export function isTurnTailPending(sessionId: string, now = Date.now()): boolean {
  const startedAt = pending.get(sessionId);
  if (startedAt === undefined) return false;
  if (now - startedAt > TURN_TAIL_MAX_MS) {
    pending.delete(sessionId);
    return false;
  }
  return true;
}
