/**
 * Acceptance cases on To Do cards of the fixture: a draft that waits for
 * approval, a list a person approved, one the Hub approved by itself, and one a
 * person marked as not needed. Not through the routes: the seed may
 * hold only the global API key, and an agent's key cannot approve.
 */
import {
  acceptanceCaseTargetForCard,
  approveAcceptanceCases,
  cardAcceptanceCaseState,
  editAcceptanceCases,
  markAcceptanceCasesNotNeeded,
  type AcceptanceCaseInput,
} from '../card-acceptance-cases.js';
import { getDb } from '../db.js';
import type { KanbanCardRow } from '../types.js';
import { fixtureAgentId } from './seed.js';

const LISTS: Array<{
  card: string;
  approvedBy?: 'user' | 'auto';
  cases: AcceptanceCaseInput[];
}> = [
  {
    card: 'Show why a forward card was refused',
    cases: [
      {
        title: 'A refused card names the reason',
        steps: 'Open a session with a refused Session forward card.',
        expected: 'The card reads "Can\'t be started:" followed by the reason.',
        featureId: 'session-forward-card',
      },
      {
        title: 'The reason fits on a phone',
        steps: 'Open the same session on a phone.',
        expected: 'The whole reason can be read without scrolling sideways.',
        screenSize: 'phone',
      },
    ],
  },
  {
    card: 'Wiki search ignores the category filter',
    approvedBy: 'user',
    cases: [
      {
        title: 'Search keeps to the chosen category',
        steps: 'Open the wiki.\nChoose the category "conventions".\nSearch for "session".',
        expected: 'Only pages of the category "conventions" are listed.',
      },
    ],
  },
  {
    card: 'Show the number of cards in a column header',
    approvedBy: 'auto',
    cases: [
      {
        title: 'The header shows the number of cards',
        steps: 'Open the board.\nCount the cards in To Do.',
        expected: 'The number in the To Do header is the number of cards in the column.',
        featureId: 'kanban-board',
      },
    ],
  },
];
const NOT_NEEDED = {
  card: 'Fix typos in the README',
  reason: 'Only the text of the README changes.',
};

/** Returns how many lists were added; those from an earlier boot are kept. */
export function seedFixtureAcceptanceCases(projectId: string): number {
  const cardOf = getDb().prepare(
    `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
      WHERE b.project_id = ? AND c.title = ?`,
  );
  const owner = getDb()
    .prepare('SELECT owner_user_id FROM sessions WHERE agent_id = ? AND owner_user_id IS NOT NULL')
    .pluck()
    .get(fixtureAgentId(projectId, 'dev')) as string | undefined;
  const person = { by: 'user', userId: owner ?? null } as const;
  /** The card's list, or null when an earlier boot added it. */
  const targetOf = (title: string) => {
    const card = cardOf.get(projectId, title) as KanbanCardRow | undefined;
    if (!card) throw new Error(`Preview fixture: there is no card "${title}"`);
    return cardAcceptanceCaseState(card.id) === 'none' ? acceptanceCaseTargetForCard(card) : null;
  };
  let added = 0;
  for (const list of LISTS) {
    const target = targetOf(list.card);
    if (!target) continue;
    editAcceptanceCases({}, target, { cases: list.cases, userId: owner ?? null });
    if (list.approvedBy) {
      const approver = list.approvedBy === 'auto' ? ({ by: 'auto' } as const) : person;
      approveAcceptanceCases({}, target, { approver });
    }
    added += 1;
  }
  const notNeeded = targetOf(NOT_NEEDED.card);
  if (notNeeded) {
    markAcceptanceCasesNotNeeded({}, notNeeded, { decider: person, reason: NOT_NEEDED.reason });
    added += 1;
  }
  return added;
}
