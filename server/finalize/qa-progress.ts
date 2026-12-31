/**
 * The QA round of a Finalize run as clients show it, built only from stored
 * rows: a reload, a second client and the live event all see the same thing.
 *
 * `finalize_runs.qa_outcome` says which round it is. The stage writes it when a
 * round starts (`in_progress`) and when it ends, so rows created before
 * `recordedAt` belong to an earlier test of the same commit.
 */
import type { DbHandle } from '../db.js';
import { loadQaProjectPasswords } from '../qa-environments.js';
import { redactQaSecrets } from '../qa-secret-redaction.js';
import { qaRunCaseIds } from '../qa-status.js';
import type { BroadcastFn, FinalizeRunRow, QaRunRow } from '../types.js';
import type { AcceptanceCaseDecider } from '../../shared/utils/acceptanceCases.js';
import { parseFinalizeQaOutcome, type FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import {
  FINALIZE_QA_PROGRESS_EVENT,
  type FinalizeQaFollowUp,
  type FinalizeQaProgress,
  type FinalizeQaProgressCase,
  type FinalizeQaProgressEnvironment,
  type FinalizeQaProgressEvent,
  type FinalizeQaProgressPlan,
} from '../../shared/utils/finalizeQaProgress.js';
import { runChain } from './late-finding-follow-up.js';
import { qaScreenSizeOf } from '../../shared/utils/qaScreenSize.js';
import { createQaEnvironmentStore, type QaEnvironment } from './qa-environment-store.js';
import { evaluateQaPushGate } from './push-gate.js';
import { QA_DISPUTED_REASON } from './qa-dispute.js';
import { FINALIZE_SETTLED_STATUSES } from './terminal-statuses.js';

interface PlanRow {
  head_sha: string;
  status: 'drafting' | 'plan' | 'nothing_to_test' | 'failed';
  source: FinalizeQaProgressPlan['source'];
  plan_id: string | null;
  omitted_cases: number;
  reason: string | null;
}

function environmentOf(env: QaEnvironment, number: number): FinalizeQaProgressEnvironment {
  return {
    id: env.id,
    status: env.status,
    waitingReason: env.waitingReason,
    detail: env.detail,
    number,
    startedAt: env.launchedAt,
    readyAt: env.readyAt,
  };
}

/** Who approved the acceptance cases a plan starts with. Null when it has none. */
export function approvedByOf(
  org: DbHandle,
  planId: string | null | undefined,
): AcceptanceCaseDecider | null {
  return (planId && org.stmts.getQaPlan.get(planId)?.decided_by) || null;
}

const planRowBy = (
  org: DbHandle,
  key: 'plan_id' | 'family_run_id',
  id: string | null | undefined,
): PlanRow | undefined =>
  id
    ? (org.db.prepare(`SELECT * FROM finalize_qa_plans WHERE ${key} = ?`).get(id) as
        | PlanRow
        | undefined)
    : undefined;

function planOf(
  org: DbHandle,
  row: PlanRow | undefined,
  headSha: string,
): FinalizeQaProgressPlan | null {
  if (!row) return null;
  // Only a plan outlives its round; anything else was about another commit.
  if (row.status !== 'plan' && row.head_sha !== headSha) return null;
  return {
    state: row.status === 'plan' ? 'ready' : row.status,
    source: row.source,
    reason: row.reason,
    omittedCases: row.omitted_cases,
    approvedBy: approvedByOf(org, row.plan_id),
  };
}

export const environmentRuns = (org: DbHandle, environmentId: string): QaRunRow[] =>
  org.db
    .prepare('SELECT * FROM qa_runs WHERE finalize_environment_id = ? ORDER BY iteration')
    .all(environmentId) as QaRunRow[];

/** Null when the run has no QA stage. */
export function loadFinalizeQaProgress(
  org: DbHandle,
  run: Pick<
    FinalizeRunRow,
    'id' | 'status' | 'phase' | 'ended_at' | 'failure_reason' | 'qa_outcome'
  >,
): FinalizeQaProgress | null {
  const stored = parseFinalizeQaOutcome(run.qa_outcome);
  if (!stored) return null;
  const unfinished = stored.reasonCode === 'in_progress';
  const active = unfinished && !run.ended_at && !FINALIZE_SETTLED_STATUSES.includes(run.status);
  const outcome: FinalizeQaOutcome | null = unfinished ? null : stored;

  const store = createQaEnvironmentStore(org.db);
  let env: QaEnvironment | null;
  let number = 1;
  if (outcome) {
    env = outcome.environmentId ? store.get(outcome.environmentId) : null;
  } else {
    const own = store
      .listForRun(run.id)
      .filter((e) => e.headSha === stored.headSha && e.createdAt >= stored.recordedAt);
    env = own.at(-1) ?? null;
    number = Math.max(1, own.length);
  }

  // A pass kept from an earlier run was tested with that run's plan.
  const planRow =
    planRowBy(org, 'plan_id', outcome?.planId) ??
    planRowBy(org, 'family_run_id', runChain(org.stmts, run.id)[0]);
  const plan = outcome?.status === 'skipped' ? null : planOf(org, planRow, stored.headSha);

  // A kept pass names an earlier run's environment; its cases are the result.
  const qaRuns = env ? environmentRuns(org, env.id) : [];
  const attempts = qaRuns.map((r) => ({
    id: r.id,
    scope: new Set(qaRunCaseIds(r)),
    verdicts: new Map(org.stmts.listQaResultsByRun.all(r.id).map((x) => [x.case_id, x.verdict])),
  }));
  // Approved cases are there while others are still being added to them.
  const planId = outcome?.planId ?? (plan ? planRow?.plan_id : null);
  // The plan can grow in a later fix round. Once this one is tested, its first QA
  // run says which cases it had; later ones come last, so the numbers stay.
  const scope = attempts[0]?.scope;
  const planned = (planId ? org.stmts.listQaCasesByPlan.all(planId) : []).filter(
    (c) => !scope || scope.has(c.id),
  );
  const cases: FinalizeQaProgressCase[] = planned.map((c, i) => ({
    caseId: c.id,
    number: i + 1,
    title: c.title,
    steps: c.steps,
    expected: c.expected,
    screenSize: qaScreenSizeOf(c.screen_size),
    origin: c.origin,
    attempts: attempts
      .filter((a) => a.scope.has(c.id))
      .map((a) => ({ qaRunId: a.id, verdict: a.verdicts.get(c.id) ?? null })),
  }));

  return {
    runId: run.id,
    round: stored.round,
    headSha: stored.headSha,
    mode: stored.mode,
    active,
    waitingForChecks: active && run.phase !== 'qa',
    environment: env ? environmentOf(env, number) : null,
    plan,
    qaRunId: qaRuns[0]?.id ?? null,
    recheckQaRunId: qaRuns[1]?.id ?? null,
    watchable: active && qaRuns.some((r) => r.status === 'running' && !!r.session_id),
    cases,
    outcome,
    followUp: outcome ? settledFollowUp(run) : null,
    withheld: outcome ? withholds(outcome) : false,
  };
}

function withholds(outcome: FinalizeQaOutcome): boolean {
  const required = outcome.mode === 'required';
  return evaluateQaPushGate({ required, outcome, headSha: outcome.headSha }).kind === 'refuse';
}

/** What a settled run did with its last round. Null for one that is still deciding. */
function settledFollowUp(
  run: Pick<FinalizeRunRow, 'status' | 'failure_reason'>,
): FinalizeQaFollowUp | null {
  if (run.failure_reason === QA_DISPUTED_REASON) return { kind: 'disputed' };
  const told =
    run.status === 'ready_to_push' || run.status === 'pushed' || run.failure_reason === 'qa_failed';
  return told ? { kind: 'exhausted' } : null;
}

type Listener = (sessionId: string) => void;
const listeners = new Set<Listener>();

/** Called with the Finalize session's id after its QA progress changed. */
export function subscribeFinalizeQaProgress(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Returns a function that sends the run's QA progress when it differs from the last it sent. */
export function createFinalizeQaProgressPublisher(
  org: DbHandle,
  broadcast: BroadcastFn,
  runId: string,
): () => void {
  let last = '';
  return () => {
    try {
      const run = org.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
      const progress = run ? loadFinalizeQaProgress(org, run) : null;
      if (!run || !progress) return;
      // A run can go on in another session; whoever watches its browser has to follow.
      const watched = run.session_id ? watchableQaSession(org, run.session_id) : null;
      const text = JSON.stringify([progress, watched]);
      if (text === last) return;
      last = text;
      const event: FinalizeQaProgressEvent = {
        type: FINALIZE_QA_PROGRESS_EVENT,
        run_id: runId,
        session_id: run.session_id,
        progress,
      };
      broadcast({ ...event });
      if (run.session_id) for (const listener of [...listeners]) listener(run.session_id);
    } catch (err) {
      console.error(`[finalize-qa] sending the progress of run=${runId} failed:`, err);
    }
  };
}

/**
 * The hidden QA session testing this session's own Finalize run right now, the
 * second attempt's once that one started. Null when no QA run is going.
 */
export function watchableQaSession(org: DbHandle, sessionId: string): string | null {
  const row = org.db
    .prepare(
      `SELECT q.session_id AS id FROM qa_runs q
         JOIN finalize_qa_environments e ON e.id = q.finalize_environment_id
         JOIN finalize_runs f ON f.id = e.run_id
        WHERE f.session_id = ? AND f.ended_at IS NULL
          AND q.status = 'running' AND q.session_id IS NOT NULL
        ORDER BY f.started_at DESC, q.created_at DESC, q.iteration DESC LIMIT 1`,
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Whether the session is the QA agent testing a Finalize run, whose browser nobody else drives. */
export function isFinalizeQaRunSession(org: DbHandle, sessionId: string): boolean {
  return !!org.db
    .prepare(
      `SELECT 1 FROM qa_runs WHERE session_id = ? AND finalize_environment_id IS NOT NULL LIMIT 1`,
    )
    .get(sessionId);
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** The start log of an environment of a Finalize run the caller may read, or null. */
export function readFinalizeQaEnvironmentLog(
  org: DbHandle,
  mayRead: (run: FinalizeRunRow) => boolean,
  environmentId: string,
): { status: QaEnvironment['status']; detail: string | null; lines: string[] } | null {
  const store = createQaEnvironmentStore(org.db);
  const env = store.get(environmentId);
  if (!env) return null;
  const run = org.stmts.getFinalizeRun.get(env.runId) as FinalizeRunRow | undefined;
  if (!run || !mayRead(run)) return null;
  const log = redactQaSecrets(store.readLog(env.id), loadQaProjectPasswords(env.projectId));
  return {
    status: env.status,
    detail: env.detail,
    lines: log.replace(ANSI_RE, '').split('\n').slice(0, -1),
  };
}
