/**
 * When an unconfirmed cleanup is worth telling a person about.
 *
 * Every kind of cleanup is retried by itself: a QA environment after 15 s, then
 * twice as long each time up to 15 minutes; a PR environment every minute; the
 * sweep every 5 minutes. A docker restart, a Hub deploy or a network blip is
 * over within a few of those. So: 15 minutes and at least 4 failed attempts,
 * which is 7 or 8 attempts of a QA environment and 4 of the sweep. One pending
 * for an hour is reported whatever its count, because then the attempts
 * themselves hang or nobody makes them.
 */
export const CLEANUP_STUCK_ATTEMPTS = 4;
export const CLEANUP_STUCK_MS = 15 * 60_000;
export const CLEANUP_STUCK_ANYWAY_MS = 60 * 60_000;

export function isCleanupStuck(cleanup: { attempts: number; since: number }, now: number): boolean {
  const pending = now - cleanup.since;
  if (pending >= CLEANUP_STUCK_ANYWAY_MS) return true;
  return cleanup.attempts >= CLEANUP_STUCK_ATTEMPTS && pending >= CLEANUP_STUCK_MS;
}
