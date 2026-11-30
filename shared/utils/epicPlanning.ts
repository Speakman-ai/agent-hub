/** Ask id of the Epic mode "Start the epic?" picker. */
export const START_EPIC_ASK_ID = 'start-epic';
export const START_EPIC_LABEL = 'Start the epic';

/** Planning stays on until the session is explicitly running the epic (`epic_planning` 0). */
export function epicPlanningOn(
  session: { epic_planning?: number | null } | null | undefined,
): boolean {
  return session?.epic_planning !== 0;
}

/**
 * True when a chat message answers the Epic mode picker with "Start the
 * epic". The server acts on this for every client, so the answer alone moves
 * the session from planning to running the epic.
 */
export function answerStartsEpic(messageText: string | null | undefined): boolean {
  const match = (messageText ?? '').match(/```agenthub:ask:answer\s*([\s\S]*?)```/);
  if (!match) return false;
  try {
    const body = JSON.parse(match[1]) as { askId?: unknown; answers?: Record<string, unknown> };
    if (body.askId !== undefined && body.askId !== START_EPIC_ASK_ID) return false;
    return Object.values(body.answers ?? {}).some(
      (value) =>
        value === START_EPIC_LABEL || (Array.isArray(value) && value.includes(START_EPIC_LABEL)),
    );
  } catch {
    return false;
  }
}

/**
 * The session can plan and run an epic: Epic mode (`scoping`) or an
 * Orchestrate manager, and not a spike. The epic_planning flag alone does not
 * count, because it survives a switch to another mode. Every server check and
 * the manager adoption use this, so a request the route accepts is one the
 * adoption can carry out.
 */
export function canRunEpicFromSession(
  session:
    | {
        session_mode?: string | null;
        linked_spec_item_id?: string | null;
        spike_card_id?: string | null;
        deleted_at?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!session || session.deleted_at) return false;
  if (session.linked_spec_item_id || session.spike_card_id) return false;
  return session.session_mode === 'scoping' || session.session_mode === 'orchestrate';
}

/** The Planning toggle belongs to Epic mode only, on projects that can run the epic. */
export function showEpicPlanningToggle(
  session: Parameters<typeof canRunEpicFromSession>[0],
  orchestratedEpics: boolean,
): boolean {
  return orchestratedEpics && canRunEpicFromSession(session) && session?.session_mode === 'scoping';
}
