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
 * True for the "Start the epic" option label, including the variants an agent
 * writes when it re-emits the picker itself: a "(Recommended)" suffix, other
 * casing, or a trailing period.
 */
export function isStartEpicLabel(label: unknown): boolean {
  if (typeof label !== 'string') return false;
  const normalized = label
    .replace(/\(recommended\)/gi, '')
    .replace(/[.!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return normalized === START_EPIC_LABEL.toLowerCase();
}

/**
 * True when an `agenthub:ask` block is the Epic mode "Start the epic?" picker
 * on its own: one question, recognized by its ask id or, when the agent
 * dropped the id, by a "Start the epic" option. Clients render a dedicated
 * Start epic card for it. A picker that bundles other questions stays the
 * generic picker, so none of its other answers are lost; its chat answer
 * still starts the epic.
 */
export function isStartEpicAsk(
  ask:
    | { askId?: string | null; questions?: Array<{ options?: Array<{ label?: unknown }> }> }
    | null
    | undefined,
): boolean {
  if (!ask || ask.questions?.length !== 1) return false;
  if (ask.askId === START_EPIC_ASK_ID) return true;
  return (ask.questions[0].options ?? []).some((o) => isStartEpicLabel(o.label));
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
    const body = JSON.parse(match[1]) as { answers?: Record<string, unknown> };
    // The agent may re-emit the picker under its own ask id, so the chosen
    // label decides, not the id.
    return Object.values(body.answers ?? {}).some(
      (value) => isStartEpicLabel(value) || (Array.isArray(value) && value.some(isStartEpicLabel)),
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

/** The Planning toggle belongs to Epic mode only. */
export function showEpicPlanningToggle(
  session: Parameters<typeof canRunEpicFromSession>[0],
): boolean {
  return canRunEpicFromSession(session) && session?.session_mode === 'scoping';
}

/**
 * The chat answer the Start epic card sends for "Keep planning", in the same
 * shape as the generic picker, so the agent reads it like any other answer.
 * Only called for a picker `isStartEpicAsk` accepted, so its single question
 * is the start question.
 */
export function keepPlanningAnswerText(ask: {
  askId: string;
  questions?: Array<{ question?: string; options?: Array<{ label?: unknown }> }>;
}): string {
  const question = ask.questions?.[0];
  const keepLabel =
    question?.options
      ?.map((o) => o.label)
      .find((label): label is string => typeof label === 'string' && !isStartEpicLabel(label)) ??
    'Keep planning';
  const body = JSON.stringify(
    {
      askId: ask.askId,
      answers: { [question?.question || 'Start the epic?']: keepLabel },
      annotations: {},
    },
    null,
    2,
  );
  return `Here are my answers:\n\n\`\`\`agenthub:ask:answer\n${body}\n\`\`\``;
}

/** An Epic mode session, marked with an epic icon in the session lists. */
export function isEpicModeSession(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return session?.session_mode === 'scoping';
}
