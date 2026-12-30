/** States and ownership of acceptance cases, against a real database. */
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abandonAcceptanceCaseDraft,
  acceptanceCaseTargetForCard,
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  beginAcceptanceCaseDraft,
  editAcceptanceCases,
  getAcceptanceCases,
  loadAcceptanceCaseSummaries,
  markAcceptanceCasesNotNeeded,
  submitAcceptanceCaseDraft,
  type AcceptanceCaseTarget,
} from './card-acceptance-cases.js';
import { getDb, getStmts, initDb } from './db.js';
import { enrichSessionForClient } from './session-checkpoint-rewind.js';
import type { KanbanCardRow, SessionRow } from './types.js';

const PROJECT = 'proj';
const PAY = { title: 'Pay', steps: 'Press Pay', expected: 'Paid' };
const REFUND = { title: 'Refund', steps: 'Press Refund', expected: 'Refunded' };
const USER = { by: 'user', userId: 'u1' } as const;
const AUTO = { by: 'auto' } as const;

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-cases-')));
  getDb().exec(`
    INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', '${PROJECT}', 'B');
    INSERT INTO kanban_columns (id, board_id, name, position)
      VALUES ('todo', 'b', 'To Do', 0), ('doing', 'b', 'In Progress', 1);
  `);
});
beforeEach(() => {
  getDb().exec('DELETE FROM qa_plans; DELETE FROM kanban_cards; DELETE FROM sessions');
});

function newSession(): string {
  const id = randomUUID();
  getStmts().createSession.run(id, 'agent', 'Work', 'claude-code', 'sonnet', 0, 0, 1);
  return id;
}
function newCard(sessionId: string | null = null): string {
  const id = randomUUID();
  getStmts().createKanbanCard.run(
    ...[id, 'todo', 'b', 'Checkout', 'Users can pay', 'medium', null, null],
    ...[sessionId, null, null, null, 0],
  );
  return id;
}
const cardRow = (id: string) => getStmts().getKanbanCard.get(id) as KanbanCardRow;
const ofCard = (id: string) => acceptanceCaseTargetForCard(cardRow(id));
const ofSession = (id: string) => acceptanceCaseTargetForSession(id, PROJECT);
const link = (cardId: string, sessionId: string | null) =>
  getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(sessionId, cardId);
const draft = (target: AcceptanceCaseTarget) =>
  editAcceptanceCases({}, target, { cases: [PAY, REFUND] });
const approved = (target: AcceptanceCaseTarget) => {
  draft(target);
  return approveAcceptanceCases({}, target, { approver: USER });
};
const refused = (code: string, run: () => unknown) =>
  expect(run).toThrow(expect.objectContaining({ code }));

describe('a list', () => {
  it('is empty until someone writes it, then a draft with its cases in order', () => {
    const target = ofCard(newCard());
    expect(getAcceptanceCases(target)).toMatchObject({ state: 'none', revision: 0, cases: [] });
    const list = editAcceptanceCases({}, target, {
      cases: [{ ...PAY, screenSize: 'phone', featureId: 'checkout' }, REFUND],
      expectedRevision: 0,
    });
    expect(list).toMatchObject({ state: 'draft', revision: 1, decision: null, sessionId: null });
    expect(list.cases).toMatchObject([
      { ...PAY, screenSize: 'phone', featureId: 'checkout' },
      { ...REFUND, screenSize: 'desktop', featureId: null },
    ]);
  });

  it('keeps, reorders, adds and deletes cases by id', () => {
    const target = ofCard(newCard());
    const [pay, refund] = draft(target).cases;
    const list = editAcceptanceCases({}, target, {
      cases: [
        { ...REFUND, id: refund!.id },
        { ...PAY, title: 'New' },
      ],
    });
    expect(list.cases.map((c) => c.title)).toEqual(['Refund', 'New']);
    expect(list.cases[0]!.id).toBe(refund!.id);
    refused('unknown_case', () =>
      editAcceptanceCases({}, target, { cases: [{ ...PAY, id: pay!.id }] }),
    );
  });

  it('refuses a write based on an older revision', () => {
    const target = ofCard(newCard());
    draft(target);
    editAcceptanceCases({}, target, { cases: [REFUND], expectedRevision: 1 });
    refused('revision_conflict', () =>
      approveAcceptanceCases({}, target, { approver: USER, expectedRevision: 1 }),
    );
    expect(getAcceptanceCases(target).state).toBe('draft');
  });
});

describe('approval', () => {
  it('says whether a person or the Hub approved, in the list and in the payloads', () => {
    const session = newSession();
    const [byUser, byHub] = [newCard(), newCard(session)];
    expect(approved(ofCard(byUser)).decision).toMatchObject({
      by: 'user',
      userId: 'u1',
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    });
    draft(ofCard(byHub));
    const auto = approveAcceptanceCases({}, ofCard(byHub), { approver: AUTO });
    expect(auto).toMatchObject({ state: 'approved', decision: { by: 'auto', userId: null } });
    const plan = getStmts().getCardCasePlan.get(byHub)!;
    expect(plan.approved_at).not.toBeNull();
    expect(plan.approval_seq).toBe(1);

    const cards = loadAcceptanceCaseSummaries(getStmts(), [byUser, byHub, newCard()]);
    expect([...cards.values()].map((c) => c.acceptance_case_decided_by).sort()).toEqual([
      'auto',
      'user',
    ]);
    const row = getStmts().getSession.get(session) as SessionRow;
    expect(enrichSessionForClient(row, getStmts())).toMatchObject({
      acceptance_case_state: 'approved',
      acceptance_case_decided_by: 'auto',
    });
  });

  it('keeps the first approver, and needs a draft with cases', () => {
    const target = ofCard(newCard());
    refused('illegal_state', () => approveAcceptanceCases({}, target, { approver: USER }));
    approved(target);
    const again = approveAcceptanceCases({}, target, { approver: AUTO });
    expect(again.decision).toMatchObject({ by: 'user', userId: 'u1' });
  });
});

describe('going stale', () => {
  it('happens when a case is edited, not when the same cases are sent back', () => {
    const target = ofCard(newCard());
    const { cases, revision } = approved(target);
    expect(editAcceptanceCases({}, target, { cases })).toMatchObject({
      state: 'approved',
      revision,
    });
    const list = editAcceptanceCases({}, target, {
      cases: [{ ...cases[0]!, expected: 'Paid, with a receipt' }, cases[1]!],
    });
    expect(list).toMatchObject({ state: 'stale', staleReason: 'cases_edited', decision: null });
    expect(getStmts().getCardCasePlan.get(target.cardId!)!.approved_at).toBeNull();
  });

  it('happens on any write of another description, and on no other card change', () => {
    const id = newCard();
    approved(ofCard(id));
    const db = getDb();
    db.prepare(
      `UPDATE kanban_cards SET title = 'T', labels = 'x', priority = 'high', column_id = 'doing',
         description = description WHERE id = ?`,
    ).run(id);
    expect(getAcceptanceCases(ofCard(id)).state).toBe('approved');
    db.prepare("UPDATE kanban_cards SET description = 'Users can pay twice' WHERE id = ?").run(id);
    expect(getAcceptanceCases(ofCard(id))).toMatchObject({
      state: 'stale',
      staleReason: 'description_changed',
      decision: null,
    });
    refused('illegal_state', () => approveAcceptanceCases({}, ofCard(id), { approver: AUTO }));
    expect(approveAcceptanceCases({}, ofCard(id), { approver: USER })).toMatchObject({
      state: 'approved',
      staleReason: null,
    });
  });

  it('also undoes "not needed", and leaves a draft alone', () => {
    const [none, drafted] = [newCard(), newCard()];
    markAcceptanceCasesNotNeeded({}, ofCard(none), { decider: USER });
    draft(ofCard(drafted));
    getDb().exec("UPDATE kanban_cards SET description = 'Other'");
    expect(getAcceptanceCases(ofCard(none))).toMatchObject({ state: 'stale', decision: null });
    expect(getAcceptanceCases(ofCard(drafted)).state).toBe('draft');
  });
});

describe('no cases needed', () => {
  it('is a decision with who made it and why, and can be undone by adding cases', () => {
    const target = ofCard(newCard());
    const list = markAcceptanceCasesNotNeeded({}, target, { decider: USER, reason: 'Docs only' });
    expect(list).toMatchObject({
      state: 'not_needed',
      decision: { by: 'user', userId: 'u1' },
      noCasesReason: 'Docs only',
    });
    expect(draft(target)).toMatchObject({ state: 'draft', decision: null, noCasesReason: null });
  });

  it('clears an approval', () => {
    const target = ofCard(newCard());
    approved(target);
    markAcceptanceCasesNotNeeded({}, target, { decider: USER });
    expect(getStmts().getCardCasePlan.get(target.cardId!)!.approved_at).toBeNull();
  });

  it('is accepted by the Hub only when the draft says so', () => {
    const session = newSession();
    const target = ofCard(newCard(session));
    refused('illegal_state', () => markAcceptanceCasesNotNeeded({}, target, { decider: AUTO }));
    const claim = beginAcceptanceCaseDraft({}, target, { sessionId: session });
    submitAcceptanceCaseDraft({}, claim, { nothingToTest: 'Only a rename' });
    refused('no_cases', () => approveAcceptanceCases({}, target, { approver: AUTO }));
    expect(markAcceptanceCasesNotNeeded({}, target, { decider: AUTO })).toMatchObject({
      state: 'not_needed',
      decision: { by: 'auto', userId: null },
      noCasesReason: 'Only a rename',
    });
  });
});

describe('drafting', () => {
  it('goes from none through drafting to a draft that names its session', () => {
    const session = newSession();
    const target = ofCard(newCard());
    const claim = beginAcceptanceCaseDraft({}, target, { sessionId: session });
    expect(getAcceptanceCases(target).state).toBe('drafting');
    refused('already_drafting', () =>
      beginAcceptanceCaseDraft({}, target, { sessionId: session, expectedRevision: 0 }),
    );
    refused('illegal_state', () => approveAcceptanceCases({}, target, { approver: USER }));
    expect(submitAcceptanceCaseDraft({}, claim, { cases: [PAY] })).toMatchObject({
      state: 'draft',
      sessionId: session,
      cases: [PAY],
    });
    refused('revision_conflict', () => submitAcceptanceCaseDraft({}, claim, { cases: [REFUND] }));
  });

  it('does not overwrite what a person did meanwhile', () => {
    const target = ofCard(newCard());
    const claim = beginAcceptanceCaseDraft({}, target, { sessionId: newSession() });
    draft(target);
    refused('revision_conflict', () => submitAcceptanceCaseDraft({}, claim, { cases: [PAY] }));
    expect(getAcceptanceCases(target).cases).toHaveLength(2);
  });

  it('returns to the list before it when it is abandoned', () => {
    const id = newCard();
    const sessionId = newSession();
    const begin = () => beginAcceptanceCaseDraft({}, ofCard(id), { sessionId });
    expect(abandonAcceptanceCaseDraft({}, begin()).state).toBe('none');
    draft(ofCard(id));
    expect(abandonAcceptanceCaseDraft({}, begin()).state).toBe('draft');
    approveAcceptanceCases({}, ofCard(id), { approver: USER });
    refused('approved_needs_confirmation', begin);
    getDb().exec("UPDATE kanban_cards SET description = 'Other'");
    expect(abandonAcceptanceCaseDraft({}, begin())).toMatchObject({
      state: 'stale',
      staleReason: 'description_changed',
    });
  });

  it('keeps the error of a failed drafting until the next draft or edit', () => {
    const target = ofCard(newCard());
    const begin = () => beginAcceptanceCaseDraft({}, target, { sessionId: newSession() });
    expect(abandonAcceptanceCaseDraft({}, begin(), 'Too slow')).toMatchObject({
      state: 'none',
      planId: null,
      revision: 0,
      draftError: 'Too slow',
    });
    const first = editAcceptanceCases({}, target, { cases: [PAY], expectedRevision: 0 });
    expect(first).toMatchObject({ state: 'draft', draftError: null });
    expect(abandonAcceptanceCaseDraft({}, begin(), 'Again')).toMatchObject({
      state: 'draft',
      cases: [PAY],
      draftError: 'Again',
    });
    const { cases } = getAcceptanceCases(target);
    expect(editAcceptanceCases({}, target, { cases }).draftError).toBeNull();
    abandonAcceptanceCaseDraft({}, begin(), 'Again');
    expect(submitAcceptanceCaseDraft({}, begin(), { cases: [REFUND] }).draftError).toBeNull();
  });
});

describe('drafting over an approved list', () => {
  const redraft = (target: AcceptanceCaseTarget) =>
    beginAcceptanceCaseDraft({}, target, { sessionId: newSession(), replaceApproved: true });

  it('keeps the approval until the new draft is there, and when it fails', () => {
    const target = ofCard(newCard());
    const { cases } = approved(target);
    const claim = redraft(target);
    expect(getAcceptanceCases(target)).toMatchObject({
      state: 'drafting',
      cases,
      decision: { by: 'user', userId: 'u1' },
    });
    expect(getStmts().getCardCasePlan.get(target.cardId!)!.approved_at).not.toBeNull();
    expect(abandonAcceptanceCaseDraft({}, claim, 'Failed')).toMatchObject({
      state: 'approved',
      cases,
      decision: { by: 'user' },
      draftError: 'Failed',
    });
    expect(submitAcceptanceCaseDraft({}, redraft(target), { cases: [PAY] })).toMatchObject({
      state: 'draft',
      decision: null,
    });
    expect(getStmts().getCardCasePlan.get(target.cardId!)!.approved_at).toBeNull();
  });

  it('does the same for "not needed"', () => {
    const target = ofCard(newCard());
    markAcceptanceCasesNotNeeded({}, target, { decider: USER, reason: 'Docs' });
    refused('approved_needs_confirmation', () =>
      beginAcceptanceCaseDraft({}, target, { sessionId: newSession() }),
    );
    expect(abandonAcceptanceCaseDraft({}, redraft(target), 'Failed')).toMatchObject({
      state: 'not_needed',
      noCasesReason: 'Docs',
      decision: { by: 'user' },
    });
  });

  it('is stale after a failure when the description changed meanwhile, and the draft still lands', () => {
    const [failing, landing] = [newCard(), newCard()].map(ofCard);
    const claims = [failing!, landing!].map((t) => {
      approved(t);
      return redraft(t);
    });
    getDb().exec("UPDATE kanban_cards SET description = 'Other'");
    expect(getAcceptanceCases(failing!)).toMatchObject({ state: 'drafting', decision: null });
    expect(abandonAcceptanceCaseDraft({}, claims[0]!, 'Failed')).toMatchObject({
      state: 'stale',
      staleReason: 'description_changed',
    });
    expect(submitAcceptanceCaseDraft({}, claims[1]!, { cases: [PAY] })).toMatchObject({
      state: 'draft',
      staleReason: null,
    });
  });

  it('ends with an edit: approved when nothing changed, else stale', () => {
    const target = ofCard(newCard());
    const { cases } = approved(target);
    const claim = redraft(target);
    expect(editAcceptanceCases({}, target, { cases })).toMatchObject({ state: 'approved' });
    refused('revision_conflict', () => submitAcceptanceCaseDraft({}, claim, { cases: [PAY] }));
    redraft(target);
    expect(editAcceptanceCases({}, target, { cases: [PAY] })).toMatchObject({
      state: 'stale',
      staleReason: 'cases_edited',
      decision: null,
    });
  });
});

describe('a session without a card', () => {
  it('has its own list, which goes to the card it is linked to', () => {
    const [linked, created] = [newSession(), newSession()];
    expect(approved(ofSession(linked))).toMatchObject({ cardId: null, sessionId: linked });
    approved(ofSession(created));

    const card = newCard();
    link(card, linked);
    expect(getAcceptanceCases(ofCard(card))).toMatchObject({
      state: 'approved',
      cardId: card,
      sessionId: linked,
    });
    expect(getAcceptanceCases(ofCard(newCard(created))).state).toBe('approved');
  });

  it("uses the card's list when that card has one, and its own again after", () => {
    const session = newSession();
    const card = newCard();
    draft(ofSession(session));
    approved(ofCard(card));
    link(card, session);
    expect(getAcceptanceCases(ofSession(session))).toMatchObject({
      state: 'approved',
      cardId: card,
    });
    link(card, null);
    expect(getAcceptanceCases(ofSession(session))).toMatchObject({ state: 'draft', cardId: null });
  });

  it('hands its list to a card that has only a failed drafting', () => {
    const session = newSession();
    approved(ofSession(session));
    const card = newCard();
    const claim = beginAcceptanceCaseDraft({}, ofCard(card), { sessionId: newSession() });
    abandonAcceptanceCaseDraft({}, claim, 'Failed');
    link(card, session);
    expect(getAcceptanceCases(ofCard(card))).toMatchObject({ state: 'approved', draftError: null });
  });

  it('can submit a draft it began before it got a card', () => {
    const session = newSession();
    const claim = beginAcceptanceCaseDraft({}, ofSession(session), { sessionId: session });
    const card = newCard(session);
    expect(submitAcceptanceCaseDraft({}, claim, { cases: [PAY] }).cardId).toBe(card);
  });
});

it('tells clients once per change, with the new state on the session', () => {
  const broadcast = vi.fn();
  const session = newSession();
  const target = ofCard(newCard(session));
  const { cases } = editAcceptanceCases({ broadcast }, target, { cases: [PAY] });
  expect(broadcast.mock.calls.map(([e]) => e)).toEqual([
    { type: 'kanban_update', projectId: PROJECT },
    {
      type: 'session-updated',
      session: expect.objectContaining({ id: session, acceptance_case_state: 'draft' }),
    },
  ]);
  editAcceptanceCases({ broadcast }, target, { cases });
  expect(broadcast).toHaveBeenCalledTimes(2);
});
