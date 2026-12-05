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
 * (with file and line when the report gives them) and one per ESLint or tsc
 * error parsed from its failed step's output (log-failures-store.ts), else
 * one job-level failure naming its first failed step.
 *
 * The latest on-demand review of the session (a review a person asked for
 * outside Finalize) is reported beside the run, and its findings follow the
 * run's with `onDemand: true`: they are not a Finalize round, cannot be
 * disputed, and their lines are as of the working-tree snapshot it read.
 * Starting a new on-demand review replaces them.
 *
 * Paths are repo-relative. A path under the run's worktree is made relative
 * here; any other absolute path is passed through as-is for the client to
 * drop, since it names a location on another machine.
 */
import type Database from 'better-sqlite3';
import { resolveSessionFinalizeAutomation } from './automation.js';
import { desktopHandoffInFlight } from '../desktop-runner/session-runner.js';
import { desktopFinalizeInFlight } from './desktop-finalize.js';
import {
  getDisputeRulingForRun,
  listSettledDisputes,
  readDisputedFindings,
  type DisputedFinding,
} from './dispute-ruling.js';
import { FINALIZE_SETTLED_STATUSES } from './terminal-statuses.js';
import { listFailedTests, type FailedTestRow } from './failed-tests-store.js';
import { listLogFailures, type LogFailureRow } from './log-failures-store.js';
import {
  listFindingReplies,
  type FindingReplyKind,
  type FindingReplyOutcome,
} from './finding-replies.js';
import { parseNativePrUrl } from '../native-pr/url.js';
import { githubPrObservation, startGithubPrCheck } from './github-pr-state.js';
import { readLatestOnDemandReview } from '../on-demand-review/read.js';
import type {
  FinalizeReviewFindingRow,
  FinalizeReviewRoundRow,
  FinalizeRunJobRow,
  FinalizeRunRow,
  FinalizeRunStepRow,
  PullRequestRow,
  ReviewerThreadRow,
  SessionRow,
  Stmts,
} from '../types.js';
import {
  describeFinalizePhaseDetail,
  finalizeReviewEngineOffer,
  type FinalizeReviewEngineOffer,
} from '../../shared/utils/finalizePhaseDetail.js';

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
  /** The latest review pass read only the diff: `no_access` / `reads_failed`. Null: it read the worktree. */
  reviewerDiffOnly: string | null;
  prUrl: string | null;
  /**
   * The level the run pushed under; null until it pushes. The session's own
   * level resets to manual after a push, so this is what says a merge follows.
   */
  pushedLevel: string | null;
  /** The machine the run's steps ran on (a desktop-run session's review); null: the Hub. */
  ranOn: string | null;
  /** True while an approved machine run is being handed to the Hub; false once it is not. */
  handingOff: boolean;
  /**
   * What the current phase waits on, or why it stopped waiting, as one line
   * (`Waiting for Ana Mac to reconnect`); null when there is nothing to add.
   */
  phaseDetail: string | null;
  /**
   * Set when the run failed because its machine review could not start the
   * reviewer's engine: Review with another engine offers `engineChoices`.
   */
  reviewEngine: FinalizeReviewEngineOffer | null;
  /** Merge state of the run's PR; null when the run has no PR. */
  prMerge: FinalizeShipStatePrMerge | null;
}

export type ShipPrMergeState = 'pending' | 'open' | 'merged' | 'closed' | 'unknown';

export interface FinalizeShipStatePrMerge {
  /**
   * `pending` while the first GitHub check of a followed github.com PR has not
   * answered; `unknown` when the Hub cannot tell (no GitHub repo or token, or
   * GitHub refuses to show the PR).
   */
  state: ShipPrMergeState;
  number: number | null;
  /** Unix millis of the merge or close; null while open or unknown. */
  at: number | null;
  /** Why an automated merge did not go through, while the PR is still not merged or closed. */
  refusal: string | null;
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
  /** Some of the job's lint or typecheck failures were not stored (caps, or a truncated log). */
  failuresCapped: boolean;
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
  /** From the session's latest on-demand review, not a Finalize run. */
  onDemand?: true;
}

export interface FinalizeShipStateFindingReply {
  id: string;
  kind: FindingReplyKind;
  body: string;
  author: string;
  createdAt: number;
  /**
   * What the review made of it; `pending` until a review pass weighs it.
   * Absent on an on-demand finding's replies, which no pass weighs.
   */
  outcome?: FindingReplyOutcome;
}

/** The session's latest on-demand review, as the ship state reports it. */
export interface FinalizeShipStateOnDemandReview {
  id: string;
  status: string;
  verdict: string | null;
  startedAt: number;
  endedAt: number | null;
  baseBranch: string | null;
  /** The origin copy of the base, the local branch, or neither; null on older reviews. */
  baseSource: 'remote' | 'local' | 'none' | null;
  /** The remote whose copy was the base, when `baseSource` is `remote`. */
  baseRemote: string | null;
  message: string | null;
  ranOn: string | null;
  findingCount: number;
  partial: boolean;
  changesInProgress: boolean;
  /** Set when its engine could not start: the engines that can (may be empty). */
  engineChoices: string[] | null;
  /** Why the reviewer read only the diff; null when it read the worktree. */
  diffOnly: 'no_access' | 'reads_failed' | null;
}

export interface FinalizeShipState {
  run: FinalizeShipStateRun | null;
  jobs: FinalizeShipStateJob[];
  failures: FinalizeShipStateFailure[];
  findings: FinalizeShipStateFinding[];
  /** Null when the session never had an on-demand review. */
  onDemandReview: FinalizeShipStateOnDemandReview | null;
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
  | 'getPullRequestByNumber'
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
      failuresCapped: false,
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
      failuresCapped: false,
    });
  }
  return jobs;
}

/**
 * A failed job instance with failed testcases (from its JUnit reports) or
 * lint and typecheck errors (from its failed step's output) stored reports
 * one failure per testcase or error; one without keeps its job-level failure.
 */
function withStoredFailures(
  run: FinalizeRunRow,
  failures: FinalizeShipStateFailure[],
  tests: FailedTestRow[],
  logRows: LogFailureRow[],
): FinalizeShipStateFailure[] {
  if (tests.length === 0 && logRows.length === 0) return failures;
  const byJob = new Map<string, FailedTestRow[]>();
  for (const t of tests) {
    const key = jobKey(t.job_id, t.matrix_key);
    byJob.set(key, [...(byJob.get(key) ?? []), t]);
  }
  const logByJob = new Map<string, LogFailureRow[]>();
  for (const r of logRows) {
    if (r.kind === 'omitted') continue;
    const key = jobKey(r.job_id, r.matrix_key);
    logByJob.set(key, [...(logByJob.get(key) ?? []), r]);
  }
  return failures.flatMap((f) => {
    const key = f.jobId ? jobKey(f.jobId, f.matrixKey ?? '') : null;
    const own = key ? (byJob.get(key) ?? []) : [];
    const logged = key ? (logByJob.get(key) ?? []) : [];
    if (own.length === 0 && logged.length === 0) return [f];
    const located = logged.map((r) => ({
      jobId: f.jobId,
      matrixKey: f.matrixKey,
      kind: r.kind as 'lint' | 'typecheck',
      message: r.message,
      stepIndex: r.step_index,
      testName: null,
      path: r.file,
      line: r.file ? r.line : null,
      column: r.file && r.line !== null ? r.col : null,
    }));
    const testFailures = own.map((t) => {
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
    return [...testFailures, ...located];
  });
}

/** Marks the jobs whose lint and typecheck failures were not all stored. */
function withCappedMarkers(
  jobs: FinalizeShipStateJob[],
  logRows: LogFailureRow[],
): FinalizeShipStateJob[] {
  const capped = new Set(
    logRows.filter((r) => r.kind === 'omitted').map((r) => jobKey(r.job_id, r.matrix_key)),
  );
  if (capped.size === 0) return jobs;
  return jobs.map((j) =>
    capped.has(jobKey(j.jobId, j.matrixKey)) && j.state === 'failed'
      ? { ...j, failuresCapped: true }
      : j,
  );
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
        outcome: r.outcome,
      })),
    };
  });
}

const REFUSAL_KINDS = new Set(['blocked', 'turn_error']);

/**
 * Why the automated merge of `prUrl` did not go through, from the latest
 * "awaiting merge" timeline note posted on the session since the run started.
 * A later note that is not a refusal (checks pending) clears it.
 */
function latestMergeRefusal(
  db: Database.Database,
  sessionId: string,
  prUrl: string,
  sinceMs: number,
): string | null {
  const since = new Date(sinceMs).toISOString().replace('T', ' ').slice(0, 19);
  const rows = db
    .prepare(
      `SELECT content, metadata FROM messages
        WHERE session_id = ? AND role = 'system' AND created_at >= ?
          AND metadata LIKE '%"pr_awaiting_merge"%'
        ORDER BY created_at DESC, rowid DESC LIMIT 20`,
    )
    .all(sessionId, since) as Array<{ content: string; metadata: string | null }>;
  for (const row of rows) {
    let meta: { kind?: unknown; reason?: unknown; prUrl?: unknown; detail?: unknown };
    try {
      meta = JSON.parse(row.metadata ?? '{}') as typeof meta;
    } catch {
      continue;
    }
    if (meta.kind !== 'pr_awaiting_merge' || meta.prUrl !== prUrl) continue;
    if (typeof meta.reason !== 'string' || !REFUSAL_KINDS.has(meta.reason)) return null;
    if (meta.reason === 'turn_error') return "the session's last turn ended in an error";
    if (typeof meta.detail === 'string' && meta.detail) return meta.detail;
    // Notes written before the detail was stored carry it only in the text.
    const quoted = /didn't go through \((.*)\), so the PR waits/s.exec(row.content);
    return quoted?.[1] || row.content;
  }
  return null;
}

function githubMergedAt(db: Database.Database, projectId: string, prUrl: string): number | null {
  try {
    const row = db
      .prepare('SELECT merged_at FROM github_pr_merges WHERE project_id = ? AND pr_url = ?')
      .get(projectId, prUrl) as { merged_at: number } | undefined;
    return row?.merged_at ?? null;
  } catch {
    return null;
  }
}

/**
 * The run's PR merge state: a Hub-hosted PR's own row; for a github.com PR,
 * a merge the Hub recorded, else the last GitHub answer, else `pending` while
 * the PR is followed (`githubFollowed`) and no check has answered, else
 * `unknown`.
 */
export function buildPrMerge(
  db: Database.Database,
  stmts: Pick<Stmts, 'getPullRequestByNumber'>,
  run: PrMergeRun,
  opts: { githubFollowed?: boolean; now?: number } = {},
): FinalizeShipStatePrMerge | null {
  const prUrl = run.pr_url;
  if (!prUrl) return null;
  let state: ShipPrMergeState = 'unknown';
  let at: number | null = null;
  const native = parseNativePrUrl(prUrl);
  const ghNumber = GITHUB_PR_NUMBER.exec(prUrl);
  const number = native?.number ?? (ghNumber ? Number.parseInt(ghNumber[1], 10) : null);
  if (native) {
    const pr = stmts.getPullRequestByNumber.get(native.projectId, native.number) as
      | PullRequestRow
      | undefined;
    if (pr) {
      state = pr.status;
      at =
        pr.status === 'merged'
          ? (pr.merged_at ?? null)
          : pr.status === 'closed'
            ? (pr.closed_at ?? null)
            : null;
    }
  } else if (run.project_id) {
    // Merged and closed are final. Open and pending are only true while the
    // PR is still followed (the same rule that keeps the checks running);
    // past that, nothing would tell the editor when it ends, so it is unknown.
    const mergedAt = githubMergedAt(db, run.project_id, prUrl);
    const seen = githubPrObservation(run.project_id, prUrl);
    const followed = !!opts.githubFollowed && githubPrFollowed(run, opts.now ?? Date.now());
    if (mergedAt != null) {
      state = 'merged';
      at = mergedAt;
    } else if (seen?.state === 'closed') {
      state = 'closed';
      at = seen.at;
    } else if (followed && seen?.state === 'open') {
      state = 'open';
    } else if (followed && !seen) {
      state = 'pending';
    }
  }
  const refusal =
    state !== 'merged' && state !== 'closed' && run.session_id
      ? latestMergeRefusal(db, run.session_id, prUrl, run.started_at)
      : null;
  return { state, number, at, refusal };
}

const GITHUB_PR_NUMBER = /\/pulls?\/(\d+)(?:[/?#]|$)/;

/** How long after an Auto Merge push a github.com PR is followed through GitHub. */
export const GITHUB_MERGE_WATCH_MS = 24 * 60 * 60_000;

type PrMergeRun = Pick<
  FinalizeRunRow,
  'pr_url' | 'project_id' | 'session_id' | 'started_at' | 'status' | 'ended_at'
> & { pushed_automation_level?: string | null };

/** A github.com PR pushed at Auto Merge, recently enough to follow through GitHub. */
function githubPrFollowed(run: PrMergeRun, now: number): boolean {
  return (
    !!run.pr_url &&
    !!run.project_id &&
    !parseNativePrUrl(run.pr_url) &&
    run.status === 'pushed' &&
    run.pushed_automation_level === 'merge' &&
    (run.ended_at == null || now - run.ended_at <= GITHUB_MERGE_WATCH_MS)
  );
}

export interface GithubFollow {
  resolveToken: (githubRepo: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  now?: number;
}

/**
 * For the latest run's followed github.com PR not yet merged, start
 * a background check of its state (throttled; see github-pr-state.ts). The
 * ship state reports `pending` until the first answer. Returns the running
 * check, for tests; callers do not wait on it.
 */
export function startShipStateGithubCheck(
  db: Database.Database,
  stmts: Pick<Stmts, 'getLatestFinalizeRunForSession'>,
  sessionId: string,
  follow: GithubFollow,
): Promise<void> {
  const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  const now = follow.now ?? Date.now();
  if (!run || !githubPrFollowed(run, now) || !run.project_id || !run.pr_url) {
    return Promise.resolve();
  }
  // A merge is final. A closed PR can be reopened and merged, so it keeps
  // being checked (throttled) while it is followed.
  if (githubMergedAt(db, run.project_id, run.pr_url) != null) return Promise.resolve();
  return startGithubPrCheck({ projectId: run.project_id, prUrl: run.pr_url, ...follow, now });
}

/** The latest on-demand review and its findings, for the ship state. */
function buildOnDemand(
  db: Database.Database,
  sessionId: string,
  worktreePath: string | null,
): { review: FinalizeShipStateOnDemandReview | null; findings: FinalizeShipStateFinding[] } {
  const latest = readLatestOnDemandReview(db, sessionId);
  if (!latest) return { review: null, findings: [] };
  const replies = latest.findings.length ? listFindingReplies(db, latest.id) : new Map();
  const findings: FinalizeShipStateFinding[] = latest.findings.map((f) => {
    const filePath = f.path ? repoRelativePath(f.path, worktreePath) : '';
    return {
      id: f.id,
      severity: f.severity,
      body: f.body,
      status: 'open',
      path: filePath || null,
      line: filePath ? f.lineStart : null,
      endLine: filePath ? (f.lineEnd ?? f.lineStart) : null,
      round: null,
      commit: latest.headSha,
      replies: (replies.get(f.id) ?? []).map((r: FinalizeShipStateFindingReply) => ({
        id: r.id,
        kind: r.kind,
        body: r.body,
        author: r.author,
        createdAt: r.createdAt,
      })),
      onDemand: true,
    };
  });
  return {
    review: {
      id: latest.id,
      status: latest.status,
      verdict: latest.verdict,
      startedAt: latest.startedAt,
      endedAt: latest.endedAt,
      baseBranch: latest.baseBranch,
      baseSource: latest.baseSource,
      baseRemote: latest.baseRemote,
      message: latest.message,
      ranOn: latest.ranOn,
      findingCount: latest.findings.length,
      partial: latest.partial,
      changesInProgress: latest.changesInProgress,
      engineChoices: latest.status === 'failed' ? latest.engineChoices : null,
      diffOnly: latest.diffOnly,
    },
    findings,
  };
}

export function buildFinalizeShipState(
  db: Database.Database,
  stmts: ShipStateStmts,
  sessionId: string,
  opts: { githubFollowed?: boolean } = {},
): FinalizeShipState {
  const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const onDemand = buildOnDemand(db, sessionId, session?.worktree_path ?? null);
  if (!run) {
    return {
      run: null,
      jobs: [],
      failures: [],
      findings: onDemand.findings,
      onDemandReview: onDemand.review,
    };
  }
  const steps = stmts.listFinalizeRunStepsForRun.all(run.id) as FinalizeRunStepRow[];
  const jobRows = stmts.listFinalizeRunJobsForRun.all(run.id) as FinalizeRunJobRow[];
  const logRows = listLogFailures(db, run.id);
  const jobs = withCappedMarkers(buildJobs(jobRows, steps), logRows);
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
      reviewerDiffOnly: run.reviewer_diff_only ?? null,
      prUrl: run.pr_url ?? null,
      pushedLevel: run.pushed_automation_level ?? null,
      ranOn: run.runner_machine_id ? (run.runner_machine_name ?? run.runner_machine_id) : null,
      handingOff:
        !!run.runner_machine_id &&
        run.status === 'ready_to_push' &&
        (desktopHandoffInFlight(sessionId) || desktopFinalizeInFlight(sessionId)),
      phaseDetail: describeFinalizePhaseDetail(run.phase_detail, run.status),
      reviewEngine: finalizeReviewEngineOffer(run.phase_detail, run.status),
      prMerge: buildPrMerge(db, stmts, run, opts),
    },
    jobs,
    failures: withStoredFailures(
      run,
      buildFailures(run, steps, jobs),
      listFailedTests(db, run.id),
      logRows,
    ),
    findings: [...buildFindings(db, stmts, run, sessionId), ...onDemand.findings],
    onDemandReview: onDemand.review,
  };
}
