export type SessionWorktreeLockOwner =
  | 'branch-switch'
  | 'branch-follow'
  | 'push'
  | 'target-branch'
  | 'workspace-setup'
  | 'turn-start'
  | 'multi-agent-round'
  | 'finalize'
  | 'discard'
  | 'sibling-rebase'
  | 'session-move';

const owners = new Map<string, SessionWorktreeLockOwner>();
const waiters = new Map<string, Array<() => void>>();

export function tryAcquireSessionWorktreeLock(
  sessionId: string,
  owner: SessionWorktreeLockOwner,
): boolean {
  if (owners.has(sessionId)) return false;
  owners.set(sessionId, owner);
  return true;
}

export function getSessionWorktreeLockOwner(sessionId: string): SessionWorktreeLockOwner | null {
  return owners.get(sessionId) ?? null;
}

export function waitForSessionWorktreeLockRelease(sessionId: string): Promise<void> {
  if (!owners.has(sessionId)) return Promise.resolve();
  return new Promise((resolve) => {
    const sessionWaiters = waiters.get(sessionId) ?? [];
    sessionWaiters.push(resolve);
    waiters.set(sessionId, sessionWaiters);
  });
}

export function getSessionWorktreeLockWaiterCount(sessionId: string): number {
  return waiters.get(sessionId)?.length ?? 0;
}

/**
 * Acquire the per-session worktree lock, waiting for any current owner first.
 *
 * The failed try + waiter registration is atomic in Node's synchronous turn:
 * no release can interleave between the two calls. Multiple released waiters
 * race through the loop, and only the one that acquires continues; the rest
 * register for the next release instead of entering their critical sections.
 */
export async function acquireSessionWorktreeLock(
  sessionId: string,
  owner: SessionWorktreeLockOwner,
): Promise<void> {
  while (!tryAcquireSessionWorktreeLock(sessionId, owner)) {
    await waitForSessionWorktreeLockRelease(sessionId);
  }
}

let releasedHook: ((sessionId: string) => void) | null = null;

/**
 * Owners whose release drains the session's message queue. A message sent
 * while one of these held the lock could not start its turn and was queued,
 * and these owners have no turn of their own whose end would drain it. Every
 * other owner decides itself when the queue may run (a failed workspace
 * setup keeps it pending until Retry, Finalize drains when it settles), so
 * they are deliberately not here.
 */
const DRAINS_QUEUE_ON_RELEASE: ReadonlySet<SessionWorktreeLockOwner> = new Set([
  'push',
  'branch-follow',
  'session-move',
]);

/**
 * Called on a later tick after a release by an owner in
 * {@link DRAINS_QUEUE_ON_RELEASE}. The Hub installs its queue drain here; the
 * drain does nothing while the session is busy, locked again, or still in
 * its previous turn's tail.
 */
export function setSessionWorktreeLockReleasedHook(fn: ((sessionId: string) => void) | null): void {
  releasedHook = fn;
}

export function releaseSessionWorktreeLock(
  sessionId: string,
  owner: SessionWorktreeLockOwner,
): void {
  if (owners.get(sessionId) !== owner) return;
  owners.delete(sessionId);
  const hook = DRAINS_QUEUE_ON_RELEASE.has(owner) ? releasedHook : null;
  // After waiters run: a waiter that takes the lock again wins, and the drain
  // then finds the session locked and leaves the queue for that owner.
  if (hook) setImmediate(() => hook(sessionId));
  const sessionWaiters = waiters.get(sessionId);
  if (!sessionWaiters) return;
  waiters.delete(sessionId);
  for (const resolve of sessionWaiters) resolve();
}

export function isSessionWorktreeLocked(sessionId: string): boolean {
  return owners.has(sessionId);
}
