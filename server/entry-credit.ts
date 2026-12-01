/** Shared counter update for skill lessons and memory entries. */

export interface CreditableEntry {
  id: string;
  status: string;
  helpful: number;
  harmful: number;
  creditedSessions?: string[];
}

/**
 * True while the (session, entry) claim has not been marked applied. Only a
 * pending claim can be applied again, so only those sessions need remembering.
 */
export type CreditStillPending = (sessionId: string, entryId: string) => boolean;

/**
 * Count one session's outcome on an active entry. Returns false (no change)
 * for a retired entry or a session already counted, so applying the same
 * credit again after a partial failure is safe. Sessions whose claim has
 * since been marked applied are dropped from the record: they can never be
 * applied again, which keeps the list to unapplied writes.
 */
export function applyCreditToEntry(
  entry: CreditableEntry,
  counter: 'helpful' | 'harmful',
  sessionId: string,
  stillPending: CreditStillPending,
): boolean {
  const seen = (entry.creditedSessions ?? []).filter(
    (s) => s === sessionId || stillPending(s, entry.id),
  );
  if (seen.length !== (entry.creditedSessions ?? []).length) entry.creditedSessions = seen;
  if (entry.status !== 'active') return false;
  if (seen.includes(sessionId)) return false;
  entry[counter] = (entry[counter] || 0) + 1;
  entry.creditedSessions = [...seen, sessionId];
  return true;
}
