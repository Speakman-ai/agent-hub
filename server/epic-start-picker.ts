/**
 * The Epic mode "Start the epic?" picker. The scoping preamble asks the agent
 * to emit it once the epic is ready, but a model can skip it (for example when
 * the epic was created during the same turn and the closing message drifted
 * into a recap). The chat handler calls `startEpicPickerToAppend` at turn end
 * so the person is always asked, from every client.
 */
import {
  START_EPIC_ASK_ID,
  START_EPIC_LABEL,
  epicPlanningOn,
} from '../shared/utils/epicPlanning.js';
import { textRequestsUserInput } from '../shared/utils/userInputRequest.js';
import type { KanbanEpicRow, SessionRow, Stmts } from './types.js';

export const START_EPIC_PICKER_BLOCK = [
  '```agenthub:ask',
  '[',
  '  {',
  `    "askId": "${START_EPIC_ASK_ID}",`,
  '    "question": "Start the epic?",',
  '    "header": "Start epic",',
  '    "multiSelect": false,',
  '    "options": [',
  `      { "label": "${START_EPIC_LABEL}", "description": "Turn planning off and manage this epic in this same Epic mode session." },`,
  '      { "label": "Keep planning", "description": "Stay in Epic mode and keep scoping." }',
  '    ]',
  '  }',
  ']',
  '```',
].join('\n');

const START_EPIC_ASK_RE = new RegExp(`"askId"\\s*:\\s*"${START_EPIC_ASK_ID}"`);

/** True once any message in the session carried the picker or its answer. */
export function startEpicAlreadyAsked(messages: Array<{ content?: string | null }>): boolean {
  return messages.some((m) => typeof m.content === 'string' && START_EPIC_ASK_RE.test(m.content));
}

/**
 * The picker block to append to this turn's assistant reply, or null. Asks
 * only when the session is planning an epic in Epic mode, the epic has a
 * phase and a ticket with no open spec decision, nobody manages it yet, the
 * reply does not already hand control to the person, and the session never
 * asked before.
 */
export function startEpicPickerToAppend(
  stmts: Pick<
    Stmts,
    | 'getSession'
    | 'getKanbanEpic'
    | 'getKanbanPhasesByEpic'
    | 'getKanbanCardsByEpic'
    | 'countOpenKanbanSpecItemsByEpic'
    | 'getMessages'
  >,
  sessionId: string,
  replyText: string,
): string | null {
  if (textRequestsUserInput(replyText)) return null;
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session || session.deleted_at) return null;
  if (session.session_mode !== 'scoping' || !epicPlanningOn(session)) return null;
  if (session.linked_spec_item_id || session.spike_card_id) return null;
  const epicId = session.linked_epic_id;
  if (!epicId) return null;
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
  if (!epic || epic.state === 'done' || epic.manager_session_id) return null;
  if ((stmts.getKanbanPhasesByEpic.all(epicId) as unknown[]).length === 0) return null;
  if ((stmts.getKanbanCardsByEpic.all(epicId) as unknown[]).length === 0) return null;
  const open = stmts.countOpenKanbanSpecItemsByEpic.get(epicId) as { n: number } | undefined;
  if ((open?.n ?? 0) > 0) return null;
  const messages = stmts.getMessages.all(sessionId) as Array<{ content?: string | null }>;
  if (startEpicAlreadyAsked(messages)) return null;
  return START_EPIC_PICKER_BLOCK;
}
