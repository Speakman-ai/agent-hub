/**
 * Drafts acceptance cases before any code exists: a hidden session of the
 * project's QA agent writes them from the card, the decisions of its epic and
 * the feature map, or from the first request of a session without a card.
 *
 * `startAcceptanceCaseDraft` returns at once with the list in `drafting`; its
 * `finished` promise, also from `acceptanceCaseDraftFinished`, says how it went.
 * A draft is only a proposal: approving it is up to the caller or a person.
 *
 * The waiting mirrors `finalize/qa-plan-source.ts`, which drafts for a finished
 * change. Everything is read and written in the database the call started in.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import type { AcceptanceCaseList } from '../shared/utils/acceptanceCases.js';
import {
  AcceptanceCaseError,
  abandonAcceptanceCaseDraft,
  beginAcceptanceCaseDraft,
  getAcceptanceCases,
  isAcceptanceCaseDraftWanted,
  submitAcceptanceCaseDraft,
  type AcceptanceCaseDraftClaim,
  type AcceptanceCaseTarget,
} from './card-acceptance-cases.js';
import { acceptanceCaseReachProblem, buildAcceptanceCaseSeed } from './card-case-seed.js';
import { currentDbHandle, getDb, withDbHandle, type DbHandle } from './db.js';
import { formatEpicSpecDecisionsForContext, loadChosenSpecItemsForEpic } from './epic-spec.js';
import { loadFeatureMap, type FeatureMap } from './feature-map.js';
import { resolveFinalizeQaPolicy } from './finalize/qa-gate-policy.js';
import { parseQaCasesAnswer, QA_CASES_TAG, type QaCasesAnswer } from './finalize/qa-plan-block.js';
import {
  FINALIZE_QA_DRAFT_IDLE_MS,
  FINALIZE_QA_DRAFT_TIMEOUT_MS,
} from './finalize/qa-plan-source.js';
import { finalizeTurnEndSubscriber } from './finalize/turn-end.js';
import { findProjectQaAgent } from './qa-agent-prompt.js';
import { listQaEnvironments } from './qa-environments.js';
import { openQaDraftingSession, type QaSessionCard } from './qa-session-context.js';
import { kickoffSeededTurn } from './seeded-session-kickoff.js';
import { getSessionOwner } from './session-ownership.js';
import type { BroadcastFn, KanbanCardRow, QaPlanRow, RouteDeps, SessionRow } from './types.js';

const POLL_MS = 1_000;

export type AcceptanceCaseDraftingDeps = Pick<
  RouteDeps,
  'broadcast' | 'config' | 'handleChat' | 'handleCancel' | 'findProject'
>;

export interface StartAcceptanceCaseDraftOptions {
  /** Whose account the hidden session uses. Left out: the owner of the session it is for. */
  userId?: string | null;
  /** Needed when the list is approved or not needed. */
  replaceApproved?: boolean;
  expectedRevision?: number;
  /** Tests shorten these. */
  timing?: { timeoutMs?: number; idleMs?: number; pollMs?: number };
}

/** How a drafting ended. The list is in state `draft` after the first two. */
export type AcceptanceCaseDraftOutcome =
  | { kind: 'cases'; list: AcceptanceCaseList }
  | { kind: 'nothing_to_test'; reason: string; list: AcceptanceCaseList }
  /** The list is what it was before, with `error` as its `draftError`. */
  | { kind: 'failed'; error: string }
  /** Someone edited or decided the list meanwhile, or it is gone. Read it again. */
  | { kind: 'superseded' };

/** Its message is shown to people as `draftError`. */
class DraftFailure extends Error {}
class NotWanted extends Error {}

/** The draftings of this process, by plan. One that is not here was interrupted. */
const flights = new WeakMap<Database.Database, Map<string, Promise<AcceptanceCaseDraftOutcome>>>();

function flightsOf(db: Database.Database): Map<string, Promise<AcceptanceCaseDraftOutcome>> {
  let map = flights.get(db);
  if (!map) flights.set(db, (map = new Map()));
  return map;
}

interface Subject {
  card: QaSessionCard | null;
  request: string | null;
  decisions: string | null;
  title: string;
}

function loadSubject(org: DbHandle, target: AcceptanceCaseTarget): Subject {
  const { db, stmts } = org;
  const row =
    target.cardId === null
      ? undefined
      : (stmts.getKanbanCard.get(target.cardId) as KanbanCardRow | undefined);
  const card = row
    ? {
        id: row.id,
        shortId: row.short_id ?? null,
        title: row.title,
        description: row.description,
      }
    : null;
  const sessionId = target.cardId === null ? target.sessionId : row?.session_id;
  // A described card says what is wanted; the conversation is the fallback.
  const first =
    sessionId && !card?.description?.trim()
      ? (db
          .prepare(
            `SELECT content FROM messages WHERE session_id = ? AND role = 'user'
              ORDER BY created_at ASC, rowid ASC LIMIT 1`,
          )
          .get(sessionId) as { content: string } | undefined)
      : undefined;
  const request = first?.content.trim() || null;
  if (!card && !request) {
    throw new DraftFailure('There is no request yet to draft cases from.');
  }
  const session = sessionId
    ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
    : undefined;
  return {
    card,
    request,
    decisions: row?.epic_id
      ? formatEpicSpecDecisionsForContext(loadChosenSpecItemsForEpic(stmts, row.epic_id))
      : null,
    title: `Acceptance cases: ${card?.title || session?.name || 'Untitled'}`,
  };
}

/** The newest reply holding an answer block. */
function latestAnswer(org: DbHandle, sessionId: string): QaCasesAnswer | null {
  const row = org.db
    .prepare(
      `SELECT content FROM messages
        WHERE session_id = ? AND role = 'assistant' AND instr(content, ?) > 0
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionId, `<${QA_CASES_TAG}>`) as { content: string } | undefined;
  return row ? parseQaCasesAnswer(row.content) : null;
}

/** Changes whenever another turn, such as a tool continuation, adds a message. */
function latestMessageId(org: DbHandle, sessionId: string): string | null {
  const row = org.db
    .prepare(
      'SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

type UsableAnswer = Exclude<QaCasesAnswer, { kind: 'invalid' }>;

/** Keep the first `maxCases`, and check that they say how a user gets there. */
function judge(
  answer: QaCasesAnswer | null,
  maxCases: number,
  features: FeatureMap | null,
): UsableAnswer | { kind: 'invalid'; problem: string } | null {
  if (answer?.kind !== 'cases') return answer;
  const cases = answer.cases.slice(0, maxCases);
  const problem = acceptanceCaseReachProblem(cases, features);
  if (problem) return { kind: 'invalid', problem };
  const known = new Set(features?.features.map((f) => f.id));
  return {
    kind: 'cases',
    cases: cases.map(({ featureId, ...c }) =>
      featureId && known.has(featureId) ? { ...c, featureId } : c,
    ),
  };
}

/**
 * Open the hidden session and wait for a usable answer. An agent that stops
 * without one is told what was wrong once.
 */
async function draftAnswer(
  org: DbHandle,
  deps: AcceptanceCaseDraftingDeps,
  target: AcceptanceCaseTarget,
  claim: AcceptanceCaseDraftClaim,
  sessionId: string,
  options: StartAcceptanceCaseDraftOptions,
): Promise<UsableAnswer> {
  const wanted = () => withDbHandle(org, () => isAcceptanceCaseDraftWanted(claim));
  const assertWanted = () => {
    if (!wanted()) throw new NotWanted();
  };
  const project = deps.findProject(target.projectId);
  const agent = project && findProjectQaAgent(project);
  if (!agent) throw new DraftFailure('This project has no QA agent to draft cases.');
  const { handleChat } = deps;
  if (!handleChat) throw new DraftFailure('Agents cannot be started on this server.');

  const subject = loadSubject(org, target);
  const { maxCases } = resolveFinalizeQaPolicy(project.finalizeQa);
  // Without a readable map, cases name routes.
  const features = project.cwd ? (await loadFeatureMap(project.cwd)).map : null;
  assertWanted();
  // The turn runs in the active org, so it cannot start in another one's database.
  if (getDb() !== org.db) {
    throw new DraftFailure('The active organization changed before the cases were drafted.');
  }

  const deadline = Date.now() + (options.timing?.timeoutMs ?? FINALIZE_QA_DRAFT_TIMEOUT_MS);
  const idleMs = options.timing?.idleMs ?? FINALIZE_QA_DRAFT_IDLE_MS;
  let ended: { failed: boolean; at: number; message: string | null } | null = null;
  const unsubscribe = finalizeTurnEndSubscriber.subscribe(sessionId, (outcome) => {
    ended = {
      failed: outcome === 'spawn_failed',
      at: Date.now(),
      message: latestMessageId(org, sessionId),
    };
  });
  try {
    try {
      await openQaDraftingSession(
        { config: deps.config, handleChat },
        {
          sessionId,
          agent,
          title: subject.title,
          content: buildAcceptanceCaseSeed({
            projectId: project.id,
            card: subject.card,
            request: subject.request,
            decisions: subject.decisions,
            features,
            environments: listQaEnvironments(project.id),
            maxCases,
          }),
          ownerUserId: options.userId ?? null,
          acceptTurn: wanted,
        },
      );
    } catch (e) {
      assertWanted();
      console.error('[qa] acceptance case drafting session failed to start:', e);
      throw new DraftFailure('The QA agent could not be started.');
    }

    let reminded = false;
    for (;;) {
      assertWanted();
      const end = ended as { failed: boolean; at: number; message: string | null } | null;
      if (end?.failed) {
        throw new DraftFailure('The QA agent stopped with an error before it wrote any cases.');
      }
      if (end) {
        const answer = judge(latestAnswer(org, sessionId), maxCases, features);
        if (answer && answer.kind !== 'invalid') return answer;
        const quiet =
          Date.now() - end.at >= idleMs &&
          latestMessageId(org, sessionId) === end.message &&
          !org.stmts.getActiveTask.get(sessionId);
        if (answer || quiet) {
          const problem = answer?.problem ?? `your reply had no <${QA_CASES_TAG}> block`;
          const unusable = () => {
            console.warn(
              `[qa] acceptance case draft ${sessionId} had no usable answer: ${problem}`,
            );
            return new DraftFailure('The QA agent finished without writing usable cases.');
          };
          if (reminded || getDb() !== org.db) throw unusable();
          reminded = true;
          ended = null;
          await kickoffSeededTurn({
            handleChat,
            agentId: agent.id,
            sessionId,
            content: `Your answer could not be used: ${problem}. Reply again with one complete <${QA_CASES_TAG}> block in the format described above, and nothing after it.`,
            acceptTurn: wanted,
          }).catch(() => {
            assertWanted();
            throw unusable();
          });
        }
      }
      if (Date.now() >= deadline) {
        throw new DraftFailure('The QA agent did not finish drafting in time.');
      }
      await new Promise((resolve) => setTimeout(resolve, options.timing?.pollMs ?? POLL_MS));
    }
  } finally {
    unsubscribe();
  }
}

/** End a drafting session: its answer is stored, or nobody wants it any more. */
function archiveDraftingSession(
  org: DbHandle,
  broadcast: BroadcastFn | undefined,
  sessionId: string,
): void {
  if (org.stmts.softDeleteSession.run(sessionId).changes === 0) return;
  broadcast?.({ type: 'session_deleted', sessionId });
}

/** Put the list back as it was. False when it is no longer this drafting's to change. */
function giveUp(
  org: DbHandle,
  broadcast: BroadcastFn | undefined,
  claim: AcceptanceCaseDraftClaim,
  error?: string,
): boolean {
  try {
    withDbHandle(org, () => abandonAcceptanceCaseDraft({ broadcast }, claim, error));
    return true;
  } catch (e) {
    if (e instanceof AcceptanceCaseError) return false;
    throw e;
  }
}

async function run(
  org: DbHandle,
  deps: AcceptanceCaseDraftingDeps,
  target: AcceptanceCaseTarget,
  claim: AcceptanceCaseDraftClaim,
  sessionId: string,
  options: StartAcceptanceCaseDraftOptions,
): Promise<AcceptanceCaseDraftOutcome> {
  const { broadcast } = deps;
  try {
    const answer = await draftAnswer(org, deps, target, claim, sessionId, options);
    const list = withDbHandle(org, () =>
      submitAcceptanceCaseDraft(
        { broadcast },
        claim,
        answer.kind === 'cases' ? { cases: answer.cases } : { nothingToTest: answer.reason },
      ),
    );
    return answer.kind === 'cases'
      ? { kind: 'cases', list }
      : { kind: 'nothing_to_test', reason: answer.reason, list };
  } catch (e) {
    if (org.stmts.getSession.get(sessionId)) deps.handleCancel?.(sessionId);
    if (e instanceof NotWanted || e instanceof AcceptanceCaseError) {
      giveUp(org, broadcast, claim);
      return { kind: 'superseded' };
    }
    if (!(e instanceof DraftFailure)) console.error('[qa] drafting acceptance cases failed:', e);
    const error = e instanceof DraftFailure ? e.message : 'Drafting failed unexpectedly.';
    return giveUp(org, broadcast, claim, error)
      ? { kind: 'failed', error }
      : { kind: 'superseded' };
  } finally {
    archiveDraftingSession(org, broadcast, sessionId);
  }
}

/**
 * Start drafting the list of `target` in a hidden QA session. Throws
 * `AcceptanceCaseError` when that is refused: `already_drafting`,
 * `approved_needs_confirmation` or `revision_conflict`. Whatever goes wrong
 * later ends up in `finished`, which never rejects, and in `draftError`.
 */
export function startAcceptanceCaseDraft(
  deps: AcceptanceCaseDraftingDeps,
  target: AcceptanceCaseTarget,
  options: StartAcceptanceCaseDraftOptions = {},
): { list: AcceptanceCaseList; finished: Promise<AcceptanceCaseDraftOutcome> } {
  const org = currentDbHandle();
  const live = flightsOf(org.db);
  const before = getAcceptanceCases(target);
  if (before.state === 'drafting' && !live.has(before.planId!)) {
    closeInterruptedDraft(org, deps.broadcast, org.stmts.getQaPlan.get(before.planId!)!);
  }

  const forSession =
    target.cardId === null
      ? target.sessionId
      : (org.stmts.getKanbanCard.get(target.cardId) as KanbanCardRow | undefined)?.session_id;
  const userId = options.userId ?? (forSession ? getSessionOwner(forSession) : null);
  const sessionId = randomUUID();
  const claim = beginAcceptanceCaseDraft({ broadcast: deps.broadcast }, target, {
    sessionId,
    userId,
    replaceApproved: options.replaceApproved,
    expectedRevision: options.expectedRevision,
  });
  const list = getAcceptanceCases(target);
  // Begins after this call, so that the caller sees `drafting` first.
  const finished = Promise.resolve()
    .then(() => run(org, deps, target, claim, sessionId, { ...options, userId }))
    .catch((e: unknown): AcceptanceCaseDraftOutcome => {
      console.error('[qa] ending an acceptance case draft failed:', e);
      return { kind: 'failed', error: 'Drafting failed unexpectedly.' };
    })
    .finally(() => {
      if (live.get(claim.planId) === finished) live.delete(claim.planId);
    });
  live.set(claim.planId, finished);
  return { list, finished };
}

/**
 * How the drafting in progress for `target` ends, whoever started it, or null
 * when none is. Never rejects. It is gone after a restart of the Hub, which
 * leaves the list as it was before the drafting.
 */
export function acceptanceCaseDraftFinished(
  target: AcceptanceCaseTarget,
): Promise<AcceptanceCaseDraftOutcome> | null {
  const { state, planId } = getAcceptanceCases(target);
  return (state === 'drafting' && planId && flightsOf(getDb()).get(planId)) || null;
}

function closeInterruptedDraft(
  org: DbHandle,
  broadcast: BroadcastFn | undefined,
  plan: QaPlanRow,
): void {
  giveUp(
    org,
    broadcast,
    { planId: plan.id, revision: plan.case_revision },
    'Agent Hub restarted while the cases were being drafted. Draft them again.',
  );
  if (!plan.drafting_session_id) return;
  // Without its task row, boot does not resume a turn nobody waits for.
  org.stmts.deleteActiveTask.run(plan.drafting_session_id);
  archiveDraftingSession(org, broadcast, plan.drafting_session_id);
}

/**
 * End the drafts an earlier process left open in the active organization, like
 * `closeInterruptedFinalizeQaDrafts` and at the same times: at boot before
 * interrupted turns are resumed, and when an organization becomes active.
 */
export function closeInterruptedAcceptanceCaseDrafts(broadcast?: BroadcastFn): void {
  const org = currentDbHandle();
  const live = flightsOf(org.db);
  const plans = org.db
    .prepare(
      `SELECT * FROM qa_plans WHERE kind = 'card' AND case_state = 'drafting'
          AND (card_id IS NOT NULL OR session_id IS NOT NULL)`,
    )
    .all() as QaPlanRow[];
  for (const plan of plans) {
    if (!live.has(plan.id)) closeInterruptedDraft(org, broadcast, plan);
  }
}
