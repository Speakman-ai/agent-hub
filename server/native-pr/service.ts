/**
 * NativePrService: the single in-process API for native
 * pull requests. Both the REST routes (pr-list/pr-actions branching) and
 * the Finalize push step call THIS, never the store/git layers directly.
 *
 * Response shapes deliberately mirror the GitHub REST normalizations in
 * routes/pr-list.ts (`normalizePrSummary`) so `PullRequestsPage.jsx`
 * renders native PRs unmodified: `merged` maps to `state: 'closed'` +
 * `merged_at` set (GitHub REST semantics), timestamps are ISO strings,
 * and `html_url` is the native client route from `url.ts`.
 */

import type { BroadcastFn, Project, PullRequestRow, Stmts } from '../types.js';
import { BANNED_TOKENS_PATH } from '../banned-tokens.js';
import { resolveMergeAuthor } from '../commit-identity.js';
import { bareRepoPath, hostedRepoExists, isAgentHubHosted } from './host.js';
import { buildNativePrUrl } from './url.js';
import { matchEpicForPrBranches, type EpicBranchRef, type LinkedEpic } from './epic-branch-link.js';
import {
  createOrGetOpenPullRequest,
  getPullRequest,
  listPullRequests,
  listPullRequestsForBranch,
  markClosed,
  clearMergeIntent,
  getMergeIntent,
  listMergeIntents,
  markMergedClearingIntent,
  markReverted,
  recordMergeIntent,
  retargetBase as retargetBaseRow,
  type PrListState,
} from './store.js';
import { execGit } from '../git-exec.js';
import { createShaMemo } from './sha-memo.js';
import {
  branchTips,
  commitsBehind,
  commitsMergeCleanly,
  git,
  prCommits,
  prDiff,
  prDiffStat,
  prFiles,
  revParse,
  type PrCommitEntry,
  type PrFileEntry,
} from './git-read.js';
import { hostedRepoDefaultBranch } from '../git-host/repo-store.js';
import { isSafeBranchName } from '../git-host/repo-read.js';
import { parseCiConfig } from '../finalize/ci-config.js';
import { expandJobInstances } from '../finalize/ci-config-jobs.js';
import { isKnownHubUserId, prActorLabel } from './author-user.js';
import { NativePrError } from './errors.js';
import { reportDefect } from '../signals/escaped-defect-events.js';
import {
  inspectMergeBaseDrift,
  MERGE_CHECKS_RUNNING,
  mergeCheckBlockReason,
  mergeCheckRunKey,
  mergeCheckStateFromRun,
  updateBranchBlockReason,
} from './merge-drift.js';
import { mapWithConcurrency } from '../git-host/recent-pushes.js';

const LIST_MERGEABILITY_CONCURRENCY = 4;
/** Upper bound on how far ahead an auto-merge can be scheduled. */
export const MAX_AUTO_MERGE_SCHEDULE_MS = 365 * 24 * 60 * 60 * 1000;

const CI_CONFIG_PATH = '.agent-hub/ci.yaml';

/** `certain` is false when git could not be asked, so the answer is not kept. */
const ciConfigMemo = createShaMemo<{ text: string | null; certain: boolean }>({
  maxEntries: 200,
  keep: (read) => read.certain,
});

async function ciConfigTextAtCommit(repoPath: string, sha: string): Promise<string | null> {
  const read = await ciConfigMemo.get([repoPath, sha], async () => {
    const opts = { timeout: 15_000, maxBuffer: 1024 * 1024 };
    try {
      const { stdout } = await execGit(['-C', repoPath, 'show', `${sha}:${CI_CONFIG_PATH}`], opts);
      return { text: stdout, certain: true };
    } catch {
      // `show` fails alike for a missing file and a failed read. `ls-tree`
      // succeeds and prints nothing only when the commit lacks the file.
      const absent = await execGit(
        ['-C', repoPath, 'ls-tree', sha, '--', CI_CONFIG_PATH],
        opts,
      ).then(
        ({ stdout }) => stdout === '',
        () => false,
      );
      return { text: null, certain: absent };
    }
  });
  return read.text;
}

/**
 * Why are there no checks on this PR? Read the ci.yaml at the head sha
 * and explain the empty state — "No checks reported" with no reason is
 * how "CI didn't run" support mysteries happen.
 */
async function ciEmptyStateNote(repoPath: string, sha: string): Promise<string | null> {
  const text = await ciConfigTextAtCommit(repoPath, sha);
  if (text === null) {
    return 'No CI is configured on this branch (.agent-hub/ci.yaml not found).';
  }
  const parsed = parseCiConfig(text);
  if (!parsed.ok) {
    return `.agent-hub/ci.yaml failed to parse: ${parsed.error.message}`;
  }
  return 'Checks have not started yet for the head commit.';
}
import { mergeLandedInBase, mergePullRequest, type LandCheck, type MergeMethod } from './merge.js';
import { updatePullRequestBranch } from './update-branch.js';
import { tryAutoMergeArmedNativePr } from './auto-merge-armed.js';
import { revertPullRequest } from './revert.js';
import { handleCardOnMerge } from './card-on-merge.js';

import { prEnvironmentPanelVisible, type PrEnvironmentDto } from '../preview/pr-environments.js';

export { NativePrError } from './errors.js';

export interface NativePrServiceDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  /**
   * Fired after this service moves a base branch with `update-ref` — merging
   * a PR or reverting a merged one. `update-ref` bypasses `post-receive`, so
   * this hook is the only thing that tells the hosting layer the branch moved
   * (GitHub mirror push, push CI, deploy triggers). Fired and forgotten; a
   * mirror failure never rolls back the git write that already landed.
   */
  afterBaseBranchMoved?: (args: {
    project: Project;
    baseBranch: string;
    sha: string;
    reason: 'merge' | 'revert';
  }) => Promise<void>;
  /**
   * Fired after "Update branch" moves a PR head with `update-ref`. Like
   * afterBaseBranchMoved, no post-receive hook fires, so this is what mirrors
   * the head and reruns PR-level CI. Fired and forgotten.
   */
  afterHeadBranchMoved?: (args: { project: Project; row: PullRequestRow }) => Promise<void>;
  /**
   * Fired when a PR is created or an open PR is reused with a fresh head sha.
   * Fire-and-forget. The reason lets consumers distinguish PR creation from a
   * later head update; credential-sensitive consumers must not treat both as
   * PR-author-owned work.
   */
  onPrHeadChanged?: (
    project: Project,
    row: PullRequestRow,
    meta: { reason: 'created' | 'head_updated' },
  ) => void;
  /**
   * Fired after a PR merges. Tears down the PR environment. Fire-and-forget;
   * a teardown failure never rolls back the merge that already landed in git.
   */
  afterPrMerged?: (args: { project: Project; row: PullRequestRow }) => void;
  /**
   * Fired after a review verdict lands on an open PR. Fire-and-forget; the
   * auto-resolve dispatcher reacts to `changes_requested`.
   */
  onPrReviewSubmitted?: (args: {
    project: Project;
    row: PullRequestRow;
    state: 'approved' | 'changes_requested' | 'commented';
    body: string;
    reviewer: string;
  }) => void;
  /**
   * Starts merge checks for a PR whose base drifted onto its files (see
   * merge-drift.ts). Called only from `merge()`, never from list/detail reads.
   * Omitted means merge checks never start and drifted PRs stay blocked.
   */
  startMergeCheck?: StartMergeCheck;
  /** Fired after an open PR is closed without merging. Tears down the PR environment. */
  afterPrClosed?: (args: { project: Project; row: PullRequestRow }) => void;
  /** Fired after a closed PR is reopened. Re-queues the PR environment. */
  afterPrReopened?: (args: { project: Project; row: PullRequestRow }) => void;
  /**
   * Whether the project's deploy.yaml at `headSha` declares a `preview:`
   * block. Surfaced as `preview_available` on the PR detail; omitted means
   * false.
   */
  hasPreviewEnvironmentConfig?: (project: Project, headSha: string) => Promise<boolean>;
  /**
   * The PR's existing environment, if any. With the config probe it decides
   * `preview_available` (see `prEnvironmentPanelVisible`): an environment
   * that still needs attention keeps the panel even if the head dropped its
   * `preview:` block.
   */
  getPrEnvironment?: (
    project: Project,
    number: number,
  ) => Pick<PrEnvironmentDto, 'status' | 'stopReason' | 'cleanupPending'> | null;
}

export interface NativePrService {
  createOrGetOpenPr(args: {
    project: Project;
    headBranch: string;
    baseBranch: string;
    headSha: string;
    title: string;
    body: string;
    author: string;
  }): { row: PullRequestRow; prUrl: string; created: boolean };
  listPulls(args: {
    project: Project;
    state: PrListState;
    limit: number;
    /** Rows to skip for offset pagination (page N → (N-1) * pageSize). Defaults to 0. */
    offset?: number;
  }): Promise<Array<Record<string, unknown>>>;
  /**
   * All PRs (any state) whose base or head branch equals `branch`, summarized.
   * Filtered in storage (no page limit) — used by the epic-pulls endpoint so a
   * feature branch's PRs are never paged out. Includes `linked_epic`.
   */
  listPullsForBranch(args: { project: Project; branch: string }): Array<Record<string, unknown>>;
  getDetail(args: { project: Project; number: number }): Promise<{
    source: 'agenthub';
    pr: Record<string, unknown>;
    reviews: Array<Record<string, unknown>>;
    /** Inline comments folded into issue-comment shape (timeline + autofix context). */
    comments: Array<Record<string, unknown>>;
    /** Check-run rows from the latest CI-bearing run for the head sha. */
    checks: Array<Record<string, unknown>>;
    /** Why the checks array is empty (v1 config, no config, not started); null when checks exist. */
    checks_note: string | null;
    /** Backing push/pr-ci run (re-run target); null for Finalize-run checks. */
    ci_run: { id: string; trigger_source: string; status: string } | null;
    /**
     * The latest CI-bearing run for the head sha, regardless of trigger
     * (Finalize, branch push CI, PR CI), carrying its job rows so the PR
     * page can render the same expandable Run → Job → Step view as the
     * Runners "Recent runs" list. Null when no run exists for the head.
     * Distinct from `ci_run`, which only points at re-runnable push/pr-ci
     * runs and drives the Re-run buttons.
     */
    checks_run: DisplayRun | null;
    headSha: string | null;
    commits: PrCommitEntry[];
    /** Raw inline diff comments for in-diff rendering. */
    inline_comments: Array<Record<string, unknown>>;
    /**
     * Show the PR environment panel: the head declares a `preview:` block, or
     * an environment still needs attention (running, failed, cleanup pending).
     */
    preview_available: boolean;
  }>;
  /** Guarded closed → open transition (merged PRs are immutable). */
  reopen(args: { project: Project; number: number }): { row: PullRequestRow };
  /** Set or clear the human review-request flag. */
  setReviewRequested(args: {
    project: Project;
    number: number;
    requested: boolean;
    actor: string;
  }): { row: PullRequestRow };
  /**
   * Arm or disarm auto-merge on an open PR. Armed PRs merge once the head's
   * checks pass and the PR is otherwise mergeable — the completion is driven
   * by the checks-passed hook (and an immediate attempt when already green).
   */
  setAutoMerge(args: { project: Project; number: number; enabled: boolean }): {
    row: PullRequestRow;
  };
  /**
   * Schedule auto-merge for a UTC instant (epoch ms), or clear the schedule
   * with `null`. At that time the PR is armed; it never merges earlier.
   */
  scheduleAutoMerge(args: { project: Project; number: number; at: number | null }): {
    row: PullRequestRow;
  };
  /** Record a human review; approve/changes-requested clears the request flag. */
  submitReview(args: {
    project: Project;
    number: number;
    state: 'approved' | 'changes_requested' | 'commented';
    body: string;
    reviewer: string;
    /**
     * Acting session id of the submitter. When it matches the PR's
     * agent_review_session_id (the dispatched Reviewer session that owns the
     * in-flight claim), a verdict clears that claim. Absent / non-owning
     * submitters (a human, or a stale reviewer session after TTL reclamation)
     * never clear it.
     */
    sessionId?: string | null;
  }): { review: Record<string, unknown> };
  /**
   * Dismiss a submitted verdict review (GitHub "Dismiss review"). The row is
   * kept for history but its verdict stops counting toward the review
   * decision, and it renders collapsed with the dismissal note. Only
   * approved / changes_requested reviews can be dismissed; a comment review
   * has no verdict to dismiss. Allowed on closed/merged PRs.
   */
  dismissReview(args: {
    project: Project;
    number: number;
    reviewId: string;
    reason: string;
    actor: string;
  }): { review: Record<string, unknown> };
  /** Inline (per-line) diff comment anchored to file + line + side. */
  addInlineComment(args: {
    project: Project;
    number: number;
    filePath: string;
    line: number;
    side: 'old' | 'new';
    body: string;
    author: string;
  }): { comment: Record<string, unknown> };
  /** Delete an inline comment (route enforces author/ownership policy). */
  deleteInlineComment(args: { project: Project; number: number; commentId: string }): void;
  /**
   * Resolve or unresolve the comment thread anchored at file + line + side.
   * Allowed on closed/merged PRs so reviewers can still tidy up a finished
   * review; 404s when no comment is anchored there.
   */
  setCommentThreadResolved(args: {
    project: Project;
    number: number;
    filePath: string;
    line: number;
    side: 'old' | 'new';
    resolved: boolean;
    actor: string;
  }): { thread: Record<string, unknown> };
  diff(args: { project: Project; number: number }): Promise<{ source: 'agenthub'; diff: string }>;
  files(args: {
    project: Project;
    number: number;
  }): Promise<{ source: 'agenthub'; files: PrFileEntry[] }>;
  /**
   * Merges the head the branch-protection gate judged, never a later tip, and
   * one merge per PR at a time in this process. `armOnMergeChecks: false`
   * keeps a merge blocked on running merge checks from arming PR-level
   * auto-merge; Finalize automation passes it so its own retry, which keeps
   * the session gates, finishes the merge instead. `landGuard` runs right
   * before the base ref moves; a reason refuses the merge with a 409. So does
   * one from `landCheck`, which may read the commits about to be merged.
   */
  merge(args: {
    project: Project;
    number: number;
    mergeMethod: MergeMethod;
    actor: string;
    armOnMergeChecks?: boolean;
    landGuard?: (land: { headSha: string }) => string | null;
    landCheck?: LandCheck;
  }): Promise<
    | { ok: true; mergedSha: string }
    | { ok: false; status: number; error: string; mergeable?: false }
  >;
  /**
   * Finishes or drops every merge intent a dead process left behind: a merge
   * whose commit reached the base is marked merged and its hooks fire once;
   * one that never landed is dropped and the PR stays mergeable. Run on boot.
   */
  reconcileMergeIntents(
    findProject: (projectId: string) => Project | null | undefined,
  ): Promise<{ recorded: number; dropped: number; kept: number }>;
  /**
   * GitHub's "Update branch": merge the base branch into the PR head in the
   * hosted repo. 409 on conflict / up to date / non-open PR.
   */
  updateBranch(args: {
    project: Project;
    number: number;
    actor: string;
  }): Promise<{ ok: true; headSha: string } | { ok: false; status: number; error: string }>;
  /**
   * Undo a merged PR by committing its inverse on the base branch. Adds a
   * commit rather than rewriting history — see revert.ts for why. Once only:
   * a PR that already carries a `revert_sha` is refused.
   */
  revert(args: {
    project: Project;
    number: number;
    actor: string;
    landCheck?: LandCheck;
  }): Promise<{ ok: true; revertSha: string } | { ok: false; status: number; error: string }>;
  close(args: { project: Project; number: number }): { row: PullRequestRow };
  /**
   * Retarget an open PR onto a different base branch (GitHub's "Edit → change
   * base"). Validates the new base is a safe branch name that exists on the
   * hosted repo and differs from the head branch; the diff/mergeability/commits
   * recompute from base_branch on the next getDetail read. Open PRs only. A
   * no-op retarget (same base) returns the row unchanged without bumping
   * updated_at or broadcasting.
   */
  retargetBase(args: {
    project: Project;
    number: number;
    baseBranch: string;
  }): Promise<{ row: PullRequestRow }>;
}

function toIso(epochMs: number | null): string | null {
  return epochMs === null ? null : new Date(epochMs).toISOString();
}

/** GitHub-summary-shape mapping (see module header). */
function summarize(
  projectId: string,
  row: PullRequestRow,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number: row.number,
    title: row.title,
    body: row.body,
    state: row.status === 'open' ? 'open' : 'closed',
    merged: row.status === 'merged',
    draft: false,
    html_url: buildNativePrUrl(projectId, row.number),
    user: prActorLabel(row.author),
    user_id: row.author,
    user_avatar: null,
    head: row.head_branch,
    base: row.base_branch,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    merged_at: toIso(row.merged_at),
    closed_at: toIso(row.closed_at ?? row.merged_at),
    labels: [],
    comments: 0,
    review_comments: 0,
    mergeable: null,
    mergeable_state: null,
    merge_state_status: null,
    review_decision: null,
    check_rollup: null,
    review_requested: row.review_requested_at !== null && row.review_requested_at !== undefined,
    review_requested_by: prActorLabel(row.review_requested_by),
    agent_review_requested:
      row.agent_review_requested_at !== null && row.agent_review_requested_at !== undefined,
    // Set when the Reviewer session is dispatched and cleared when its turn
    // ends, so clients can show how long the review has been running.
    agent_review_started_at: toIso(row.agent_review_requested_at ?? null),
    reverted: row.revert_sha !== null && row.revert_sha !== undefined,
    revert_sha: row.revert_sha ?? null,
    reverted_at: toIso(row.reverted_at ?? null),
    reverted_by: prActorLabel(row.reverted_by),
    // Native PR auto-merge arming (boolean; the GitHub path surfaces an
    // `auto_merge` object instead — the client toggle handles both shapes).
    auto_merge: row.auto_merge === 1,
    // Scheduled auto-merge time (UTC ISO) or null; clients render it local.
    // Once the time passes the PR is armed (auto_merge = 1) and the schedule
    // is only kept server-side for retries, so it is no longer "upcoming".
    auto_merge_at: row.auto_merge === 1 ? null : toIso(row.auto_merge_at ?? null),
    ...extra,
  };
}

/**
 * Check-run rows (GitHub shape) for a commit, merged across ALL its runs
 * — newest result wins per (job, matrix). Per-job re-runs create runs
 * holding a single job, so reading only the latest run would make the
 * other checks vanish; merging keeps every check visible with its most
 * recent verdict (GitHub's per-check-name semantics). Finalize runs,
 * branch push-CI, and PR-level CI all surface identically.
 */
function checksForSha(
  stmts: Stmts,
  projectId: string,
  sha: string,
): Array<Record<string, unknown>> {
  const runs = stmts.listFinalizeRunsForSha.all(projectId, sha, sha) as Array<{
    id: string;
    trigger_source: string;
    status: string;
    failure_reason: string | null;
  }>;
  if (runs.length === 0) return [];

  const byJob = new Map<string, Record<string, unknown>>();
  for (const run of runs) {
    // newest → oldest: first occurrence of a job key wins
    const jobs = stmts.listFinalizeRunJobsForRun.all(run.id) as Array<{
      job_id: string;
      matrix_key: string;
      state: string;
      started_at: number | null;
      ended_at: number | null;
    }>;
    const prefix =
      run.trigger_source === 'pr_push' || run.trigger_source === 'git_push' ? 'ci' : 'finalize';
    for (const j of jobs) {
      const key = `${j.job_id} ${j.matrix_key}`;
      if (byJob.has(key)) continue;
      const status =
        j.state === 'queued' ? 'queued' : j.state === 'running' ? 'in_progress' : 'completed';
      const conclusion =
        j.state === 'passed'
          ? 'success'
          : j.state === 'failed'
            ? 'failure'
            : j.state === 'skipped'
              ? 'skipped'
              : null;
      byJob.set(key, {
        id: `${run.id}:${j.job_id}:${j.matrix_key}`,
        name: `${prefix}/${j.job_id}${j.matrix_key ? ` (${j.matrix_key})` : ''}`,
        status,
        conclusion,
        html_url: null,
        started_at: toIso(j.started_at),
        completed_at: toIso(j.ended_at),
        // Re-run plumbing (client buttons) — only CI-engine runs re-run here.
        run_id: run.id,
        job_id: j.job_id,
        matrix_key: j.matrix_key,
      });
    }
  }

  const merged = [...byJob.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));

  // A LATEST run that died before producing any job rows (invalid
  // ci.yaml, clone/infra failure) must still SHOW on the PR — silence
  // here is how "CI didn't run" mysteries happen. Older runs' jobs stay
  // listed below it for context.
  const latest = runs[0];
  const latestHasJobs = merged.some((c) => c.run_id === latest.id);
  if (!latestHasJobs && latest.status === 'failed') {
    merged.unshift({
      id: `${latest.id}:setup`,
      name: `ci/setup (${latest.failure_reason ?? 'failed'})`,
      status: 'completed',
      conclusion: 'failure',
      html_url: null,
      started_at: null,
      completed_at: null,
    });
  }
  return merged;
}

/** The CI run backing the checks rows, when re-runnable (push / pr ci). */
function ciRunForSha(
  stmts: Stmts,
  projectId: string,
  sha: string,
): { id: string; trigger_source: string; status: string } | null {
  const run = stmts.getLatestFinalizeRunForSha.get(projectId, sha, sha) as
    | { id: string; trigger_source: string; status: string }
    | undefined;
  if (!run) return null;
  if (run.trigger_source !== 'git_push' && run.trigger_source !== 'pr_push') return null;
  return { id: run.id, trigger_source: run.trigger_source, status: run.status };
}

interface DisplayRunJob {
  job_id: string;
  matrix_key: string;
  state: string;
  exit_code: number | null;
  started_at: number | null;
  ended_at: number | null;
}

interface DisplayRun {
  id: string;
  branch: string | null;
  head_sha: string | null;
  status: string;
  trigger_source: string;
  failure_reason: string | null;
  started_at: number | null;
  ended_at: number | null;
  session_id: string | null;
  session_title: string | null;
  jobs: DisplayRunJob[];
}

/**
 * The latest CI-bearing run for a commit (any trigger) shaped for the PR
 * page's expandable RunRow — same fields the `/ci-runs` list endpoint
 * serializes (incl. `jobs` so the Run → Job → Step grouping renders).
 * Unlike `ciRunForSha` it is NOT trigger-filtered: a Finalize-validated
 * PR surfaces its run here so the per-job/per-step detail shows up instead
 * of the flat check list.
 */
function displayRunForSha(stmts: Stmts, projectId: string, sha: string): DisplayRun | null {
  const run = stmts.getLatestFinalizeRunForSha.get(projectId, sha, sha) as
    | {
        id: string;
        branch: string | null;
        head_sha: string | null;
        status: string;
        trigger_source: string;
        failure_reason: string | null;
        started_at: number | null;
        ended_at: number | null;
        session_id: string | null;
      }
    | undefined;
  if (!run) return null;
  const jobs = stmts.listFinalizeRunJobsForRun.all(run.id) as DisplayRunJob[];
  let sessionTitle: string | null = null;
  if (run.session_id) {
    const session = stmts.getSession.get(run.session_id) as { name?: string | null } | undefined;
    sessionTitle = session?.name ?? null;
  }
  return {
    id: run.id,
    branch: run.branch,
    head_sha: run.head_sha,
    status: run.status,
    trigger_source: run.trigger_source,
    failure_reason: run.failure_reason,
    started_at: run.started_at,
    ended_at: run.ended_at,
    session_id: run.session_id,
    session_title: sessionTitle,
    jobs,
  };
}

function requiredChecksBlockReasonFromRows(
  checks: Array<Record<string, unknown>>,
  requiredJobs: Array<{ jobId: string; matrixKey: string }> | null = null,
): string | null {
  if (checks.length === 0) {
    return 'Branch protection: checks have not run for the head commit yet.';
  }
  if (requiredJobs && requiredJobs.length > 0) {
    const checkedJobs = new Set(
      checks
        .map((c) => {
          if (typeof c.job_id !== 'string') return null;
          const matrixKey = typeof c.matrix_key === 'string' ? c.matrix_key : '';
          return `${c.job_id}\0${matrixKey}`;
        })
        .filter((jobKey): jobKey is string => jobKey !== null),
    );
    const missing = requiredJobs.filter(
      (job) => !checkedJobs.has(`${job.jobId}\0${job.matrixKey}`),
    );
    if (missing.length > 0) {
      return 'Branch protection: checks have not run for every required job on the head commit yet.';
    }
  }
  if (
    checks.some((c) => {
      const status = String(c.status ?? '').toLowerCase();
      return status === 'queued' || status === 'in_progress';
    })
  ) {
    return 'Branch protection: checks are still running for the head commit.';
  }
  const allPassing = checks.every((c) => {
    const conclusion = String(c.conclusion ?? '').toLowerCase();
    return conclusion === 'success' || conclusion === 'skipped' || conclusion === 'neutral';
  });
  return allPassing
    ? null
    : 'Branch protection: checks failed for the head commit — fix and re-run before merging.';
}

function requiredJobsFromCiConfigText(
  text: string,
): Array<{ jobId: string; matrixKey: string }> | null {
  const parsed = parseCiConfig(text);
  if (!parsed.ok) return null;
  return expandJobInstances(parsed.config, {}).map((instance) => ({
    jobId: instance.jobId,
    matrixKey: instance.matrixKey,
  }));
}

/** Refs read once for a whole page, instead of per row and per check. Never used to merge. */
interface PrRefs {
  tips: ReadonlyMap<string, string>;
  defaultBranch: string | null;
}

async function readRefs(
  repoPath: string,
  projectId: string,
  rows: PullRequestRow[],
): Promise<PrRefs> {
  if (rows.length === 0) return { tips: new Map(), defaultBranch: null };
  const [tips, defaultBranch] = await Promise.all([
    branchTips(
      repoPath,
      rows.flatMap((row) => [row.base_branch, row.head_branch]),
    ).catch(() => new Map<string, string>()),
    hostedRepoDefaultBranch(projectId),
  ]);
  return { tips, defaultBranch };
}

/**
 * Branch-protection merge gate for PRs targeting the protected (default)
 * branch. Returns a human-readable block reason, or null when the merge
 * may proceed. Finalize validation (review + checks on the exact head
 * sha) satisfies BOTH requirements — that's the session-validation
 * passthrough.
 */
async function mergeBlockedReason(
  stmts: Stmts,
  project: Project,
  row: PullRequestRow,
  repoPath: string,
  opts: { startMergeCheck?: StartMergeCheck; refs?: PrRefs } = {},
): Promise<string | null> {
  return (await mergeGate(stmts, project, row, repoPath, opts)).blocked;
}

/**
 * {@link mergeBlockedReason} plus the head sha it judged (null when branch
 * protection does not apply). A merge must land exactly that sha: the branch
 * can move while the gate awaits git.
 */
async function mergeGate(
  stmts: Stmts,
  project: Project,
  row: PullRequestRow,
  repoPath: string,
  opts: { startMergeCheck?: StartMergeCheck; refs?: PrRefs } = {},
): Promise<{ blocked: string | null; headSha: string | null }> {
  const prot = project.branchProtection;
  if (!prot || (!prot.requiredChecks && !prot.requiredReview)) {
    return { blocked: null, headSha: null };
  }
  const { refs } = opts;
  const defaultBranch =
    (refs ? refs.defaultBranch : await hostedRepoDefaultBranch(project.id)) ?? 'main';
  if (row.base_branch !== defaultBranch) return { blocked: null, headSha: null };

  const headSha =
    (refs
      ? refs.tips.get(row.head_branch)
      : await revParse(repoPath, `refs/heads/${row.head_branch}`)) ?? row.head_sha;
  const judged = (blocked: string | null) => ({ blocked, headSha });
  const validated = Boolean(stmts.getValidatedFinalizeRunForSha.get(project.id, headSha));

  if (prot.requiredReview && !validated) {
    const decision = reviewDecisionFor(stmts, project.id, row);
    if (decision === 'CHANGES_REQUESTED') {
      return judged(
        'Branch protection: a reviewer requested changes — resolve the review before merging.',
      );
    }
    if (decision !== 'APPROVED') {
      return judged(
        'Branch protection: an approving review (or Finalize validation) is required to merge.',
      );
    }
  }

  // No ci.yaml at the head commit → the checks requirement is vacuous (there
  // is nothing configured to run).
  const ciConfigText =
    prot.requiredChecks && !validated ? await ciConfigTextAtCommit(repoPath, headSha) : null;
  const hasChecks = Boolean(prot.requiredChecks) && (validated || ciConfigText !== null);

  if (prot.requiredChecks && !validated) {
    if (ciConfigText !== null) {
      const checks = checksForSha(stmts, project.id, headSha);
      const blocked = requiredChecksBlockReasonFromRows(
        checks,
        requiredJobsFromCiConfigText(ciConfigText),
      );
      if (blocked) return judged(blocked);
    }
  }

  // Validation above is pinned to the head sha, not to the base it ran
  // against; re-check that the base has not since moved onto this PR's files.
  if (hasChecks) {
    const drift = await inspectMergeBaseDrift({
      repoPath,
      baseBranch: row.base_branch,
      headSha,
      baseDrift: project.baseDrift,
      baseTip: refs?.tips.get(row.base_branch),
      onWarn: (message) => console.warn(`[native-pr] ${project.id}#${row.number}: ${message}`),
    });
    if (drift.kind === 'stale') {
      const jobs = drift.policy.mergeCheckJobs;
      if (jobs.length === 0) return judged(updateBranchBlockReason(row.base_branch, drift.overlap));

      const keyPrefix = mergeCheckRunKey(project.id, headSha, drift.baseTip, jobs);
      const run = stmts.getLatestFinalizeRunByIdempotencyPrefix.get(
        project.id,
        keyPrefix,
        keyPrefix,
      ) as { status: string; failure_reason: string | null } | undefined;
      let state = mergeCheckStateFromRun(run);
      if (state === 'passed') return judged(null);
      if (state === 'none' && opts.startMergeCheck) {
        const started = await opts.startMergeCheck({
          project,
          row,
          headSha,
          baseTip: drift.baseTip,
          jobs,
          idempotencyKeyPrefix: keyPrefix,
        });
        if (started) state = 'running';
      }
      return judged(
        mergeCheckBlockReason(state, row.base_branch, drift.overlap, run?.failure_reason),
      );
    }
  }

  return judged(null);
}

const prMergeTails = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier merge of the same PR row in this process has settled. */
function withPrMergeLock<T>(prRowId: string, fn: () => Promise<T>): Promise<T> {
  const prev = prMergeTails.get(prRowId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  prMergeTails.set(prRowId, tail);
  void tail.then(() => {
    if (prMergeTails.get(prRowId) === tail) prMergeTails.delete(prRowId);
  });
  return next;
}

/** Starts a merge-check run; resolves false when nothing could be started. */
export type StartMergeCheck = (args: {
  project: Project;
  row: PullRequestRow;
  headSha: string;
  baseTip: string;
  jobs: string[];
  idempotencyKeyPrefix: string;
}) => Promise<boolean>;

/** Kanban card linked to this PR (cards store pr_url on link/ship). */
function linkedCardFor(
  stmts: Stmts,
  projectId: string,
  number: number,
): { id: string; title: string; column_id: string | null } | null {
  const card = stmts.getKanbanCardByPrUrl.get(buildNativePrUrl(projectId, number)) as
    | { id: string; title: string; column_id: string | null }
    | undefined;
  return card ? { id: card.id, title: card.title, column_id: card.column_id ?? null } : null;
}

/**
 * Feature-branch epics for a project, loaded ONCE per list/detail operation.
 * `linkedEpicForRow` matches individual PR rows against this set — callers must
 * not reload it per row (the list endpoint maps up to 200 PRs).
 */
function epicsForProject(stmts: Stmts, projectId: string): EpicBranchRef[] {
  const board = stmts.getKanbanBoard.get(projectId) as { id: string } | undefined;
  if (!board) return [];
  return stmts.getKanbanEpics.all(board.id) as EpicBranchRef[];
}

/**
 * Epic whose feature branch (`pr_base_branch`) matches this PR's base or head
 * branch, if any. Pure over a pre-loaded epic set — see `epicsForProject`.
 */
function linkedEpicForRow(epics: EpicBranchRef[], row: PullRequestRow): LinkedEpic | null {
  return matchEpicForPrBranches(epics, { head: row.head_branch, base: row.base_branch });
}

/** Anchor key shared by the comment rows and the thread-resolution rows. */
function threadKey(filePath: string, line: number | string, side: string): string {
  return `${side} ${line} ${filePath}`;
}

interface CommentThreadRow {
  file_path: string;
  line: number;
  side: string;
  resolved_by: string;
  resolved_at: number;
}

function resolvedThreads(
  stmts: Stmts,
  projectId: string,
  number: number,
): Map<string, CommentThreadRow> {
  const rows = stmts.listPullRequestCommentThreadsForPr.all(
    projectId,
    number,
  ) as CommentThreadRow[];
  return new Map(rows.map((r) => [threadKey(r.file_path, r.line, r.side), r]));
}

/**
 * Inline diff comments, raw (for in-diff rendering) and folded. Each comment
 * carries its thread's resolution so the diff view can collapse a resolved
 * anchor without a second round trip — resolution itself is stored per
 * thread, not per comment.
 */
function inlineComments(
  stmts: Stmts,
  projectId: string,
  number: number,
): Array<Record<string, unknown>> {
  const rows = stmts.listPullRequestCommentsForPr.all(projectId, number) as Array<{
    id: string;
    author: string;
    file_path: string;
    line: number;
    side: string;
    body: string;
    created_at: number;
  }>;
  const threads = resolvedThreads(stmts, projectId, number);
  return rows.map((r) => {
    const thread = threads.get(threadKey(r.file_path, r.line, r.side));
    return {
      id: r.id,
      user: prActorLabel(r.author),
      user_id: r.author,
      file_path: r.file_path,
      line: r.line,
      side: r.side,
      body: r.body,
      created_at: toIso(r.created_at),
      resolved: Boolean(thread),
      resolved_by: prActorLabel(thread?.resolved_by),
      resolved_at: thread ? toIso(thread.resolved_at) : null,
    };
  });
}

/** Human reviews in the GitHub review-object shape the client renders. */
function normalizedReviews(
  stmts: Stmts,
  projectId: string,
  number: number,
): Array<Record<string, unknown>> {
  const rows = stmts.listPullRequestReviewsForPr.all(projectId, number) as Array<{
    id: string;
    reviewer: string;
    state: string;
    body: string;
    created_at: number;
    dismissed_at: number | null;
    dismissed_by: string | null;
    dismissal_reason: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    user: prActorLabel(r.reviewer),
    user_id: r.reviewer,
    state: r.state.toUpperCase(), // APPROVED / CHANGES_REQUESTED / COMMENTED
    body: r.body,
    submitted_at: toIso(r.created_at),
    html_url: null,
    // GitHub "Dismiss review": a dismissed verdict stays in history but no
    // longer counts, and renders collapsed with the dismissal note.
    dismissed: Boolean(r.dismissed_at),
    dismissed_by: prActorLabel(r.dismissed_by),
    dismissed_at: r.dismissed_at ? toIso(r.dismissed_at) : null,
    dismissal_reason: r.dismissal_reason ?? null,
  }));
}

import { reviewDecisionFor } from './review-decision.js';

function requireHostedRepo(project: Project): string {
  if (!isAgentHubHosted(project)) {
    throw new NativePrError('Project is not Agent Hub-hosted', 400);
  }
  if (!hostedRepoExists(project.id)) {
    throw new NativePrError('Hosted repo not found for project', 404);
  }
  return bareRepoPath(project.id);
}

function requirePr(stmts: Stmts, project: Project, number: number): PullRequestRow {
  const row = getPullRequest(stmts, project.id, number);
  if (!row) throw new NativePrError(`PR #${number} not found`, 404);
  return row;
}

export function createNativePrService(deps: NativePrServiceDeps): NativePrService {
  const { stmts, broadcast } = deps;

  const fireBaseBranchMoved = (
    project: Project,
    number: number,
    baseBranch: string,
    sha: string,
    reason: 'merge' | 'revert',
  ): void => {
    if (!deps.afterBaseBranchMoved) return;
    void deps.afterBaseBranchMoved({ project, baseBranch, sha, reason }).catch((err: unknown) => {
      console.warn(
        `[native-pr] afterBaseBranchMoved (${reason}) hook failed for ${project.id}#${number}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  };

  type MergeArgs = Parameters<NativePrService['merge']>[0];
  type MergeOutcome = Awaited<ReturnType<NativePrService['merge']>>;

  /**
   * The merge is in git: record it (row update and intent delete in one
   * transaction), then fire the merged and base-moved hooks. Called once per
   * landed merge, by the merge itself or by reconcileIntent after a restart.
   */
  const recordLanded = (
    project: Project,
    row: PullRequestRow,
    args: { mergedSha: string; headSha: string; actor: string; mergeMethod: MergeMethod },
  ): void => {
    const updated = markMergedClearingIntent(stmts, row, {
      mergedSha: args.mergedSha,
      headSha: args.headSha,
      mergedBy: args.actor,
      mergeMethod: args.mergeMethod,
    });
    if (!updated) {
      // DB row raced to a terminal state after the git merge landed —
      // the git side is done, so report success but log loudly.
      console.warn(
        `[native-pr] merge landed in git but row ${row.id} was no longer open (project ${project.id} #${row.number})`,
      );
    }

    broadcast({
      type: 'native_pr_update',
      projectId: project.id,
      prNumber: row.number,
      action: 'merged',
    });
    handleCardOnMerge({ stmts, broadcast }, project.id, updated ?? row, args.actor);
    reportDefect({ kind: 'merge', projectId: project.id, mergedSha: args.mergedSha });

    fireBaseBranchMoved(project, row.number, row.base_branch, args.mergedSha, 'merge');

    if (deps.afterPrMerged) {
      try {
        deps.afterPrMerged({ project, row: updated ?? row });
      } catch (err: unknown) {
        console.warn(
          `[native-pr] afterPrMerged hook failed for ${project.id}#${row.number}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  };

  /** Leave a comment on the PR saying its commit message differs from its text. */
  const noteMessageRedacted = (
    project: Project,
    prNumber: number,
    mergedSha: string,
    labels: string[],
  ): void => {
    try {
      stmts.insertPullRequestReview.run(
        randomReviewId(),
        project.id,
        prNumber,
        'agenthub',
        'commented',
        `Redacted from the commit message of ${mergedSha.slice(0, 12)}: ${labels.join(', ')}. ` +
          `The title or description of this pull request contains text banned by \`${BANNED_TOKENS_PATH}\`.`,
        Date.now(),
      );
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber,
        action: 'reviewed',
        reviewState: 'commented',
      });
    } catch (err: unknown) {
      // The merge is already in git; a missing note must not fail it.
      console.warn('[native-pr] could not record the redaction on the PR:', err);
    }
  };

  /**
   * Finishes or drops one leftover merge intent. Caller holds the PR's merge
   * lock. Only records a merge already in the base; it never lands anything,
   * so no gate or land guard applies.
   */
  const reconcileIntent = async (
    project: Project,
    prId: string,
    repoPath: string,
  ): Promise<'recorded' | 'dropped' | 'kept'> => {
    // Re-read under the lock: a live merge may have finished it meanwhile.
    const intent = getMergeIntent(stmts, prId);
    if (!intent) return 'dropped';
    const row = stmts.getPullRequestByNumber.get(project.id, intent.pr_number) as
      | PullRequestRow
      | undefined;
    if (!row || row.id !== intent.pr_id || row.status !== 'open') {
      clearMergeIntent(stmts, intent.pr_id);
      return 'dropped';
    }
    const landed = await mergeLandedInBase(repoPath, intent.base_branch, intent.merged_sha);
    if (landed === null) return 'kept';
    if (!landed) {
      clearMergeIntent(stmts, intent.pr_id);
      return 'dropped';
    }
    console.warn(
      `[native-pr] finishing merge of ${project.id}#${row.number} interrupted after it landed (${intent.merged_sha.slice(0, 12)})`,
    );
    if (intent.delete_head_branch === 1) {
      try {
        await git(repoPath, [
          'update-ref',
          '-d',
          `refs/heads/${intent.head_branch}`,
          intent.head_sha,
        ]);
      } catch {
        /* branch advanced or already gone */
      }
    }
    recordLanded(project, row, {
      mergedSha: intent.merged_sha,
      headSha: intent.head_sha,
      actor: intent.actor,
      mergeMethod: intent.merge_method,
    });
    return 'recorded';
  };

  const mergeOpenPr = async (
    {
      project,
      number,
      mergeMethod,
      actor,
      armOnMergeChecks = true,
      landGuard,
      landCheck,
    }: MergeArgs,
    repoPath: string,
  ): Promise<MergeOutcome> => {
    // A merge of this PR that died between update-ref and markMerged left
    // its intent; finish or drop it before judging the PR again.
    const prId = requirePr(stmts, project, number).id;
    if (
      getMergeIntent(stmts, prId) &&
      (await reconcileIntent(project, prId, repoPath)) === 'kept'
    ) {
      return {
        ok: false as const,
        status: 503,
        error: 'an earlier merge of this PR was interrupted and cannot be verified yet; retry',
      };
    }
    // Re-read under the lock: a merge that held it may have just closed the PR.
    const row = requirePr(stmts, project, number);
    if (row.status !== 'open') {
      return { ok: false as const, status: 409, error: `PR #${number} is ${row.status}` };
    }

    const gate = await mergeGate(stmts, project, row, repoPath, {
      startMergeCheck: deps.startMergeCheck,
    });
    const blocked = gate.blocked;
    if (blocked) {
      // A merge waiting on merge checks finishes on its own: arm auto-merge
      // so the checks-passed hook completes it, like GitHub's merge queue.
      if (armOnMergeChecks && blocked.includes(MERGE_CHECKS_RUNNING) && row.auto_merge !== 1) {
        stmts.setPullRequestAutoMerge.run(1, Date.now(), row.id);
        broadcast({
          type: 'native_pr_update',
          projectId: project.id,
          prNumber: number,
          action: 'auto_merge_enabled',
        });
      }
      return { ok: false as const, status: 409, error: blocked };
    }

    const deleteHeadBranch = project.deleteBranchOnMerge !== false;
    const result = await mergePullRequest({
      repoPath,
      baseBranch: row.base_branch,
      headBranch: row.head_branch,
      prNumber: row.number,
      prTitle: row.title,
      prBody: row.body,
      method: mergeMethod,
      actor,
      // Pinned to the sha the gate judged, not the row's head_sha, which
      // can lag the branch. Without protection there is nothing to pin.
      expectedHeadSha: gate.headSha,
      author: await resolveMergeAuthor(project, row.author),
      // GitHub's "automatically delete head branches" — on unless the
      // project opted out in Git hosting settings.
      deleteHeadBranch,
      checkLand: landCheck,
      beforeLand: landGuard,
      // Durable before update-ref: a restart before markMerged leaves this
      // row for reconcileIntent instead of an open PR whose head is in base.
      onLanding: ({ baseSha, headSha, mergedSha }) =>
        recordMergeIntent(stmts, row, {
          headSha,
          baseShaBefore: baseSha,
          mergedSha,
          mergeMethod,
          actor,
          deleteHeadBranch,
        }),
    }).catch((err: unknown) => {
      clearMergeIntent(stmts, row.id);
      throw err;
    });

    if (!result.ok) {
      clearMergeIntent(stmts, row.id);
      if (result.reason === 'conflict') {
        return {
          ok: false as const,
          status: 409,
          error: `merge conflict: ${result.detail}`,
          mergeable: false as const,
        };
      }
      if (result.reason === 'missing_ref') {
        return { ok: false as const, status: 404, error: result.detail };
      }
      if (result.reason === 'refused') {
        return { ok: false as const, status: 409, error: result.detail };
      }
      if (result.reason === 'head_moved') {
        return {
          ok: false as const,
          status: 409,
          error: `the PR head moved after the merge checks ran; merge again to check the new head (${result.detail})`,
        };
      }
      return { ok: false as const, status: 503, error: result.detail };
    }

    recordLanded(project, row, {
      ...{ mergedSha: result.mergedSha, headSha: result.headSha, actor, mergeMethod },
    });
    if (result.messageRedactions.length > 0) {
      noteMessageRedacted(project, row.number, result.mergedSha, result.messageRedactions);
    }
    return { ok: true as const, mergedSha: result.mergedSha };
  };

  const service: NativePrService = {
    createOrGetOpenPr({ project, headBranch, baseBranch, headSha, title, body, author }) {
      requireHostedRepo(project);
      if (!isKnownHubUserId(author)) {
        throw new NativePrError('Pull request author must be a Hub user id', 400);
      }
      const { row, created } = createOrGetOpenPullRequest(stmts, {
        projectId: project.id,
        headBranch,
        baseBranch,
        headSha,
        title,
        body,
        author,
      });
      const prUrl = buildNativePrUrl(project.id, row.number);
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: row.number,
        action: created ? 'opened' : 'updated',
      });
      try {
        deps.onPrHeadChanged?.(project, row, { reason: created ? 'created' : 'head_updated' });
      } catch {
        /* CI trigger must never fail PR creation */
      }
      // A brand-new PR that consumed a pending `git push -o automerge` intent is
      // armed (auto_merge=1) but has no completing event of its own: if the
      // head's CI already finished green BEFORE the PR existed, the
      // checks-passed hook already ran and will not fire again. Attempt the
      // merge now — best-effort and detached, so it never fails PR creation. If
      // checks are still running / the PR is not yet mergeable, merge() returns
      // 409 and the PR stays armed for the checks-passed hook to complete.
      if (created && row.auto_merge === 1) {
        void tryAutoMergeArmedNativePr(
          { stmts, nativePr: service },
          { project, number: row.number },
        ).catch((err: unknown) => {
          console.warn(
            `[native-pr] intent auto-merge attempt failed for ${prUrl}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
      return { row, prUrl, created };
    },

    async listPulls({ project, state, limit, offset = 0 }) {
      if (!isAgentHubHosted(project)) {
        throw new NativePrError('Project is not Agent Hub-hosted', 400);
      }
      // Load the board's feature-branch epics once, not per row.
      const epics = epicsForProject(stmts, project.id);
      const repoPath = bareRepoPath(project.id);
      const rows = listPullRequests(stmts, project.id, state, limit, offset);
      // Refs are read once for the whole list; the rest is remembered per commit.
      const open = rows.filter((row) => row.status === 'open');
      const refs = await readRefs(repoPath, project.id, open);
      return mapWithConcurrency(rows, LIST_MERGEABILITY_CONCURRENCY, async (row) => {
        let mergeable: boolean | null = null;
        let blockedReason: string | null = null;
        if (row.status === 'open') {
          const baseSha = refs.tips.get(row.base_branch);
          const headSha = refs.tips.get(row.head_branch);
          if (baseSha && headSha) {
            try {
              mergeable = await commitsMergeCleanly(repoPath, baseSha, headSha);
            } catch {
              // Keep the tri-state unknown on an infrastructure/git failure.
            }
          }
          blockedReason = await mergeBlockedReason(stmts, project, row, repoPath, { refs });
        }
        return summarize(project.id, row, {
          mergeable,
          merge_blocked_reason: blockedReason,
          review_decision: reviewDecisionFor(stmts, project.id, row),
          // CI status badge on list rows. Uses the recorded head_sha (no
          // per-row git call); the detail view resolves the live head.
          check_rollup: checksForSha(stmts, project.id, row.head_sha),
          linked_card: linkedCardFor(stmts, project.id, row.number),
          linked_epic: linkedEpicForRow(epics, row),
        });
      });
    },

    listPullsForBranch({ project, branch }) {
      if (!isAgentHubHosted(project)) {
        throw new NativePrError('Project is not Agent Hub-hosted', 400);
      }
      // Load the board's feature-branch epics once, not per row.
      const epics = epicsForProject(stmts, project.id);
      return listPullRequestsForBranch(stmts, project.id, branch).map((row) =>
        summarize(project.id, row, {
          linked_epic: linkedEpicForRow(epics, row),
        }),
      );
    },

    async getDetail({ project, number }) {
      const repoPath = requireHostedRepo(project);
      const row = requirePr(stmts, project, number);

      let mergeable: boolean | null = null;
      let behindBy: number | null = null;
      let stat = { additions: 0, deletions: 0, changedFiles: 0 };
      let commits: PrCommitEntry[] = [];
      let headSha: string | null = row.status === 'open' ? null : row.head_sha;

      const refs = await readRefs(repoPath, project.id, row.status === 'open' ? [row] : []);
      const baseSha = refs.tips.get(row.base_branch);
      const liveHead = refs.tips.get(row.head_branch);
      if (baseSha && liveHead) {
        headSha = liveHead;
        try {
          mergeable = await commitsMergeCleanly(repoPath, baseSha, liveHead);
        } catch {
          mergeable = null; // computation failed — suppress the badge
        }
        try {
          behindBy = await commitsBehind(repoPath, baseSha, liveHead);
        } catch {
          behindBy = null;
        }
        try {
          [stat, commits] = await Promise.all([
            prDiffStat(repoPath, baseSha, liveHead),
            prCommits(repoPath, baseSha, liveHead),
          ]);
        } catch {
          /* stat/commits stay at defaults */
        }
      }

      const inline = inlineComments(stmts, project.id, number);
      // Session-validation passthrough: a head sha that a Finalize run
      // fully validated (review + checks) flags the PR instead of
      // re-running anything; unvalidated heads show whatever PR-level CI
      // produced (or nothing yet).
      const statusSha = headSha ?? row.head_sha;
      const finalizeValidated = Boolean(
        stmts.getValidatedFinalizeRunForSha.get(project.id, statusSha),
      );
      // Surface the protection verdict so the Merge button disables with
      // the same reason the merge endpoint would 409 with.
      const blockedReason =
        row.status === 'open'
          ? await mergeBlockedReason(stmts, project, row, repoPath, { refs })
          : null;
      const checks = checksForSha(stmts, project.id, statusSha);
      let headDeclaresPreview = false;
      if (deps.hasPreviewEnvironmentConfig) {
        try {
          headDeclaresPreview = await deps.hasPreviewEnvironmentConfig(project, statusSha);
        } catch {
          headDeclaresPreview = false;
        }
      }
      const previewAvailable = prEnvironmentPanelVisible(
        deps.getPrEnvironment?.(project, row.number) ?? null,
        headDeclaresPreview,
        row.status === 'open',
      );
      return {
        source: 'agenthub' as const,
        pr: summarize(project.id, row, {
          mergeable,
          behind_by: behindBy,
          additions: stat.additions,
          deletions: stat.deletions,
          changed_files: stat.changedFiles,
          review_decision: reviewDecisionFor(stmts, project.id, row),
          finalize_validated: finalizeValidated,
          merge_blocked_reason: blockedReason,
          linked_card: linkedCardFor(stmts, project.id, row.number),
          linked_epic: linkedEpicForRow(epicsForProject(stmts, project.id), row),
        }),
        reviews: normalizedReviews(stmts, project.id, number),
        // Fold inline comments into the issue-comment shape so the
        // activity timeline shows them and the Autofix prompt context
        // (which reads detail.comments) carries the file:line anchors.
        comments: inline.map((c) => ({
          id: c.id,
          user: c.user,
          body: `\`${c.file_path}:${c.line}\` — ${c.body}`,
          created_at: c.created_at,
          html_url: null,
        })),
        checks: checks,
        // Empty-checks explanation (v1 config, no config, not started) —
        // null whenever check rows exist.
        checks_note: checks.length === 0 ? await ciEmptyStateNote(repoPath, statusSha) : null,
        // Backing CI run when the checks came from the push/pr-ci engine —
        // drives the client's Re-run buttons. Null for Finalize-run checks.
        ci_run: ciRunForSha(stmts, project.id, statusSha),
        // Latest run for the head (any trigger) with its job rows, so the
        // PR page renders the expandable Run → Job → Step detail even for
        // Finalize-validated PRs (where ci_run is null).
        checks_run: displayRunForSha(stmts, project.id, statusSha),
        headSha,
        commits,
        inline_comments: inline,
        // PR environment control: shown when the head declares `preview:`.
        preview_available: previewAvailable,
      };
    },

    async diff({ project, number }) {
      const repoPath = requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      const { baseSha, headSha } = await resolvePrShas(repoPath, row);
      return { source: 'agenthub' as const, diff: await prDiff(repoPath, baseSha, headSha) };
    },

    async files({ project, number }) {
      const repoPath = requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      const { baseSha, headSha } = await resolvePrShas(repoPath, row);
      return { source: 'agenthub' as const, files: await prFiles(repoPath, baseSha, headSha) };
    },

    async reconcileMergeIntents(findProject) {
      const counts = { recorded: 0, dropped: 0, kept: 0 };
      for (const intent of listMergeIntents(stmts)) {
        const project = findProject(intent.project_id);
        if (!project || !isAgentHubHosted(project) || !hostedRepoExists(project.id)) {
          clearMergeIntent(stmts, intent.pr_id);
          counts.dropped++;
          continue;
        }
        try {
          const outcome = await withPrMergeLock(intent.pr_id, () =>
            reconcileIntent(project, intent.pr_id, bareRepoPath(project.id)),
          );
          counts[outcome]++;
        } catch (err: unknown) {
          counts.kept++;
          console.warn(
            `[native-pr] merge intent reconcile failed for ${intent.project_id}#${intent.pr_number}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return counts;
    },

    async merge(args) {
      const repoPath = requireHostedRepo(args.project);
      const row = requirePr(stmts, args.project, args.number);
      // Two merges of one PR that both pass the gate would both land: the
      // second squashes an empty commit onto a base that already has the PR.
      return withPrMergeLock(row.id, () => mergeOpenPr(args, repoPath));
    },

    async updateBranch({ project, number, actor }) {
      const repoPath = requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        return { ok: false as const, status: 409, error: `PR #${number} is ${row.status}` };
      }
      const result = await updatePullRequestBranch({
        repoPath,
        baseBranch: row.base_branch,
        headBranch: row.head_branch,
        actor,
      });
      if (!result.ok) {
        if (result.reason === 'missing_ref') {
          return { ok: false as const, status: 404, error: result.detail };
        }
        if (result.reason === 'conflict') {
          return { ok: false as const, status: 409, error: `merge conflict: ${result.detail}` };
        }
        return { ok: false as const, status: 409, error: result.detail };
      }

      stmts.updatePullRequestHeadSha.run(result.headSha, Date.now(), row.id);
      const updated =
        (stmts.getPullRequestByNumber.get(project.id, number) as PullRequestRow | undefined) ?? row;
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'updated',
      });
      if (deps.afterHeadBranchMoved) {
        void deps.afterHeadBranchMoved({ project, row: updated }).catch((err: unknown) => {
          console.warn(
            `[native-pr] afterHeadBranchMoved hook failed for ${project.id}#${number}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
      return { ok: true as const, headSha: result.headSha };
    },

    async revert({ project, number, actor, landCheck }) {
      const repoPath = requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'merged' || !row.merged_sha) {
        return {
          ok: false as const,
          status: 409,
          error: `PR #${number} is ${row.status} — only a merged PR can be reverted`,
        };
      }
      if (row.revert_sha) {
        return {
          ok: false as const,
          status: 409,
          error: `PR #${number} was already reverted by ${row.revert_sha.slice(0, 12)}`,
        };
      }

      const result = await revertPullRequest({
        repoPath,
        baseBranch: row.base_branch,
        mergedSha: row.merged_sha,
        prNumber: row.number,
        actor,
        checkLand: landCheck,
      });

      if (!result.ok) {
        if (result.reason === 'missing_ref') {
          return { ok: false as const, status: 404, error: result.detail };
        }
        if (result.reason === 'conflict' || result.reason === 'not_on_base') {
          return { ok: false as const, status: 409, error: result.detail };
        }
        if (result.reason === 'empty' || result.reason === 'refused') {
          return { ok: false as const, status: 409, error: result.detail };
        }
        return { ok: false as const, status: 503, error: result.detail };
      }

      const updated = markReverted(stmts, row, {
        revertSha: result.revertSha,
        revertedBy: actor,
      });
      if (!updated) {
        // The revert commit is already on the branch; a lost row update
        // only costs the badge, so report success and log loudly.
        console.warn(
          `[native-pr] revert landed in git but row ${row.id} could not be marked (project ${project.id} #${number})`,
        );
      }

      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'reverted',
      });
      reportDefect({
        ...{ kind: 'revert', projectId: project.id },
        ...{ prNumber: number, revertSha: result.revertSha },
      });

      fireBaseBranchMoved(project, number, row.base_branch, result.revertSha, 'revert');

      return { ok: true as const, revertSha: result.revertSha };
    },

    close({ project, number }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(`PR #${number} is already ${row.status}`, 409);
      }
      const updated = markClosed(stmts, row);
      if (!updated) throw new NativePrError(`PR #${number} is no longer open`, 409);
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'closed',
      });
      try {
        deps.afterPrClosed?.({ project, row: updated });
      } catch (err: unknown) {
        console.warn(
          `[native-pr] afterPrClosed hook failed for ${project.id}#${number}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return { row: updated };
    },

    async retargetBase({ project, number, baseBranch }) {
      const repoPath = requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(`PR #${number} is ${row.status} — the base branch is locked`, 409);
      }
      const trimmed = typeof baseBranch === 'string' ? baseBranch.trim() : '';
      if (!trimmed || !isSafeBranchName(trimmed)) {
        throw new NativePrError('invalid base branch', 400);
      }
      if (trimmed === row.head_branch) {
        throw new NativePrError('base branch cannot equal the head branch', 400);
      }
      // Same base → no-op. Return unchanged so we don't bump updated_at (which
      // reshuffles list order) or broadcast a phantom edit.
      if (trimmed === row.base_branch) {
        return { row };
      }
      const baseSha = await revParse(repoPath, `refs/heads/${trimmed}`);
      if (!baseSha) {
        throw new NativePrError(`base branch "${trimmed}" not found on the hosted repo`, 404);
      }
      const updated = retargetBaseRow(stmts, row, trimmed);
      if (!updated) throw new NativePrError(`PR #${number} is no longer open`, 409);
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'edited',
      });
      return { row: updated };
    },

    reopen({ project, number }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status === 'merged') {
        throw new NativePrError(`PR #${number} is merged — it cannot be reopened`, 409);
      }
      if (row.status !== 'closed') {
        throw new NativePrError(`PR #${number} is already open`, 409);
      }
      const result = stmts.markPullRequestReopened.run(Date.now(), row.id);
      if (result.changes === 0) {
        throw new NativePrError(`PR #${number} could not be reopened`, 409);
      }
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'reopened',
      });
      const reopened = requirePr(stmts, project, number);
      try {
        deps.afterPrReopened?.({ project, row: reopened });
      } catch (err: unknown) {
        console.warn(
          `[native-pr] afterPrReopened hook failed for ${project.id}#${number}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return { row: reopened };
    },

    setReviewRequested({ project, number, requested, actor }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(`PR #${number} is ${row.status}`, 409);
      }
      const requestedAt = requested ? Date.now() : null;
      stmts.setPullRequestReviewRequested.run(
        requestedAt,
        requested ? actor : null,
        Date.now(),
        row.id,
      );
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: requested ? 'review_requested' : 'review_request_cleared',
        // Identifies this request: a later re-request carries a new stamp.
        ...(requestedAt !== null ? { reviewRequestedAt: requestedAt } : {}),
      });
      return { row: requirePr(stmts, project, number) };
    },

    setAutoMerge({ project, number, enabled }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(`PR #${number} is ${row.status} — auto-merge cannot be armed`, 409);
      }
      stmts.setPullRequestAutoMerge.run(enabled ? 1 : 0, Date.now(), row.id);
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: enabled ? 'auto_merge_enabled' : 'auto_merge_disabled',
      });
      return { row: requirePr(stmts, project, number) };
    },

    scheduleAutoMerge({ project, number, at }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(
          `PR #${number} is ${row.status} — auto-merge cannot be scheduled`,
          409,
        );
      }
      if (at !== null) {
        const now = Date.now();
        if (!Number.isFinite(at) || at <= now) {
          throw new NativePrError('Scheduled time must be in the future', 400);
        }
        if (at > now + MAX_AUTO_MERGE_SCHEDULE_MS) {
          throw new NativePrError('Scheduled time must be within one year', 400);
        }
      }
      stmts.setPullRequestAutoMergeAt.run(at, Date.now(), row.id);
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: at === null ? 'auto_merge_schedule_cleared' : 'auto_merge_scheduled',
      });
      return { row: requirePr(stmts, project, number) };
    },

    submitReview({ project, number, state, body, reviewer, sessionId }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(`PR #${number} is ${row.status} — reviews are closed`, 409);
      }
      const id = randomReviewId();
      const now = Date.now();
      stmts.insertPullRequestReview.run(id, project.id, number, reviewer, state, body, now);
      // A verdict answers the outstanding review request; comments leave it.
      if (state !== 'commented' && row.review_requested_at) {
        stmts.setPullRequestReviewRequested.run(null, null, now, row.id);
      }
      // Resolve the in-flight AGENT review only when THIS verdict comes from the
      // session that actually owns the claim (agent_review_session_id). Ownership
      // is by session identity, not reviewer name: a human spoofing the reviewer
      // name cannot clear a live claim, and a late verdict from a stale reviewer
      // session (after TTL reclamation handed the slot to a newer session) clears
      // 0 rows — the session-scoped release leaves the newer claim intact. The
      // reviewer turn's terminal handler is the backstop if no verdict arrives.
      if (
        state !== 'commented' &&
        row.agent_review_requested_at &&
        typeof sessionId === 'string' &&
        sessionId
      ) {
        stmts.releasePullRequestAgentReviewBySession.run(now, project.id, number, sessionId);
      }
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'reviewed',
        reviewState: state,
      });
      try {
        deps.onPrReviewSubmitted?.({ project, row, state, body, reviewer });
      } catch (err: unknown) {
        console.warn(
          `[native-pr] onPrReviewSubmitted hook threw for ${project.id}#${number}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return {
        review: {
          id,
          user: prActorLabel(reviewer),
          user_id: reviewer,
          state: state.toUpperCase(),
          body,
          submitted_at: toIso(now),
          html_url: null,
        },
      };
    },

    dismissReview({ project, number, reviewId, reason, actor }) {
      requireHostedRepo(project);
      requirePr(stmts, project, number);
      const review = stmts.getPullRequestReview.get(reviewId) as
        | {
            id: string;
            project_id: string;
            pr_number: number;
            reviewer: string;
            state: string;
            dismissed_at: number | null;
          }
        | undefined;
      if (!review || review.project_id !== project.id || review.pr_number !== number) {
        throw new NativePrError('Review not found', 404);
      }
      if (review.state === 'commented') {
        throw new NativePrError('Only approve / request-changes reviews can be dismissed', 400);
      }
      const now = Date.now();
      // The UPDATE is guarded by `dismissed_at IS NULL`, so the "already
      // dismissed" decision is the write itself, not the earlier read: if a
      // concurrent request won the race between the read above and here, this
      // one changes zero rows and must 409 rather than broadcast/return a
      // dismissal that was never persisted.
      const { changes } = stmts.dismissPullRequestReview.run(actor, reason, now, reviewId);
      if (changes === 0) {
        throw new NativePrError('Review is already dismissed', 409);
      }
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'review_dismissed',
      });
      return {
        review: {
          id: review.id,
          user: prActorLabel(review.reviewer),
          user_id: review.reviewer,
          state: review.state.toUpperCase(),
          dismissed: true,
          dismissed_by: prActorLabel(actor),
          dismissal_reason: reason,
          dismissed_at: toIso(now),
        },
      };
    },

    addInlineComment({ project, number, filePath, line, side, body, author }) {
      requireHostedRepo(project);
      const row = requirePr(stmts, project, number);
      if (row.status !== 'open') {
        throw new NativePrError(`PR #${number} is ${row.status} — comments are closed`, 409);
      }
      const id = randomReviewId();
      const now = Date.now();
      stmts.insertPullRequestComment.run(
        id,
        project.id,
        number,
        author,
        filePath,
        line,
        side,
        body,
        now,
      );
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'commented',
      });
      return {
        comment: {
          id,
          user: prActorLabel(author),
          user_id: author,
          file_path: filePath,
          line,
          side,
          body,
          created_at: toIso(now),
        },
      };
    },

    deleteInlineComment({ project, number, commentId }) {
      requireHostedRepo(project);
      requirePr(stmts, project, number);
      const existing = stmts.getPullRequestComment.get(commentId) as
        | { project_id: string; pr_number: number; file_path: string; line: number; side: string }
        | undefined;
      if (!existing || existing.project_id !== project.id || existing.pr_number !== number) {
        throw new NativePrError('Comment not found', 404);
      }
      stmts.deletePullRequestComment.run(commentId);
      // Drop the thread's resolution once its last comment is gone, so a
      // future comment on the same line does not inherit a stale "resolved".
      const { n } = stmts.countPullRequestCommentsAtAnchor.get(
        project.id,
        number,
        existing.file_path,
        existing.line,
        existing.side,
      ) as { n: number };
      if (n === 0) {
        stmts.unresolvePullRequestCommentThread.run(
          project.id,
          number,
          existing.file_path,
          existing.line,
          existing.side,
        );
      }
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: 'comment_deleted',
      });
    },

    setCommentThreadResolved({ project, number, filePath, line, side, resolved, actor }) {
      requireHostedRepo(project);
      requirePr(stmts, project, number);
      const { n } = stmts.countPullRequestCommentsAtAnchor.get(
        project.id,
        number,
        filePath,
        line,
        side,
      ) as { n: number };
      if (n === 0) {
        throw new NativePrError('No comment thread at that anchor', 404);
      }
      const now = Date.now();
      if (resolved) {
        stmts.resolvePullRequestCommentThread.run(
          project.id,
          number,
          filePath,
          line,
          side,
          actor,
          now,
        );
      } else {
        stmts.unresolvePullRequestCommentThread.run(project.id, number, filePath, line, side);
      }
      broadcast({
        type: 'native_pr_update',
        projectId: project.id,
        prNumber: number,
        action: resolved ? 'comment_thread_resolved' : 'comment_thread_unresolved',
      });
      return {
        thread: {
          file_path: filePath,
          line,
          side,
          resolved,
          resolved_by: resolved ? prActorLabel(actor) : null,
          resolved_at: resolved ? toIso(now) : null,
        },
      };
    },
  };

  return service;
}

function randomReviewId(): string {
  // uuid already imported transitively elsewhere; keep this module's
  // dependency surface unchanged with crypto.randomUUID (Node 19+).
  return globalThis.crypto.randomUUID();
}

/**
 * Shas for diff/files: open PRs read live branch tips; merged/closed PRs
 * fall back to the recorded head_sha against the base's merge-base so
 * history stays viewable after branch deletion (best-effort — the head
 * commit object survives branch deletion until gc).
 */
async function resolvePrShas(
  repoPath: string,
  row: PullRequestRow,
): Promise<{ baseSha: string; headSha: string }> {
  const liveHead = await revParse(repoPath, `refs/heads/${row.head_branch}`);
  const headSha = liveHead ?? (await revParse(repoPath, row.head_sha));
  if (!headSha) {
    throw new NativePrError(`PR head commit unavailable (branch deleted and gc'd)`, 404);
  }
  const baseSha = await revParse(repoPath, `refs/heads/${row.base_branch}`);
  if (!baseSha) throw new NativePrError(`base branch ${row.base_branch} not found`, 404);
  return { baseSha, headSha };
}
