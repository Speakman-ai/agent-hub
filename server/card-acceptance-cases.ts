/**
 * Acceptance cases: what a change must do, agreed before it is built. A list is
 * one `qa_plans` row of kind `card` with its `qa_cases`.
 *
 * Whose list it is. A card has at most one. A session linked to a card uses the
 * card's; only a session without a card has its own. When such a session is
 * linked to a card, its list becomes the card's. If the card already has one,
 * the card's wins, and the session's own is kept but not shown while it is
 * linked. The database does the handover (`QA_CARD_PLAN_SCHEMA`), because cards
 * are linked from many places.
 *
 * States (`ACCEPTANCE_CASE_STATES`):
 *   none | draft | stale -> drafting     beginAcceptanceCaseDraft
 *   approved | not_needed -> drafting    the same, with `replaceApproved`
 *   drafting -> draft                    submitAcceptanceCaseDraft
 *   drafting -> what it was before       abandonAcceptanceCaseDraft
 *   draft | stale -> approved            approveAcceptanceCases (auto: draft only)
 *   any -> not_needed                    markAcceptanceCasesNotNeeded (auto: only a
 *                                        draft that says there is nothing to test)
 *   none | drafting | not_needed -> draft, approved -> stale
 *                                        editAcceptanceCases
 *   none -> draft                        proposeAcceptanceCase
 *   as an edit                           addProposedCaseToList
 *   approved | not_needed -> stale       a changed card description (a trigger)
 * Leaving approved or not_needed clears who decided it, except for drafting: the
 * decision (and `approved_at`) holds until the new draft is submitted, and with it
 * the cases there are. A person may edit or decide while a session is drafting;
 * that session's answer is then refused.
 *
 * Runs of Finalize QA need a copy of the cases: editing a list changes and
 * deletes its rows.
 */
import { randomUUID } from 'crypto';
import {
  ACCEPTANCE_CASE_LIMITS,
  acceptanceCaseSummary,
  type AcceptanceCase,
  type AcceptanceCaseList,
  type AcceptanceCaseState,
  type CardAcceptanceCaseSummary,
} from '../shared/utils/acceptanceCases.js';
import { qaScreenSizeOf, type QaScreenSize } from '../shared/utils/qaScreenSize.js';
import { getDb, getStmts } from './db.js';
import { approveQaPlan, type QaPlanApprover } from './qa-status.js';
import { sessionCaseWait } from './session-case-wait.js';
import { enrichSessionForClient } from './session-checkpoint-rewind.js';
import { createOwnerNameResolver } from './session-ownership.js';
import type {
  BroadcastFn,
  KanbanBoardRow,
  KanbanCardRow,
  QaCaseRow,
  QaPlanRow,
  SessionRow,
  Stmts,
} from './types.js';

/** Whose list: a card's, or a session's own when `cardId` is null. */
export type AcceptanceCaseTarget =
  | { projectId: string; cardId: string }
  | { projectId: string; cardId: null; sessionId: string };

export interface AcceptanceCaseInput {
  /** Keeps an existing case; left out for a new one. */
  id?: string;
  title: string;
  steps: string;
  expected: string;
  screenSize?: QaScreenSize;
  featureId?: string | null;
  covers?: string | null;
}

/** What `submitAcceptanceCaseDraft` stores: cases, or why there are none. */
export type AcceptanceCaseDraft = { cases: AcceptanceCaseInput[] } | { nothingToTest: string };

/** Names one drafting; a later one of the same list has another. */
export interface AcceptanceCaseDraftClaim {
  planId: string;
  revision: number;
}

export interface AcceptanceCaseDeps {
  /** Tells clients about the change: `kanban_update` and `session-updated`. */
  broadcast?: BroadcastFn;
}

export type AcceptanceCaseErrorCode =
  | 'revision_conflict'
  | 'already_drafting'
  | 'approved_needs_confirmation'
  | 'illegal_state'
  | 'no_cases'
  | 'unknown_case';

export class AcceptanceCaseError extends Error {
  readonly status: 400 | 409;

  constructor(
    readonly code: AcceptanceCaseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AcceptanceCaseError';
    this.status = code === 'unknown_case' ? 400 : 409;
  }
}

export function acceptanceCaseTargetForCard(card: KanbanCardRow): AcceptanceCaseTarget {
  const board = getStmts().getKanbanBoardById.get(card.board_id) as KanbanBoardRow;
  return { projectId: board.project_id, cardId: card.id };
}

/** `projectId` is the project of the session's agent. */
export function acceptanceCaseTargetForSession(
  sessionId: string,
  projectId: string,
): AcceptanceCaseTarget {
  const card = getStmts().getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
  return card ? acceptanceCaseTargetForCard(card) : { projectId, cardId: null, sessionId };
}

function planOf(target: AcceptanceCaseTarget): QaPlanRow | undefined {
  const s = getStmts();
  return target.cardId === null
    ? s.getSessionCasePlan.get(target.sessionId)
    : s.getCardCasePlan.get(target.cardId);
}

const stateOf = (plan: QaPlanRow | undefined): AcceptanceCaseState => plan?.case_state ?? 'none';

/** 0 without a list, also when a failed drafting left its error. */
const revisionOf = (plan: QaPlanRow | undefined): number =>
  plan?.case_state ? plan.case_revision : 0;

const iso = (sqlTime: string): string => `${sqlTime.replace(' ', 'T')}Z`;

function toCase(row: QaCaseRow): AcceptanceCase {
  return {
    id: row.id,
    title: row.title,
    steps: row.steps,
    expected: row.expected,
    screenSize: qaScreenSizeOf(row.screen_size),
    featureId: row.feature_id,
    covers: row.covers,
  };
}

export function getAcceptanceCases(target: AcceptanceCaseTarget): AcceptanceCaseList {
  const plan = planOf(target);
  if (!plan?.case_state) {
    return {
      state: 'none',
      planId: null,
      projectId: target.projectId,
      cardId: target.cardId,
      sessionId: null,
      revision: 0,
      cases: [],
      decision: null,
      noCasesReason: null,
      staleReason: null,
      staleAt: null,
      draftError: plan?.draft_error ?? null,
      updatedAt: null,
    };
  }
  return {
    state: stateOf(plan),
    planId: plan.id,
    projectId: plan.project_id,
    cardId: plan.card_id,
    sessionId: plan.session_id,
    revision: plan.case_revision,
    cases: getStmts().listQaCasesByPlan.all(plan.id).map(toCase),
    decision:
      plan.decided_by && plan.decided_at
        ? {
            by: plan.decided_by,
            userId: plan.decided_by_user_id,
            userName: createOwnerNameResolver()(plan.decided_by_user_id),
            at: iso(plan.decided_at),
          }
        : null,
    noCasesReason: plan.no_cases_reason,
    staleReason: plan.stale_reason,
    staleAt: plan.stale_at ? iso(plan.stale_at) : null,
    draftError: plan.draft_error,
    updatedAt: iso(plan.updated_at),
  };
}

/**
 * The approved acceptance cases of a session: its card's list, else its own. Null
 * when there is none, it is stale or being drafted again, or no cases are needed.
 * The builder's prompt and Finalize QA both read it here, so they cannot disagree.
 */
export function approvedAcceptanceCases(
  sessionId: string,
  projectId: string,
): AcceptanceCaseList | null {
  const list = getAcceptanceCases(acceptanceCaseTargetForSession(sessionId, projectId));
  return list.state === 'approved' ? list : null;
}

/** For a page of cards, in one query. Cards without a list are left out. */
export function loadAcceptanceCaseSummaries(
  stmts: Stmts,
  cardIds: readonly string[],
): Map<string, CardAcceptanceCaseSummary> {
  // Embedders of the board routes may bring only the statements they use.
  if (cardIds.length === 0 || !stmts.listCasePlansForCardIds) return new Map();
  const ids = JSON.stringify(cardIds);
  const waiting = new Set(
    (stmts.listHeldSessionsForCardIds?.all(ids) ?? [])
      .filter((row) => sessionCaseWait(stmts, row.session_id) === 'person')
      .map((row) => row.card_id),
  );
  return new Map(
    stmts.listCasePlansForCardIds
      .all(ids)
      .map((row) => [
        row.card_id,
        { ...acceptanceCaseSummary(row), acceptance_case_waiting: waiting.has(row.card_id) },
      ]),
  );
}

export function cardAcceptanceCaseState(cardId: string): AcceptanceCaseState {
  return stateOf(getStmts().getCardCasePlan.get(cardId));
}

/** Send these sessions again: their payload carries the state of their list. */
export function broadcastSessionAcceptanceCases(
  broadcast: BroadcastFn,
  sessionIds: ReadonlyArray<string | null | undefined>,
): void {
  const stmts = getStmts();
  for (const id of new Set(sessionIds)) {
    const row = id ? (stmts.getSession.get(id) as SessionRow | undefined) : undefined;
    if (!row || row.deleted_at) continue;
    broadcast({ type: 'session-updated', session: enrichSessionForClient(row, stmts) });
  }
}

type ChangeListener = (target: AcceptanceCaseTarget) => void;
let changeListener: ChangeListener | null = null;

/** The session gate goes on when a list changes, whoever changed it. */
export function onAcceptanceCasesChanged(listener: ChangeListener | null): void {
  changeListener = listener;
}

/** Run `write` in a transaction, then tell clients when it changed the list. */
function change(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
  write: (plan: QaPlanRow | undefined) => void,
): AcceptanceCaseList {
  const version = () => {
    const plan = planOf(target);
    return plan ? `${plan.id}:${plan.case_revision}` : '';
  };
  const [changed, list] = getDb()
    .transaction(() => {
      const before = version();
      write(planOf(target));
      return [version() !== before, getAcceptanceCases(target)] as const;
    })
    .immediate();
  if (changed && deps.broadcast) {
    if (target.cardId === null) {
      broadcastSessionAcceptanceCases(deps.broadcast, [target.sessionId]);
    } else {
      deps.broadcast({ type: 'kanban_update', projectId: target.projectId });
      const card = getStmts().getKanbanCard.get(target.cardId) as KanbanCardRow | undefined;
      broadcastSessionAcceptanceCases(deps.broadcast, [card?.session_id]);
    }
  }
  if (changed) changeListener?.(target);
  return list;
}

function assertRevision(plan: QaPlanRow | undefined, expected: number | undefined): void {
  const current = revisionOf(plan);
  if (expected === undefined || expected === current) return;
  throw new AcceptanceCaseError(
    'revision_conflict',
    `The acceptance cases changed since revision ${expected}. Read them again (now ${current}).`,
  );
}

type Fields = Partial<
  Pick<
    QaPlanRow,
    | 'case_state'
    | 'session_id'
    | 'approved_at'
    | 'decided_by'
    | 'decided_by_user_id'
    | 'decided_at'
    | 'stale_at'
    | 'stale_reason'
    | 'no_cases_reason'
    | 'drafting_session_id'
    | 'draft_error'
    | 'request_key'
  >
>;

const UNDECIDED = {
  approved_at: null,
  decided_by: null,
  decided_by_user_id: null,
  decided_at: null,
} satisfies Fields;
const NOT_STALE = { stale_at: null, stale_reason: null } satisfies Fields;

/** Every change of a list goes through here, so each one has its own revision. */
function writePlan(planId: string, fields: Fields): void {
  const set = Object.keys(fields).map((column) => `${column} = @${column}`);
  getDb()
    .prepare(
      `UPDATE qa_plans SET ${[...set, 'case_revision = case_revision + 1', "updated_at = datetime('now')"].join(', ')}
        WHERE id = @id`,
    )
    .run({ ...fields, id: planId });
}

const now = (): string => getDb().prepare("SELECT datetime('now')").pluck().get() as string;

function createPlan(
  target: AcceptanceCaseTarget,
  sessionId: string | null,
  createdBy: string | null,
): string {
  const s = getStmts();
  const planId = randomUUID();
  const subject =
    target.cardId === null
      ? (s.getSession.get(target.sessionId) as SessionRow | undefined)?.name
      : (s.getKanbanCard.get(target.cardId) as KanbanCardRow | undefined)?.title;
  const title = `Acceptance cases: ${subject || 'Untitled'}`.slice(0, 200);
  s.insertQaPlan.run(planId, target.projectId, 'card', title, '', target.cardId, createdBy);
  // A session's own list is found by its session.
  const owner = target.cardId === null ? target.sessionId : sessionId;
  getDb().prepare('UPDATE qa_plans SET session_id = ? WHERE id = ?').run(owner, planId);
  return planId;
}

/** The plan to write a list into. What a failed drafting left is not one. */
function planForList(
  target: AcceptanceCaseTarget,
  plan: QaPlanRow | undefined,
  sessionId: string | null,
  createdBy: string | null,
): string {
  if (plan?.case_state) return plan.id;
  if (plan) getStmts().deleteQaPlan.run(plan.id);
  return createPlan(target, sessionId, createdBy);
}

/** Make the plan's cases `inputs`, in that order. Returns whether anything changed. */
function writeCases(planId: string, inputs: readonly AcceptanceCaseInput[]): boolean {
  const db = getDb();
  const s = getStmts();
  const existing = s.listQaCasesByPlan.all(planId);
  const byId = new Map(existing.map((row) => [row.id, row]));
  const kept = new Set<string>();
  for (const { id } of inputs) {
    if (id === undefined) continue;
    if (!byId.has(id) || kept.has(id)) {
      throw new AcceptanceCaseError('unknown_case', `Case ${id} is not in this list, or is twice.`);
    }
    kept.add(id);
  }
  let changed = false;
  for (const row of existing) {
    if (kept.has(row.id)) continue;
    db.prepare('DELETE FROM qa_cases WHERE id = ?').run(row.id);
    changed = true;
  }
  const update = db.prepare(
    `UPDATE qa_cases SET title = @title, steps = @steps, expected = @expected,
       screen_size = @screen_size, feature_id = @feature_id, covers = @covers,
       position = @position, version = version + @edited, updated_at = datetime('now')
      WHERE id = @id`,
  );
  inputs.forEach((input, position) => {
    const row = input.id === undefined ? undefined : byId.get(input.id);
    // A field left out keeps the value of an existing case.
    const next = {
      title: input.title,
      steps: input.steps,
      expected: input.expected,
      screen_size: input.screenSize ?? qaScreenSizeOf(row?.screen_size),
      feature_id: input.featureId === undefined ? (row?.feature_id ?? null) : input.featureId,
      covers: input.covers === undefined ? (row?.covers ?? null) : input.covers,
    };
    const edited =
      !row || (Object.keys(next) as Array<keyof typeof next>).some((k) => next[k] !== row[k]);
    if (!edited && row.position === position) return;
    const id = row?.id ?? randomUUID();
    if (!row) s.insertQaCase.run(id, planId, position, next.title, next.steps, next.expected);
    update.run({ ...next, id, position, edited: row && edited ? 1 : 0 });
    changed = true;
  });
  return changed;
}

const inputOf = (row: QaCaseRow): AcceptanceCaseInput => ({
  id: row.id,
  title: row.title,
  steps: row.steps,
  expected: row.expected,
});

/** The cases the Hub proposed for an escaped defect. */
const proposedRows = (planId: string): QaCaseRow[] =>
  getStmts()
    .listQaCasesByPlan.all(planId)
    .filter((row) => row.escaped_defect_id !== null);

/** Put a proposed case at the end of the list. False when the list is full. */
function appendProposed(
  planId: string,
  proposed: Omit<AcceptanceCaseInput, 'id'>,
  escapedDefectId: string,
): boolean {
  const before = getStmts().listQaCasesByPlan.all(planId);
  if (before.length >= ACCEPTANCE_CASE_LIMITS.cases) return false;
  writeCases(planId, [...before.map(inputOf), proposed]);
  const known = new Set(before.map((row) => row.id));
  const added = getStmts()
    .listQaCasesByPlan.all(planId)
    .find((row) => !known.has(row.id))!;
  getDb()
    .prepare('UPDATE qa_cases SET escaped_defect_id = ? WHERE id = ?')
    .run(escapedDefectId, added.id);
  return true;
}

/**
 * Add a case the Hub proposes for an escaped defect to a card's draft, making one
 * when the card has no list. While a first draft is written it joins the cases of
 * that draft. A list someone decided about, also one that is stale or drafted
 * again, is left alone: false.
 *
 * It waits for a person. A session's own draft keeps it, and a session whose list
 * the Hub approves sets it aside first (`setAsideProposedCases`).
 */
export function proposeAcceptanceCase(
  deps: AcceptanceCaseDeps,
  target: { projectId: string; cardId: string },
  proposed: Omit<AcceptanceCaseInput, 'id'>,
  escapedDefectId: string,
): boolean {
  let added = false;
  change(deps, target, (plan) => {
    const state = stateOf(plan);
    if (plan && state === 'drafting' && !plan.decided_by && !plan.stale_at) {
      // The revision is the claim of the session that drafts, so it stays.
      added = appendProposed(plan.id, proposed, escapedDefectId);
      return;
    }
    if (state !== 'none' && state !== 'draft') return;
    const planId = planForList(target, plan, null, null);
    added = appendProposed(planId, proposed, escapedDefectId);
    if (!added) return;
    writePlan(planId, {
      ...UNDECIDED,
      ...NOT_STALE,
      case_state: 'draft',
      no_cases_reason: null,
      draft_error: null,
    });
  });
  return added;
}

/**
 * A person takes a proposed case into the list, whatever was decided about it. As
 * with any edit, an approved list is then stale and one that was not needed a draft.
 */
export function addProposedCaseToList(
  deps: AcceptanceCaseDeps,
  target: { projectId: string; cardId: string },
  proposed: Omit<AcceptanceCaseInput, 'id'>,
  escapedDefectId: string,
): AcceptanceCaseList {
  return change(deps, target, (plan) => {
    const state = stateOf(plan);
    if (state === 'drafting') {
      throw illegal(state, 'The cases are being drafted. Add this one when that is done');
    }
    const planId = planForList(target, plan, null, null);
    if (!appendProposed(planId, proposed, escapedDefectId)) {
      throw illegal(state, `A list has at most ${ACCEPTANCE_CASE_LIMITS.cases} cases`);
    }
    const decided = state === 'approved' || state === 'stale';
    writePlan(planId, {
      ...UNDECIDED,
      case_state: decided ? 'stale' : 'draft',
      no_cases_reason: null,
      draft_error: null,
      ...(state === 'approved' ? { stale_at: now(), stale_reason: 'cases_edited' } : {}),
      ...(decided ? {} : NOT_STALE),
    });
  });
}

/** Whether the draft has nothing but proposed cases, so nobody drafted the change itself yet. */
export function isProposalOnlyDraft(target: AcceptanceCaseTarget): boolean {
  const plan = planOf(target);
  if (plan?.case_state !== 'draft' || plan.drafting_session_id) return false;
  const cases = getStmts().listQaCasesByPlan.all(plan.id);
  return cases.length > 0 && cases.every((row) => row.escaped_defect_id !== null);
}

/**
 * Take the proposed cases out of a draft the Hub is about to approve: only a person
 * may approve them. Each waits on the card again (`escaped_defects.proposed_as`), and
 * a comment says so. False without any.
 */
export function setAsideProposedCases(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
): boolean {
  if (target.cardId === null) return false;
  let found = false;
  change(deps, target, (plan) => {
    if (plan?.case_state !== 'draft') return;
    const proposed = proposedRows(plan.id);
    if (proposed.length === 0) return;
    found = true;
    const s = getStmts();
    const rest = s.listQaCasesByPlan.all(plan.id).filter((row) => row.escaped_defect_id === null);
    const wait = getDb().prepare(
      `UPDATE escaped_defects SET proposed_as = 'pending', proposed_case = ? WHERE id = ?`,
    );
    for (const row of proposed) {
      const { id: _id, ...content } = inputOf(row);
      const kept = { ...content, featureId: row.feature_id, covers: row.covers };
      wait.run(JSON.stringify(kept), row.escaped_defect_id);
      s.createKanbanCardComment.run(
        randomUUID(),
        target.cardId,
        'Agent Hub',
        proposedCaseComment(
          row,
          'The session approves its cases by itself, so this one is not in its list. A person can add it under "Suspected cause" on this card.',
        ),
      );
    }
    if (rest.length === 0 && !plan.no_cases_reason) return void s.deleteQaPlan.run(plan.id);
    writeCases(plan.id, rest.map(inputOf));
    writePlan(plan.id, {});
  });
  return found;
}

/** A proposed case that cannot go into the list. `why` says so. */
export function proposedCaseComment(
  proposed: Pick<AcceptanceCaseInput, 'title' | 'steps' | 'expected'>,
  why: string,
): string {
  return [
    `Proposed acceptance case for an escaped defect. ${why}`,
    `**${proposed.title}**`,
    `Steps:\n\n${proposed.steps}`,
    `Expected: ${proposed.expected}`,
  ].join('\n\n');
}

export interface EditAcceptanceCasesInput {
  cases: AcceptanceCaseInput[];
  expectedRevision?: number;
  /** The session that writes the list, when one does. Recorded on a new list. */
  sessionId?: string | null;
  /** The user behind the edit. Recorded on a new list. */
  userId?: string | null;
}

/** Replace the cases. Sending an approved list back unchanged keeps its approval. */
export function editAcceptanceCases(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
  input: EditAcceptanceCasesInput,
): AcceptanceCaseList {
  return change(deps, target, (plan) => {
    assertRevision(plan, input.expectedRevision);
    const planId = planForList(target, plan, input.sessionId ?? null, input.userId ?? null);
    const changed = writeCases(planId, input.cases);
    // The edit ends a drafting, so what counts is the approval under it.
    const drafting = plan?.case_state === 'drafting';
    const state = drafting && plan.approved_at ? 'approved' : stateOf(plan);
    if (state === 'approved' || state === 'stale') {
      if (!changed) {
        if (drafting || plan?.draft_error) {
          writePlan(planId, { case_state: state, draft_error: null });
        }
        return;
      }
      writePlan(planId, {
        ...UNDECIDED,
        case_state: 'stale',
        no_cases_reason: null,
        draft_error: null,
        ...(state === 'approved' ? { stale_at: now(), stale_reason: 'cases_edited' } : {}),
      });
    } else if (changed || state !== 'draft' || plan?.draft_error) {
      writePlan(planId, {
        ...UNDECIDED,
        ...NOT_STALE,
        case_state: 'draft',
        no_cases_reason: null,
        draft_error: null,
      });
    }
  });
}

function illegal(state: AcceptanceCaseState, what: string): AcceptanceCaseError {
  return new AcceptanceCaseError('illegal_state', `${what} (state: ${state}).`);
}

/**
 * Approve the list as it is. The Hub (`auto`) may only approve a fresh draft: a
 * stale list has to be drafted again or approved by a person.
 */
export function approveAcceptanceCases(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
  input: { approver: QaPlanApprover; expectedRevision?: number },
): AcceptanceCaseList {
  return change(deps, target, (plan) => {
    assertRevision(plan, input.expectedRevision);
    const state = stateOf(plan);
    if (state === 'approved') return;
    const allowed = state === 'draft' || (state === 'stale' && input.approver.by === 'user');
    if (!plan || !allowed) throw illegal(state, 'There is no draft to approve');
    if (getStmts().countQaCasesByPlan.get(plan.id)!.n === 0) {
      throw new AcceptanceCaseError(
        'no_cases',
        'The draft has no cases. Add cases, or mark them as not needed.',
      );
    }
    writePlan(plan.id, {
      ...NOT_STALE,
      case_state: 'approved',
      no_cases_reason: null,
      draft_error: null,
    });
    approveQaPlan(plan.id, input.approver);
  });
}

/** Record the decision that nothing needs testing. The cases, if any, are kept. */
export function markAcceptanceCasesNotNeeded(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
  input: { decider: QaPlanApprover; reason?: string | null; expectedRevision?: number },
): AcceptanceCaseList {
  return change(deps, target, (plan) => {
    assertRevision(plan, input.expectedRevision);
    const state = stateOf(plan);
    if (state === 'not_needed') return;
    const { decider } = input;
    if (decider.by === 'auto' && !(state === 'draft' && plan?.no_cases_reason)) {
      throw illegal(state, 'The draft does not say that there is nothing to test');
    }
    const userId = decider.by === 'user' ? decider.userId : null;
    const planId = planForList(target, plan, null, userId);
    writePlan(planId, {
      ...NOT_STALE,
      case_state: 'not_needed',
      approved_at: null,
      no_cases_reason: input.reason?.trim() || plan?.no_cases_reason || null,
      draft_error: null,
    });
    getStmts().setQaPlanDecision.run(decider.by, userId, planId);
  });
}

/**
 * The session `sessionId`, which need not exist yet, starts drafting. The cases
 * there are stay until its draft is submitted, and so does a decision about them.
 * Refused while another draft is written, and when the list is approved or not
 * needed unless `replaceApproved` says that it may go.
 */
export function beginAcceptanceCaseDraft(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
  input: {
    sessionId: string;
    userId?: string | null;
    replaceApproved?: boolean;
    expectedRevision?: number;
    /** `caseRequestKey` of what it is drafted from. */
    requestKey?: string | null;
  },
): AcceptanceCaseDraftClaim {
  const list = change(deps, target, (plan) => {
    const state = stateOf(plan);
    // Before the revision, which the drafting raised: this says what is going on.
    if (state === 'drafting') {
      throw new AcceptanceCaseError('already_drafting', 'The cases are being drafted already.');
    }
    assertRevision(plan, input.expectedRevision);
    if ((state === 'approved' || state === 'not_needed') && !input.replaceApproved) {
      throw new AcceptanceCaseError(
        'approved_needs_confirmation',
        state === 'approved'
          ? 'These cases are approved. Confirm that a new draft may replace them.'
          : 'It was decided that no cases are needed. Confirm that a new draft may replace that.',
      );
    }
    const planId = plan?.id ?? createPlan(target, null, input.userId ?? null);
    const requestKey = input.requestKey ?? null;
    if (plan && !fitsRequest(plan, requestKey)) {
      // A failed draft must not bring back the cases of another request.
      writeCases(planId, []);
      writePlan(planId, { ...UNDECIDED, ...NOT_STALE, no_cases_reason: null });
    }
    writePlan(planId, {
      case_state: 'drafting',
      drafting_session_id: input.sessionId,
      request_key: requestKey,
    });
  });
  return { planId: list.planId!, revision: list.revision };
}

/** The list a draft claim is about, wherever it is now: its session may have been linked to a card. */
function claimedTarget(claim: AcceptanceCaseDraftClaim): AcceptanceCaseTarget {
  const plan = getStmts().getQaPlan.get(claim.planId);
  if (plan?.kind === 'card' && plan.case_state === 'drafting') {
    if (plan.case_revision === claim.revision) {
      if (plan.card_id) return { projectId: plan.project_id, cardId: plan.card_id };
      if (plan.session_id) {
        return { projectId: plan.project_id, cardId: null, sessionId: plan.session_id };
      }
    }
  }
  throw new AcceptanceCaseError(
    'revision_conflict',
    'This draft is no longer wanted: someone changed the list, or it is gone.',
  );
}

/** Whether the draft can still be submitted, and whose list it is for still exists. */
export function isAcceptanceCaseDraftWanted(claim: AcceptanceCaseDraftClaim): boolean {
  try {
    const target = claimedTarget(claim);
    if (target.cardId !== null) return true;
    const session = getStmts().getSession.get(target.sessionId) as SessionRow | undefined;
    return Boolean(session && !session.deleted_at);
  } catch (e) {
    if (e instanceof AcceptanceCaseError) return false;
    throw e;
  }
}

/**
 * Store what the drafting session wrote, replacing the cases there were. Cases the
 * Hub proposed for an escaped defect stay, after the new ones.
 */
export function submitAcceptanceCaseDraft(
  deps: AcceptanceCaseDeps,
  claim: AcceptanceCaseDraftClaim,
  draft: AcceptanceCaseDraft,
): AcceptanceCaseList {
  const cases = 'cases' in draft ? draft.cases.map(({ id: _id, ...c }) => c) : [];
  const reason = 'nothingToTest' in draft ? draft.nothingToTest.trim() : null;
  if (cases.length === 0 && !reason) {
    throw new AcceptanceCaseError('no_cases', 'A draft needs cases, or why there are none.');
  }
  const target = claimedTarget(claim);
  return change(deps, target, (plan) => {
    const drafter = plan?.drafting_session_id;
    const proposed = proposedRows(claim.planId);
    writeCases(claim.planId, [...cases, ...proposed.map(inputOf)]);
    writePlan(claim.planId, {
      ...UNDECIDED,
      ...NOT_STALE,
      case_state: 'draft',
      no_cases_reason: proposed.length > 0 ? null : reason,
      draft_error: null,
      // A session's own list is found by its session, so it keeps that one.
      ...(target.cardId !== null && drafter && getStmts().getSession.get(drafter)
        ? { session_id: drafter }
        : {}),
    });
  });
}

/**
 * The session stopped without a draft: go back to the list there was before,
 * decision included. `error` tells a person why, when there is something to tell.
 */
export function abandonAcceptanceCaseDraft(
  deps: AcceptanceCaseDeps,
  claim: AcceptanceCaseDraftClaim,
  error?: string,
): AcceptanceCaseList {
  return change(deps, claimedTarget(claim), () => {
    const s = getStmts();
    const plan = s.getQaPlan.get(claim.planId)!;
    const hasList = plan.no_cases_reason || s.countQaCasesByPlan.get(claim.planId)!.n > 0;
    let before: QaPlanRow['case_state'] = hasList ? 'draft' : null;
    if (plan.stale_at) before = 'stale';
    if (plan.decided_by) before = plan.approved_at ? 'approved' : 'not_needed';
    if (!before && !error) return void s.deleteQaPlan.run(claim.planId);
    writePlan(claim.planId, { case_state: before, draft_error: error ?? null });
  });
}

/**
 * Whether a list is about the request with this key. Null on either side fits: a
 * described card says what is wanted, and a list a person wrote names no request.
 * What was decided for a card holds for every session on it.
 */
function fitsRequest(plan: QaPlanRow, requestKey: string | null): boolean {
  if (!requestKey || !plan.request_key || plan.request_key === requestKey) return true;
  return plan.card_id !== null && plan.decided_by !== null;
}

export function acceptanceCasesFitRequest(
  target: AcceptanceCaseTarget,
  requestKey: string | null,
): boolean {
  const plan = planOf(target);
  return !plan || fitsRequest(plan, requestKey);
}

/**
 * Tie the list to the request that builds next. A list for another request is
 * removed, whatever its state, and one that names none is for this one from now
 * on. Returns whether it was removed.
 */
export function bindAcceptanceCasesToRequest(
  deps: AcceptanceCaseDeps,
  target: AcceptanceCaseTarget,
  requestKey: string | null,
): boolean {
  let removed = false;
  change(deps, target, (plan) => {
    if (!plan || !requestKey) return;
    removed = !fitsRequest(plan, requestKey);
    if (removed) getStmts().deleteQaPlan.run(plan.id);
    else if (!plan.request_key && plan.card_id === null) {
      getDb().prepare('UPDATE qa_plans SET request_key = ? WHERE id = ?').run(requestKey, plan.id);
    }
  });
  return removed;
}
