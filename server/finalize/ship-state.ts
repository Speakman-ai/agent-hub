/**
 * One session-scoped snapshot of the session's latest Finalize run, for
 * clients that follow it by polling (the Code mode editor, through Electron
 * main): the run, each job instance, the failures, and the reviewer findings
 * of the latest review pass with their dispute status.
 *
 * Findings are the latest review pass's, plus the ones the pass before it
 * raised and the latest no longer did (reported `settled`), each with the
 * replies a person left on it.
 *
 * Everything comes from stored rows; no step log is read. A failed job
 * instance reports one failure per failed testcase from its JUnit reports
 * (with file and line when the report gives them), else one job-level
 * failure naming its first failed step. Lint and typecheck errors are not
 * stored, so those failures have no location.
 *
 * Paths are repo-relative. A path under the run's worktree is made relative
 * here; any other absolute path is passed through as-is for the client to
 * drop, since it names a location on another machine.
 */
import type Database from 'better-sqlite3';
import { resolveSessionFinalizeAutomation } from './automation.js';
import {
  getDisputeRulingForRun,
  listSettledDisputes,
  readDisputedFindings,
  type DisputedFinding,
} from './dispute-ruling.js';
import { FINALIZE_SETTLED_STATUSES } from './terminal-statuses.js';
import { listFailedTests, type FailedTestRow } from './failed-tests-store.js';
import { listFindingReplies, type FindingReplyKind } from './finding-replies.js';
import type {
  FinalizeReviewFindingRow,
  FinalizeReviewRoundRow,
  FinalizeRunJobRow,
  FinalizeRunRow,
  FinalizeRunStepRow,
  ReviewerThreadRow,
  SessionRow,
  Stmts,
} from '../types.js';

export type ShipFailureKind = 'test' | 'lint' | 'typecheck' | 'other';
export type ShipFindingStatus = 'open' | 'disputed' | 'settled';

export interface FinalizeShipStateRun {
  id: string;
  status: string;
  phase: string | null;
  mode: string;
  /** The session's Finalize automation level. */
  level: string;
  headSha: string;
  startedAt: number;
  endedAt: number | null;
  /** Whether the run is still working. A run parked at `ready_to_push` is not: it waits on a person. */
  active: boolean;
  failureReason: string | null;
  reviewerVerdict: string | null;
  prUrl: string | null;
  /**
   * The level the run pushed under; null until it pushes. The session's own
   * level resets to manual after a push, so this is what says a merge follows.
   */
  pushedLevel: string | null;
}

export interface FinalizeShipStateJob {
  jobId: string;
  matrixKey: string;
  state: string;
  exitCode: number | null;
  startedAt: number | null;
  endedAt: number | null;
  /** The step whose output explains the job: its first failed step, else its last step. */
  logStepIndex: number | null;
}

export interface FinalizeShipStateFailure {
  jobId: string | null;
  matrixKey: string | null;
  kind: ShipFailureKind;
  message: string;
  stepIndex: number | null;
  /** The failed testcase, from the job's JUnit reports; null for a job-level failure. */
  testName: string | null;
  path: string | null;
  line: number | null;
  column: number | null;
}

export interface FinalizeShipStateFinding {
  id: string;
  severity: number | null;
  body: string;
  status: ShipFindingStatus;
  path: string | null;
  line: number | null;
  endLine: number | null;
  round: number | null;
  /** The commit the finding's review pass read; `line` is as of it. Null when not recorded. */
  commit: string | null;
  /** Replies a person left on the finding, oldest first. */
  replies: FinalizeShipStateFindingReply[];
}

export interface FinalizeShipStateFindingReply {
  id: string;
  kind: FindingReplyKind;
  body: string;
  author: string;
  createdAt: number;
}

export interface FinalizeShipState {
  run: FinalizeShipStateRun | null;
  jobs: FinalizeShipStateJob[];
  failures: FinalizeShipStateFailure[];
  findings: FinalizeShipStateFinding[];
}

type ShipStateStmts = Pick<
  Stmts,
  | 'getSession'
  | 'getLatestFinalizeRunForSession'
  | 'listFinalizeRunStepsForRun'
  | 'listFinalizeRunJobsForRun'
  | 'listReviewerThreadsForRun'
  | 'getLatestFinalizeReviewRoundForRun'
  | 'listFinalizeReviewRoundsForRun'
  | 'listFinalizeReviewFindingsForRound'
>;

/** Guesses the failure kind from the job and step names; `other` when nothing matches. */
export function failureKind(...names: Array<string | null | undefined>): ShipFailureKind {
  const text = names.filter(Boolean).join(' ').toLowerCase();
  if (/typecheck|type-check|\btsc\b|\bmypy\b|\btypes\b/.test(text)) return 'typecheck';
  if (/\blint|eslint|prettier|format|ruff|clippy|stylelint/.test(text)) return 'lint';
  if (/test|vitest|jest|pytest|e2e|playwright|cypress|spec|junit/.test(text)) return 'test';
  return 'other';
}

/** A path under `root` made repo-relative with `/` separators; other paths unchanged. */
export function repoRelativePath(filePath: string, root: string | null): string {
  const p = filePath.replace(/\\/g, '/');
  if (!root) return p;
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
  if (r && p.startsWith(`${r}/`)) return p.slice(r.length + 1);
  return p;
}

function sameLocation(
  a: { file_path: string; line_start: number | null },
  b: { file_path: string; line_start: number | null },
): boolean {
  return a.file_path === b.file_path && (a.line_start ?? null) === (b.line_start ?? null);
}

function jobKey(jobId: string | null, matrixKey: string | null): string {
  return `${jobId ?? ''}\u0000${matrixKey ?? ''}`;
}

function buildJobs(
  jobRows: FinalizeRunJobRow[],
  steps: FinalizeRunStepRow[],
): FinalizeShipStateJob[] {
  const stepsByJob = new Map<string, FinalizeRunStepRow[]>();
  for (const step of steps) {
    if (!step.job_id) continue;
    const key = jobKey(step.job_id, step.matrix_key ?? '');
    stepsByJob.set(key, [...(stepsByJob.get(key) ?? []), step]);
  }
  const logStep = (key: string): number | null => {
    const own = stepsByJob.get(key) ?? [];
    const failed = own.find((s) => s.state === 'failed');
    return (failed ?? own[own.length - 1])?.step_index ?? null;
  };
  if (jobRows.length > 0) {
    return jobRows.map((row) => ({
      jobId: row.job_id,
      matrixKey: row.matrix_key ?? '',
      state: row.state,
      exitCode: row.exit_code,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      logStepIndex: logStep(jobKey(row.job_id, row.matrix_key ?? '')),
    }));
  }
  // Runs without job rows (a single-job pipeline): fold the steps into their jobs.
  const jobs: FinalizeShipStateJob[] = [];
  for (const [key, own] of stepsByJob) {
    const states = own.map((s) => s.state);
    const state = states.includes('failed')
      ? 'failed'
      : states.includes('running')
        ? 'running'
        : states.includes('queued')
          ? 'queued'
          : states.every((s) => s === 'not_selected')
            ? 'not_selected'
            : states.every((s) => s === 'skipped')
              ? 'skipped'
              : 'passed';
    const starts = own.map((s) => s.started_at).filter((v): v is number => v != null);
    const ends = own.map((s) => s.ended_at).filter((v): v is number => v != null);
    jobs.push({
      jobId: own[0].job_id!,
      matrixKey: own[0].matrix_key ?? '',
      state,
      exitCode: own.find((s) => s.state === 'failed')?.exit_code ?? null,
      startedAt: starts.length ? Math.min(...starts) : null,
      endedAt: state === 'running' || state === 'queued' || !ends.length ? null : Math.max(...ends),
      logStepIndex: logStep(key),
    });
  }
  return jobs;
}

/**
 * A failed job instance with failed testcases stored (from its JUnit reports)
 * reports one failure per testcase; one without keeps its job-level failure.
 */
function withFailedTests(
  run: FinalizeRunRow,
  failures: FinalizeShipStateFailure[],
  tests: FailedTestRow[],
): FinalizeShipStateFailure[] {
  if (tests.length === 0) return failures;
  const byJob = new Map<string, FailedTestRow[]>();
  for (const t of tests) {
    const key = jobKey(t.job_id, t.matrix_key);
    byJob.set(key, [...(byJob.get(key) ?? []), t]);
  }
  return failures.flatMap((f) => {
    const own = f.jobId ? byJob.get(jobKey(f.jobId, f.matrixKey ?? '')) : undefined;
    if (!own?.length) return [f];
    return own.map((t) => {
      const filePath = t.file ? repoRelativePath(t.file, run.worktree_path) : null;
      return {
        jobId: f.jobId,
        matrixKey: f.matrixKey,
        kind: 'test' as const,
        message: t.message,
        stepIndex: f.stepIndex,
        testName: t.name,
        path: filePath,
        line: filePath ? t.line : null,
        column: filePath && t.line !== null ? t.col : null,
      };
    });
  });
}

function buildFailures(
  run: FinalizeRunRow,
  steps: FinalizeRunStepRow[],
  jobs: FinalizeShipStateJob[],
): FinalizeShipStateFailure[] {
  const failures: FinalizeShipStateFailure[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    if (step.state !== 'failed') continue;
    const key = jobKey(step.job_id, step.matrix_key);
    if (seen.has(key)) continue;
    seen.add(key);
    const shard = step.matrix_key ? ` (${step.matrix_key})` : '';
    const exit = step.exit_code != null ? ` with exit code ${step.exit_code}` : '';
    failures.push({
      jobId: step.job_id,
      matrixKey: step.matrix_key,
      kind: failureKind(step.job_id, step.name),
      message: `${step.job_id ? `${step.job_id}${shard}: ` : ''}${step.name} failed${exit}`,
      stepIndex: step.step_index,
      testName: null,
      path: null,
      line: null,
      column: null,
    });
  }
  // A failed job whose steps were never recorded as failed (killed, timed out).
  for (const job of jobs) {
    if (job.state !== 'failed' || seen.has(jobKey(job.jobId, job.matrixKey))) continue;
    seen.add(jobKey(job.jobId, job.matrixKey));
    const shard = job.matrixKey ? ` (${job.matrixKey})` : '';
    failures.push({
      jobId: job.jobId,
      matrixKey: job.matrixKey,
      kind: failureKind(job.jobId),
      message: `${job.jobId}${shard} failed${job.exitCode != null ? ` with exit code ${job.exitCode}` : ''}`,
      stepIndex: job.logStepIndex,
      testName: null,
      path: null,
      line: null,
      column: null,
    });
  }
  // A run that failed outside any job (rebase, review, push).
  if (failures.length === 0 && run.failure_reason && run.status !== 'disputed') {
    const named = run.failed_step_name ? `${run.failed_step_name}: ` : '';
    failures.push({
      jobId: null,
      matrixKey: null,
      kind: failureKind(run.failed_step_name),
      message: `${named}${run.failure_reason}`,
      stepIndex: run.failed_step_index,
      testName: null,
      path: null,
      line: null,
      column: null,
    });
  }
  return failures;
}

interface FindingSource {
  id: string;
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
  severity: number | null;
  round: number | null;
  /** The next review pass no longer raised it. */
  fixed?: boolean;
}

/** The commit each review pass of the run read, by round number. */
function roundCommits(stmts: ShipStateStmts, runId: string): Map<number, string> {
  const rows = stmts.listFinalizeReviewRoundsForRun.all(runId) as FinalizeReviewRoundRow[];
  const out = new Map<number, string>();
  for (const r of rows) if (r.head_sha) out.set(r.round, r.head_sha);
  return out;
}

function buildFindings(
  db: Database.Database,
  stmts: ShipStateStmts,
  run: FinalizeRunRow,
  sessionId: string,
): FinalizeShipStateFinding[] {
  const round = stmts.getLatestFinalizeReviewRoundForRun.get(run.id) as
    | { round: number }
    | undefined;
  const fromRound = (n: number): FinalizeReviewFindingRow[] =>
    stmts.listFinalizeReviewFindingsForRound.all(run.id, n) as FinalizeReviewFindingRow[];
  const rows: FindingSource[] = round
    ? [
        // The pass before the latest: what it raised and the latest pass did
        // not raise again is reported settled, so the editor resolves it.
        ...(round.round > 1 ? fromRound(round.round - 1) : [])
          .filter((f) => f.still_raised === 0)
          .map((f) => ({ ...f, id: f.thread_id || f.id, fixed: true })),
        ...fromRound(round.round).map((f) => ({ ...f, id: f.thread_id || f.id })),
      ]
    : (stmts.listReviewerThreadsForRun.all(run.id) as ReviewerThreadRow[]).map((t) => ({
        ...t,
        severity: null,
        round: null,
      }));
  if (rows.length === 0) return [];

  const settled = listSettledDisputes(db, sessionId);
  const ruling = getDisputeRulingForRun(db, run.id);
  const disputed: DisputedFinding[] =
    run.status === 'disputed' && !ruling ? readDisputedFindings(db, sessionId, run.id) : [];
  const replies = listFindingReplies(db, run.id);
  const commits = round ? roundCommits(stmts, run.id) : new Map<number, string>();

  return rows.map((row) => {
    const status: ShipFindingStatus =
      row.fixed || settled.some((s) => sameLocation(s, row))
        ? 'settled'
        : disputed.some((d) => sameLocation(d, row))
          ? 'disputed'
          : 'open';
    const filePath = row.file_path ? repoRelativePath(row.file_path, run.worktree_path) : '';
    return {
      id: row.id,
      severity: row.severity,
      body: row.body,
      status,
      path: filePath || null,
      line: filePath ? row.line_start : null,
      endLine: filePath ? (row.line_end ?? row.line_start) : null,
      round: row.round,
      commit: row.round !== null ? (commits.get(row.round) ?? null) : null,
      replies: (replies.get(row.id) ?? []).map((r) => ({
        id: r.id,
        kind: r.kind,
        body: r.body,
        author: r.author,
        createdAt: r.createdAt,
      })),
    };
  });
}

export function buildFinalizeShipState(
  db: Database.Database,
  stmts: ShipStateStmts,
  sessionId: string,
): FinalizeShipState {
  const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  if (!run) return { run: null, jobs: [], failures: [], findings: [] };
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const steps = stmts.listFinalizeRunStepsForRun.all(run.id) as FinalizeRunStepRow[];
  const jobRows = stmts.listFinalizeRunJobsForRun.all(run.id) as FinalizeRunJobRow[];
  const jobs = buildJobs(jobRows, steps);
  return {
    run: {
      id: run.id,
      status: run.status,
      phase: run.phase ?? null,
      mode: run.mode ?? 'full',
      level: resolveSessionFinalizeAutomation(session),
      headSha: run.head_sha,
      startedAt: run.started_at,
      endedAt: run.ended_at ?? null,
      active: !FINALIZE_SETTLED_STATUSES.includes(run.status),
      failureReason: run.failure_reason ?? null,
      reviewerVerdict: run.reviewer_verdict ?? null,
      prUrl: run.pr_url ?? null,
      pushedLevel: run.pushed_automation_level ?? null,
    },
    jobs,
    failures: withFailedTests(run, buildFailures(run, steps, jobs), listFailedTests(db, run.id)),
    findings: buildFindings(db, stmts, run, sessionId),
  };
}
