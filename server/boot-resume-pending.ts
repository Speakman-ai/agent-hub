/**
 * Sessions boot recovery has picked to resume but not handed to `handleChat`
 * yet. Their `active_tasks` rows are deleted at boot and the resume waits a few
 * seconds, so in that window nothing else says the session is about to run.
 * Memory is enough: another restart in the window loses the resume for good,
 * since the row it would resume from is already gone.
 */
const pending = new Set<string>();

export function markBootResumePending(sessionId: string): void {
  pending.add(sessionId);
}

export function clearBootResumePending(sessionId: string): void {
  pending.delete(sessionId);
}

export function isBootResumePending(sessionId: string): boolean {
  return pending.has(sessionId);
}
