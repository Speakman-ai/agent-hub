/**
 * Whether an epic has a session with a live turn: its Orchestrate manager or
 * the session linked to any of its tickets.
 */
export function epicHasRunningSessions(
  epic: { id?: string; manager_session_id?: string | null } | null | undefined,
  cards: readonly { epic_id?: string | null; session_id?: string | null }[] | null | undefined,
  activeTaskSessionIds: Record<string, unknown> | null | undefined,
): boolean {
  if (!epic?.id || !activeTaskSessionIds) return false;
  if (epic.manager_session_id && activeTaskSessionIds[epic.manager_session_id]) return true;
  return (cards ?? []).some(
    (card) =>
      card.epic_id === epic.id && !!card.session_id && !!activeTaskSessionIds[card.session_id],
  );
}
