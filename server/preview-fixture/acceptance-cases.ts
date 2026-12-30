/**
 * Acceptance cases of the fixture. On To Do cards: a draft that waits for
 * approval, a list a person approved, one the Hub approved by itself, one that is
 * stale because the card's description changed, one a person marked as not
 * needed, a draft that says there is nothing to test, and a card whose drafting
 * failed. In sessions: a draft on the session's card, and the session's own list,
 * approved by the Hub. Not through the routes: the seed may
 * hold only the global API key, and an agent's key cannot approve.
 */
import { randomUUID } from 'crypto';
import {
  abandonAcceptanceCaseDraft,
  acceptanceCaseTargetForCard,
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  beginAcceptanceCaseDraft,
  editAcceptanceCases,
  getAcceptanceCases,
  markAcceptanceCasesNotNeeded,
  submitAcceptanceCaseDraft,
  type AcceptanceCaseInput,
} from '../card-acceptance-cases.js';
import { getDb, getStmts } from '../db.js';
import type { KanbanCardRow } from '../types.js';
import { CASES_AUTO_APPROVED_SESSION_NAME } from './fixture.js';
import { fixtureAgentId } from './seed.js';

const LISTS: Array<{
  card: string;
  /** Added to the card's description after the approval, which makes the list stale. */
  addToDescription?: string;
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
  {
    card: 'Show who moved a card',
    approvedBy: 'user',
    addToDescription: ' It also shows when.',
    cases: [
      {
        title: 'The card detail names who moved it',
        steps: 'Drag a card to another column.\nOpen the card.',
        expected: 'The detail reads "Moved by" followed by your name.',
        featureId: 'kanban-board',
      },
    ],
  },
  {
    card: 'Ask before deleting a column',
    cases: [
      {
        title: 'A column with cards asks first',
        steps: 'Open the board.\nDelete a column that has cards.',
        expected: 'A dialog names the column and how many cards it has. Nothing is deleted yet.',
        featureId: 'kanban-board',
        covers: 'Deleting a column with cards asks for confirmation',
      },
      {
        title: 'Cancel keeps the column',
        steps: 'Delete a column that has cards.\nClick Cancel in the dialog.',
        expected: 'The column and its cards are still there after a refresh.',
        screenSize: 'tablet',
      },
    ],
  },
];
const AUTO_APPROVED_CASES: AcceptanceCaseInput[] = [
  {
    title: 'The last project opens again',
    steps: 'Open a project.\nClose the browser tab.\nOpen Agent Hub again.',
    expected: 'The project you had open is shown.',
  },
];
const NOT_NEEDED = {
  card: 'Fix typos in the README',
  reason: 'Only the text of the README changes.',
};
const NOTHING_TO_TEST = {
  card: 'Rename the internal session cache',
  reason: 'Only a name in the server code changes, which nobody sees in the app.',
};
const DRAFTING_FAILED = {
  card: 'Pin a card to the top of its column',
  error: 'The QA agent did not finish drafting in time.',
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
    const target = acceptanceCaseTargetForCard(card);
    const { state, draftError } = getAcceptanceCases(target);
    return state === 'none' && !draftError ? target : null;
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
    if (list.addToDescription) {
      getDb()
        .prepare('UPDATE kanban_cards SET description = description || ? WHERE id = ?')
        .run(list.addToDescription, target.cardId);
    }
    added += 1;
  }
  const notNeeded = targetOf(NOT_NEEDED.card);
  if (notNeeded) {
    markAcceptanceCasesNotNeeded({}, notNeeded, { decider: person, reason: NOT_NEEDED.reason });
    added += 1;
  }
  const session = getDb()
    .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
    .pluck()
    .get(fixtureAgentId(projectId, 'dev'), CASES_AUTO_APPROVED_SESSION_NAME) as string | undefined;
  if (!session) throw new Error('Preview fixture: no session for the auto-approved cases');
  const own = acceptanceCaseTargetForSession(session, projectId);
  if (getAcceptanceCases(own).state === 'none') {
    getStmts().updateSessionAcceptanceCaseApproval.run('auto', session);
    editAcceptanceCases({}, own, { cases: AUTO_APPROVED_CASES, userId: owner ?? null });
    approveAcceptanceCases({}, own, { approver: { by: 'auto' } });
    added += 1;
  }
  const nothingToTest = targetOf(NOTHING_TO_TEST.card);
  if (nothingToTest) {
    const claim = beginAcceptanceCaseDraft({}, nothingToTest, { sessionId: randomUUID() });
    submitAcceptanceCaseDraft({}, claim, { nothingToTest: NOTHING_TO_TEST.reason });
    added += 1;
  }
  const failed = targetOf(DRAFTING_FAILED.card);
  if (failed) {
    const claim = beginAcceptanceCaseDraft({}, failed, { sessionId: randomUUID() });
    abandonAcceptanceCaseDraft({}, claim, DRAFTING_FAILED.error);
    added += 1;
  }
  return added;
}
