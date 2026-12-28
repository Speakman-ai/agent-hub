/**
 * Where Finalize QA gets its cases for an unmerged change. In order:
 *   1. the plan this run family already has, so the cases stay fixed while the
 *      agent is fixing and when infrastructure forces a retry;
 *   2. a copy of a plan a person approved for the session's card;
 *   3. "nothing to test", when only docs or automated tests changed;
 *   4. cases the project's QA agent drafts in a hidden session.
 *
 * The decision is stored in `finalize_qa_plans` under the family's first run.
 * One draft per family is in progress at a time; other callers wait for it.
 *
 * Everything is read and written in the database the call started in. A
 * drafting turn needs the active organization, so a draft that would start
 * after a switch fails instead; one already going keeps its own database.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { currentDbHandle, getDb, getStmts, withDbHandle, type DbHandle } from '../db.js';
import { findProjectQaAgent } from '../qa-authoring.js';
import { listQaEnvironments } from '../qa-environments.js';
import type { FinalizeQaPlanSource, FinalizeQaPlanStatus } from '../qa-schema.js';
import { loadQaSessionContext, openQaDraftingSession } from '../qa-session-context.js';
import { approveQaPlan } from '../qa-status.js';
import { kickoffSeededTurn } from '../seeded-session-kickoff.js';
import { qaScreenSizeOf } from '../../shared/utils/qaScreenSize.js';
import type {
  Agent,
  BroadcastFn,
  FinalizeRunRow,
  Project,
  QaCaseRow,
  QaPlanRow,
  RouteDeps,
  SessionRow,
} from '../types.js';
import { sleepUnlessAborted } from './abortable-sleep.js';
import { runChain } from './late-finding-follow-up.js';
import { parseQaCasesAnswer, QA_CASES_TAG, type QaCasesAnswer } from './qa-plan-block.js';
import { nothingToTestByRule, readQaChange, type QaChange, type RunGit } from './qa-plan-change.js';
import { buildFinalizeQaDraftSeed } from './qa-plan-seed.js';
import { finalizeTurnEndSubscriber } from './turn-end.js';

/** Limit on the whole drafting session, separate from the QA run's own limit. */
export const FINALIZE_QA_DRAFT_TIMEOUT_MS = 15 * 60_000;
/** Quiet time after a turn without an answer before the agent counts as stopped. */
export const FINALIZE_QA_DRAFT_IDLE_MS = 2 * 60_000;
const POLL_MS = 1_000;

export type FinalizeQaPlanDeps = Pick<
  RouteDeps,
  'broadcast' | 'config' | 'handleChat' | 'handleCancel'
> & { runGit?: RunGit };

export interface FinalizeQaPlanRequest {
  project: Project;
  /** The Finalize run asking. Its retry chain identifies the run family. */
  runId: string;
  sessionId: string;
  /** Worktree holding the commits, as for `QaEnvironmentService.start`. */
  sourcePath: string;
  baseSha: string;
  headSha: string;
  /** From the resolved Finalize QA policy. */
  maxCases: number;
  ownerUserId: string | null;
  /** The database the run lives in, when the active org may have changed since. */
  org?: DbHandle;
  signal?: AbortSignal;
  /** Tests shorten these. */
  timing?: { timeoutMs?: number; idleMs?: number; pollMs?: number };
}

export type FinalizeQaPlanFailure =
  | 'run_missing'
  | 'no_qa_agent'
  | 'chat_unavailable'
  | 'org_changed'
  | 'change_unreadable'
  | 'spawn_failed'
  | 'agent_failed'
  | 'no_answer'
  | 'timeout'
  | 'draft_removed'
  | 'unexpected';

/** `failed` is always an infrastructure outcome, never a fault in the change. */
export type FinalizeQaPlanOutcome =
  | {
      kind: 'plan';
      /** Approved, kind `finalize`, ready for `launchQaRun` with an environment. */
      plan: QaPlanRow;
      cases: QaCaseRow[];
      source: 'card_plan' | 'agent';
      /** The person's plan the cases were copied from (`card_plan`). */
      copiedFromPlanId: string | null;
      /** Cases left out because of `maxCases`. */
      omittedCases: number;
      /** The family already had this plan. */
      reused: boolean;
    }
  | { kind: 'nothing_to_test'; reason: string; source: 'rule' | 'agent'; reused: boolean }
  | { kind: 'failed'; code: FinalizeQaPlanFailure; error: string };

interface FamilyRow {
  family_run_id: string;
  status: FinalizeQaPlanStatus;
  source: FinalizeQaPlanSource | null;
  plan_id: string | null;
  copied_from_plan_id: string | null;
  omitted_cases: number;
  reason: string | null;
  diff_fingerprint: string | null;
  drafting_session_id: string | null;
}

class DraftFailure extends Error {
  constructor(
    readonly code: FinalizeQaPlanFailure,
    message: string,
  ) {
    super(message);
  }
}

/** Whether the family still has the draft `draftingId`; its project's deletion removes it. */
function holdsDraft(db: Database.Database, familyId: string, draftingId: string): boolean {
  return readFamily(db, familyId)?.drafting_session_id === draftingId;
}

const draftRemoved = () =>
  new DraftFailure('draft_removed', 'The draft was removed while it was being written.');

/** One family's decision in progress in this process. */
interface Flight {
  outcome: Promise<FinalizeQaPlanOutcome>;
  waiters: number;
  abort: AbortController;
  /** Names this flight's claim on the family row, once it has one. */
  draftingId: string | null;
  /** Stops the drafting session, once there is one. */
  stop: (() => void) | null;
}

const flights = new WeakMap<Database.Database, Map<string, Flight>>();

function flightsOf(db: Database.Database): Map<string, Flight> {
  let map = flights.get(db);
  if (!map) flights.set(db, (map = new Map()));
  return map;
}

function readFamily(db: Database.Database, familyId: string): FamilyRow | undefined {
  return db.prepare('SELECT * FROM finalize_qa_plans WHERE family_run_id = ?').get(familyId) as
    | FamilyRow
    | undefined;
}

type FamilyWrite = Partial<Omit<FamilyRow, 'family_run_id'>> & { status: FinalizeQaPlanStatus };

/** Replace the family's decision; every field not given is cleared. */
function writeFamily(
  db: Database.Database,
  familyId: string,
  req: Pick<FinalizeQaPlanRequest, 'project' | 'sessionId' | 'headSha'>,
  fields: FamilyWrite,
): void {
  db.prepare(
    `INSERT INTO finalize_qa_plans
       (family_run_id, project_id, session_id, head_sha, status, source, plan_id,
        copied_from_plan_id, omitted_cases, reason, diff_fingerprint, drafting_session_id)
     VALUES (@family_run_id, @project_id, @session_id, @head_sha, @status, @source, @plan_id,
        @copied_from_plan_id, @omitted_cases, @reason, @diff_fingerprint, @drafting_session_id)
     ON CONFLICT(family_run_id) DO UPDATE SET
       head_sha = excluded.head_sha, status = excluded.status, source = excluded.source,
       plan_id = excluded.plan_id, copied_from_plan_id = excluded.copied_from_plan_id,
       omitted_cases = excluded.omitted_cases, reason = excluded.reason,
       diff_fingerprint = excluded.diff_fingerprint,
       drafting_session_id = excluded.drafting_session_id, updated_at = datetime('now')`,
  ).run({
    source: null,
    plan_id: null,
    copied_from_plan_id: null,
    omitted_cases: 0,
    reason: null,
    diff_fingerprint: null,
    drafting_session_id: null,
    ...fields,
    family_run_id: familyId,
    project_id: req.project.id,
    session_id: req.sessionId,
    head_sha: req.headSha,
  });
}

/** The family's stored plan, or null when it has none any more. */
function storedPlan(
  org: DbHandle,
  row: FamilyRow | undefined,
  reused: boolean,
): FinalizeQaPlanOutcome | null {
  if (row?.status !== 'plan' || !row.plan_id) return null;
  const plan = org.stmts.getQaPlan.get(row.plan_id);
  if (!plan) return null;
  return {
    kind: 'plan',
    plan,
    cases: org.stmts.listQaCasesByPlan.all(plan.id),
    source: row.source === 'card_plan' ? 'card_plan' : 'agent',
    copiedFromPlanId: row.copied_from_plan_id,
    omittedCases: row.omitted_cases,
    reused,
  };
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

/**
 * The plan a person most recently approved for the card. "Run QA Tests" plans
 * name the requester in `approved_by` although the server approved them, so
 * they only count once a person approves them again.
 */
function approvedCardPlan(
  org: DbHandle,
  projectId: string,
  cardId: string | null,
): QaPlanRow | undefined {
  if (!cardId) return undefined;
  return org.db
    .prepare(
      `SELECT p.* FROM qa_plans p
        WHERE p.card_id = ? AND p.project_id = ? AND p.kind = 'manual'
          AND p.approved_at IS NOT NULL AND p.approved_by IS NOT NULL
          AND p.approved_by_server = 0
          AND EXISTS (SELECT 1 FROM qa_cases c WHERE c.plan_id = p.id)
        ORDER BY p.approved_at DESC, p.rowid DESC LIMIT 1`,
    )
    .get(cardId, projectId) as QaPlanRow | undefined;
}

type NewCase = Pick<QaCaseRow, 'title' | 'steps' | 'expected'> &
  Partial<Pick<QaCaseRow, 'covers' | 'feature_id' | 'screen_size'>>;

/** Create and approve the family's plan from `cases`, keeping the first `maxCases`. */
function storePlan(
  org: DbHandle,
  familyId: string,
  req: FinalizeQaPlanRequest,
  args: {
    title: string;
    goal: string;
    cardId: string | null;
    cases: readonly NewCase[];
    source: 'card_plan' | 'agent';
    copiedFromPlanId?: string;
    draftingSessionId?: string;
  },
): FinalizeQaPlanOutcome {
  const kept = args.cases.slice(0, Math.max(1, req.maxCases));
  const omitted = args.cases.length - kept.length;
  return withDbHandle(org, () =>
    getDb().transaction(() => {
      const db = getDb();
      const s = getStmts();
      const planId = randomUUID();
      const cardId = args.cardId && s.getKanbanCard.get(args.cardId) ? args.cardId : null;
      const goal = omitted
        ? `${args.goal} ${omitted} further case(s) were left out by the limit of ${req.maxCases}.`
        : args.goal;
      // No target URL: the cases run against the environment Finalize boots.
      s.insertQaPlan.run(
        planId,
        req.project.id,
        args.title.slice(0, 200),
        goal,
        '',
        null,
        cardId,
        null,
        0,
        5,
        req.ownerUserId,
      );
      db.prepare(`UPDATE qa_plans SET kind = 'finalize' WHERE id = ?`).run(planId);
      const extras = db.prepare('UPDATE qa_cases SET covers = ?, feature_id = ? WHERE id = ?');
      kept.forEach((c, i) => {
        const caseId = randomUUID();
        s.insertQaCase.run(caseId, planId, i, c.title, c.steps, c.expected);
        extras.run(c.covers ?? null, c.feature_id ?? null, caseId);
        s.setQaCaseScreenSize.run(qaScreenSizeOf(c.screen_size), caseId);
      });
      approveQaPlan(planId, null, { byServer: true });
      writeFamily(db, familyId, req, {
        status: 'plan',
        source: args.source,
        plan_id: planId,
        copied_from_plan_id: args.copiedFromPlanId ?? null,
        omitted_cases: omitted,
        drafting_session_id: args.draftingSessionId ?? null,
      });
      return storedPlan(org, readFamily(db, familyId), false)!;
    })(),
  );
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

/**
 * Send the seed and wait for a usable answer. An agent that stops without one
 * is told what was wrong once.
 */
async function draftAnswer(
  org: DbHandle,
  deps: FinalizeQaPlanDeps & { handleChat: NonNullable<RouteDeps['handleChat']> },
  req: FinalizeQaPlanRequest,
  args: { familyId: string; agent: Agent; sessionId: string; title: string; content: string },
  signal: AbortSignal,
): Promise<UsableAnswer> {
  const { sessionId, agent, familyId } = args;
  const idleMs = req.timing?.idleMs ?? FINALIZE_QA_DRAFT_IDLE_MS;
  const timeoutMs = req.timing?.timeoutMs ?? FINALIZE_QA_DRAFT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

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
      await openQaDraftingSession(deps, {
        sessionId,
        agent,
        title: args.title,
        content: args.content,
        ownerUserId: req.ownerUserId,
        acceptTurn: () => !signal.aborted,
      });
    } catch (e) {
      signal.throwIfAborted();
      console.error('[qa] Finalize drafting session failed to start:', e);
      throw new DraftFailure('spawn_failed', 'The QA agent session failed to start.');
    }

    let reminded = false;
    for (;;) {
      signal.throwIfAborted();
      if (!holdsDraft(org.db, familyId, sessionId)) throw draftRemoved();
      const end = ended as { failed: boolean; at: number; message: string | null } | null;
      if (end?.failed) {
        throw new DraftFailure('agent_failed', 'The QA agent turn failed before drafting cases.');
      }
      if (end) {
        const answer = latestAnswer(org, sessionId);
        if (answer && answer.kind !== 'invalid') return answer;
        const quiet =
          Date.now() - end.at >= idleMs &&
          latestMessageId(org, sessionId) === end.message &&
          !org.stmts.getActiveTask.get(sessionId);
        if (answer || quiet) {
          const problem = answer?.problem ?? `your reply had no <${QA_CASES_TAG}> block`;
          if (reminded || getDb() !== org.db) {
            throw new DraftFailure('no_answer', `The QA agent gave no usable answer: ${problem}.`);
          }
          reminded = true;
          ended = null;
          await kickoffSeededTurn({
            handleChat: deps.handleChat,
            agentId: agent.id,
            sessionId,
            content: `Your answer could not be used: ${problem}. Reply again with one complete <${QA_CASES_TAG}> block in the format described above, and nothing after it.`,
            acceptTurn: () => !signal.aborted,
          }).catch(() => {
            signal.throwIfAborted();
            throw new DraftFailure('no_answer', `The QA agent gave no usable answer: ${problem}.`);
          });
        }
      }
      if (Date.now() >= deadline) {
        throw new DraftFailure(
          'timeout',
          `The QA agent did not finish drafting within ${Math.round(timeoutMs / 60_000)} minutes.`,
        );
      }
      await sleepUnlessAborted(req.timing?.pollMs ?? POLL_MS, signal);
    }
  } finally {
    unsubscribe();
  }
}

/** Work out the family's decision. Throws `DraftFailure`, or the abort reason. */
async function decide(
  org: DbHandle,
  deps: FinalizeQaPlanDeps,
  req: FinalizeQaPlanRequest,
  familyId: string,
  flight: Flight,
): Promise<FinalizeQaPlanOutcome> {
  const { signal } = flight.abort;
  const run = org.stmts.getFinalizeRun.get(req.runId) as FinalizeRunRow | undefined;
  if (!run) {
    throw new DraftFailure('run_missing', `Finalize run ${req.runId} is not in this organization.`);
  }
  const before = readFamily(org.db, familyId);
  if (before?.status === 'drafting') closeInterruptedDraft(org, deps.broadcast, before);

  const session = (org.stmts.getSession.get(req.sessionId) as SessionRow | undefined) ?? {
    id: req.sessionId,
    name: 'Session',
  };
  const context = withDbHandle(org, () => loadQaSessionContext(session, run.card_id));
  const cardId = context.card?.id ?? null;
  const title = `Finalize QA: ${context.card?.title || session.name}`;

  const approved = approvedCardPlan(org, req.project.id, cardId);
  if (approved) {
    return storePlan(org, familyId, req, {
      title,
      goal: `Cases copied from the approved QA plan "${approved.title}".`,
      cardId,
      cases: org.stmts.listQaCasesByPlan.all(approved.id),
      source: 'card_plan',
      copiedFromPlanId: approved.id,
    });
  }

  // The row is the claim that this project still wants a plan: deleting the
  // project deletes it. Taken before anything is awaited, and checked after.
  const draftingId = randomUUID();
  writeFamily(org.db, familyId, req, { status: 'drafting', drafting_session_id: draftingId });
  flight.draftingId = draftingId;
  const assertStillWanted = () => {
    signal.throwIfAborted();
    if (!holdsDraft(org.db, familyId, draftingId)) throw draftRemoved();
  };

  let change: QaChange;
  try {
    change = await readQaChange({ ...req, runGit: deps.runGit });
  } catch (e) {
    assertStillWanted();
    const detail = e instanceof Error ? e.message : String(e);
    throw new DraftFailure('change_unreadable', `The change could not be read: ${detail}`);
  }
  assertStillWanted();

  const nothing = (reason: string, source: 'rule' | 'agent', draftingSessionId?: string) => {
    writeFamily(org.db, familyId, req, {
      status: 'nothing_to_test',
      source,
      reason,
      diff_fingerprint: change.fingerprint,
      drafting_session_id: draftingSessionId ?? null,
    });
    return { kind: 'nothing_to_test', reason, source, reused: false } as const;
  };
  if (before?.status === 'nothing_to_test' && before.diff_fingerprint === change.fingerprint) {
    const source = before.source === 'rule' ? 'rule' : 'agent';
    const kept = nothing(before.reason ?? '', source, before.drafting_session_id ?? undefined);
    return { ...kept, reused: true };
  }
  const rule = nothingToTestByRule(change);
  if (rule) return nothing(rule, 'rule');

  const agent = findProjectQaAgent(req.project);
  if (!agent) throw new DraftFailure('no_qa_agent', 'This project has no QA agent.');
  const { handleChat } = deps;
  if (!handleChat) {
    throw new DraftFailure('chat_unavailable', 'Chat is unavailable on this server.');
  }
  // The turn runs in the active org, so it cannot start in another one's database.
  if (getDb() !== org.db) {
    throw new DraftFailure(
      'org_changed',
      'The active organization changed before QA cases were drafted.',
    );
  }

  flight.stop = () => {
    deps.handleCancel?.(draftingId);
    archiveDraftingSession(org, deps.broadcast, draftingId);
  };
  let answer: UsableAnswer;
  try {
    answer = await draftAnswer(
      org,
      { ...deps, handleChat },
      req,
      {
        familyId,
        agent,
        sessionId: draftingId,
        title,
        content: buildFinalizeQaDraftSeed({
          project: req.project,
          context,
          change,
          maxCases: req.maxCases,
          sourcePath: req.sourcePath,
          environments: listQaEnvironments(req.project.id, 'finalize'),
        }),
      },
      signal,
    );
    signal.throwIfAborted();
  } catch (e) {
    if (!signal.aborted) flight.stop();
    throw e;
  }
  archiveDraftingSession(org, deps.broadcast, draftingId);
  if (answer.kind === 'nothing_to_test') return nothing(answer.reason, 'agent', draftingId);
  return storePlan(org, familyId, req, {
    title,
    goal: 'Cases drafted for this change before it was merged.',
    cardId,
    cases: answer.cases.map(({ screenSize, ...c }) => ({ ...c, screen_size: screenSize })),
    source: 'agent',
    draftingSessionId: draftingId,
  });
}

function startFlight(
  org: DbHandle,
  deps: FinalizeQaPlanDeps,
  req: FinalizeQaPlanRequest,
  familyId: string,
): Flight {
  const map = flightsOf(org.db);
  const flight: Flight = {
    outcome: Promise.resolve({ kind: 'failed', code: 'unexpected', error: '' }),
    waiters: 0,
    abort: new AbortController(),
    draftingId: null,
    stop: null,
  };
  map.set(familyId, flight);
  flight.outcome = decide(org, deps, req, familyId, flight)
    .catch((e: unknown): FinalizeQaPlanOutcome => {
      // An abandoned flight already recorded its end, and another may have begun.
      if (flight.abort.signal.aborted) throw e;
      if (flight.draftingId && !holdsDraft(org.db, familyId, flight.draftingId)) {
        e = draftRemoved();
      }
      if (!(e instanceof DraftFailure)) console.error('[qa] preparing a Finalize plan failed:', e);
      const code = e instanceof DraftFailure ? e.code : 'unexpected';
      const error = e instanceof Error ? e.message : String(e);
      // A removed draft means the project went away, so leave no row behind.
      if (code !== 'draft_removed' && code !== 'run_missing') {
        writeFamily(org.db, familyId, req, { status: 'failed', reason: error });
      }
      return { kind: 'failed', code, error };
    })
    .finally(() => {
      if (map.get(familyId) === flight) map.delete(familyId);
    });
  flight.outcome.catch(() => {});
  return flight;
}

/** Wait for a flight. When its last waiter gives up, the draft is stopped. */
function join(
  org: DbHandle,
  req: FinalizeQaPlanRequest,
  familyId: string,
  flight: Flight,
): Promise<FinalizeQaPlanOutcome> {
  const { signal } = req;
  flight.waiters += 1;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      flight.waiters -= 1;
      if (flight.waiters === 0) {
        // Out of the map first, so a new caller starts over instead of joining it.
        const map = flightsOf(org.db);
        if (map.get(familyId) === flight) {
          map.delete(familyId);
          flight.abort.abort(signal!.reason);
          if (flight.draftingId && holdsDraft(org.db, familyId, flight.draftingId)) {
            writeFamily(org.db, familyId, req, { status: 'failed', reason: 'Cancelled.' });
          }
          flight.stop?.();
        }
      }
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    flight.outcome
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', onAbort));
  });
}

/**
 * The QA plan for a Finalize run, "nothing to test" with a reason, or a
 * failure. Safe to call again for every fix round and infra retry: a plan is
 * returned unchanged, "nothing to test" is kept while the branch's own diff is
 * the same, and a failure is tried again.
 *
 * Needs no environment, so it can run while one boots. Rejects only with the
 * signal's reason; the drafting session is stopped once nobody waits for it.
 */
export async function prepareFinalizeQaPlan(
  deps: FinalizeQaPlanDeps,
  req: FinalizeQaPlanRequest,
): Promise<FinalizeQaPlanOutcome> {
  const org = req.org ?? currentDbHandle();
  const familyId = runChain(org.stmts, req.runId)[0]!;
  for (;;) {
    req.signal?.throwIfAborted();
    const stored = storedPlan(org, readFamily(org.db, familyId), true);
    if (stored) return stored;
    const running = flightsOf(org.db).get(familyId);
    const outcome = await join(
      org,
      req,
      familyId,
      running ?? startFlight(org, deps, req, familyId),
    );
    // Another caller's "nothing to test" may be about a different commit.
    if (running && outcome.kind === 'nothing_to_test') continue;
    return outcome;
  }
}

function closeInterruptedDraft(
  org: DbHandle,
  broadcast: BroadcastFn | undefined,
  row: Pick<FamilyRow, 'family_run_id' | 'drafting_session_id'>,
): void {
  org.db
    .prepare(
      `UPDATE finalize_qa_plans SET status = 'failed', updated_at = datetime('now'),
         reason = 'Agent Hub restarted while the cases were being drafted.'
        WHERE family_run_id = ? AND status = 'drafting'`,
    )
    .run(row.family_run_id);
  if (!row.drafting_session_id) return;
  // Without its task row, boot does not resume a turn nobody waits for.
  org.stmts.deleteActiveTask.run(row.drafting_session_id);
  archiveDraftingSession(org, broadcast, row.drafting_session_id);
}

/**
 * End the drafts an earlier process left open in the active organization. Runs
 * at boot, before interrupted turns are resumed, and whenever an organization
 * becomes active, which covers the ones that were not active at boot. Drafts
 * of this process are left alone.
 */
export function closeInterruptedFinalizeQaDrafts(broadcast?: BroadcastFn): void {
  const org = currentDbHandle();
  const live = flightsOf(org.db);
  const rows = org.db
    .prepare(`SELECT * FROM finalize_qa_plans WHERE status = 'drafting'`)
    .all() as FamilyRow[];
  for (const row of rows) {
    if (!live.has(row.family_run_id)) closeInterruptedDraft(org, broadcast, row);
  }
}
