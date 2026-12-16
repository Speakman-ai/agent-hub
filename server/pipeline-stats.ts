/**
 * Pipeline numbers for the Stats page: who wrote what landed on the default
 * branch, how many PRs merged vs closed unmerged, how often Finalize review
 * approved on the first round, and how often Finalize died on infrastructure.
 *
 * Commit authorship reads first-parent history from the same repo as the
 * quality stats (hosted bare repo, else the project checkout), cached per
 * project, branch head and window start.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import type BetterSqlite3 from 'better-sqlite3';
import { resolveDefaultBranchHistory, type DefaultBranchHistory } from './agent-quality-stats.js';
import { buildStatBuckets } from './project-stats.js';
import type { Project } from './types.js';
import type { CommitAuthorship, PipelineStatsResponse } from '../shared/utils/pipelineStats.js';

const execFileP = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BYTES = 256 * 1024 * 1024;
const FIELD = '\x1f';
const RECORD = '\x1e';

export const PIPELINE_MONTHS_DEFAULT = 12;
export const PIPELINE_MONTHS_MAX = 24;
export const PIPELINE_TOP_INFRA_REASONS = 5;

const AUTOMATION_EMAIL_RE = /(release-bot|mirror)@agent-hub\.local$|\[bot\]@/i;
const AGENT_TRAILER_RE =
  /^co-authored-by:.*\b(claude|anthropic|cursor|codex|openai|gemini|copilot)\b/im;
const AGENT_FOOTER_RE = /Generated with \[(Claude|Cursor|Codex|Gemini)/i;
const SESSION_BRANCH_RE = /\bagent-hub\/[\w.-]+\/session-[0-9a-f]+/i;

/** True for a session worktree branch, `agent-hub/<agent>/session-<id>`. */
export function isAgentSessionBranch(branch: string): boolean {
  return SESSION_BRANCH_RE.test(branch);
}

/**
 * Classify one default-branch commit from its own author and message.
 *
 * The author email is not an agent signal: the native merge service and the
 * session fallback identity both write `agent-hub@localhost`, for human and
 * agent changes alike. Squash merges drop the source commits' trailers, so
 * `computePipelineStats` also credits commits that merged a PR from an agent
 * session branch.
 */
export function classifyCommit(name: string, email: string, body: string): CommitAuthorship {
  const mail = email.trim().toLowerCase();
  if (name.trim().endsWith('[bot]') || AUTOMATION_EMAIL_RE.test(mail)) return 'automation';
  if (AGENT_TRAILER_RE.test(body) || AGENT_FOOTER_RE.test(body) || SESSION_BRANCH_RE.test(body)) {
    return 'agent';
  }
  return 'unmarked';
}

const SUPERSEDED_SUFFIX_RE = /\s*[\u2014-]\s*superseded by an automatic re-run\s*$/;
export const NO_REASON_LABEL = '(no reason recorded)';

/** Group a boot-retriggered interruption with the plain interruption reason. */
export function normalizeInfraReason(reason: string | null): string {
  const trimmed = (reason ?? '').trim();
  if (!trimmed) return NO_REASON_LABEL;
  return trimmed.replace(SUPERSEDED_SUFFIX_RE, '');
}

export function normalizePipelineMonths(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return PIPELINE_MONTHS_DEFAULT;
  return Math.min(PIPELINE_MONTHS_MAX, Math.max(1, Math.floor(requested)));
}

type CommitCounts = Record<CommitAuthorship, number>;

export interface ClassifiedCommit {
  sha: string;
  authorship: CommitAuthorship;
}

/** First-parent commits on `ref` since `sinceMs`, classified by author and message. */
export async function classifyDefaultBranchCommits(
  repoPath: string,
  ref: string,
  sinceMs: number,
): Promise<ClassifiedCommit[]> {
  const { stdout } = await execFileP(
    'git',
    [
      '-C',
      repoPath,
      'log',
      '--first-parent',
      `--since=@${Math.floor(sinceMs / 1000)}`,
      `--format=%H${FIELD}%an${FIELD}%ae${FIELD}%B${RECORD}`,
      ref,
      '--',
    ],
    { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BYTES },
  );
  const out: ClassifiedCommit[] = [];
  for (const raw of stdout.split(RECORD)) {
    const rec = raw.replace(/^\n+/, '');
    if (!rec) continue;
    const [sha = '', name = '', email = '', body = ''] = rec.split(FIELD);
    out.push({ sha, authorship: classifyCommit(name, email, body) });
  }
  return out;
}

/** Fold in PR provenance: a commit that merged an agent session's PR is agent work. */
export function countAuthorship(
  commits: ClassifiedCommit[],
  agentMergeShas: ReadonlySet<string>,
): CommitCounts {
  const counts: CommitCounts = { agent: 0, unmarked: 0, automation: 0 };
  for (const c of commits) {
    const kind = c.authorship === 'unmarked' && agentMergeShas.has(c.sha) ? 'agent' : c.authorship;
    counts[kind] += 1;
  }
  return counts;
}

const commitCache = new Map<string, { key: string; commits: ClassifiedCommit[] }>();

export function __resetPipelineStatsCache(): void {
  commitCache.clear();
}

async function cachedCommits(
  projectId: string,
  history: DefaultBranchHistory,
  sinceMs: number,
): Promise<ClassifiedCommit[]> {
  const key = `${history.repoPath}\0${history.ref}\0${history.headSha}\0${sinceMs}`;
  const hit = commitCache.get(projectId);
  if (hit && hit.key === key) return hit.commits;
  const commits = await classifyDefaultBranchCommits(history.repoPath, history.ref, sinceMs);
  commitCache.set(projectId, { key, commits });
  return commits;
}

/** Merge commits of native PRs whose head was an agent session branch. */
function agentPrMergeShas(db: BetterSqlite3.Database, projectId: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT merged_sha, head_branch FROM pull_requests
        WHERE project_id = ? AND status = 'merged' AND merged_sha IS NOT NULL`,
    )
    .all(projectId) as Array<{ merged_sha: string; head_branch: string }>;
  return new Set(rows.filter((r) => isAgentSessionBranch(r.head_branch)).map((r) => r.merged_sha));
}

/**
 * Review sessions whose first round falls in the window, and how many of them
 * were approved on that first round. A round with no session is keyed by its run.
 */
export function reviewFirstRoundStats(
  db: BetterSqlite3.Database,
  projectId: string,
  sinceMs: number,
): { sessions: number; first_round_approved: number } {
  const row = db
    .prepare(
      `WITH ranked AS (
         SELECT verdict, created_at,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(session_id, run_id)
                  ORDER BY created_at, round
                ) AS rn
           FROM finalize_review_rounds
          WHERE project_id = ?
       )
       SELECT COUNT(*) AS sessions,
              COALESCE(SUM(verdict = 'approved'), 0) AS approved
         FROM ranked
        WHERE rn = 1 AND created_at >= ?`,
    )
    .get(projectId, sinceMs) as { sessions: number; approved: number };
  return { sessions: row.sessions, first_round_approved: row.approved };
}

export interface ComputePipelineStatsOptions {
  project: Pick<Project, 'id' | 'cwd' | 'gitHost'>;
  months: number;
  now: Date;
  dataDir?: string;
}

export async function computePipelineStats(
  db: BetterSqlite3.Database,
  opts: ComputePipelineStatsOptions,
): Promise<PipelineStatsResponse> {
  const { project, months, now } = opts;
  const since = buildStatBuckets('month', months, now)[0].start;
  const sinceMs = Date.parse(`${since}T00:00:00Z`);

  const history = await resolveDefaultBranchHistory(project, opts.dataDir);
  let counts: CommitCounts | null = null;
  if (history) {
    try {
      counts = countAuthorship(
        await cachedCommits(project.id, history, sinceMs),
        agentPrMergeShas(db, project.id),
      );
    } catch {
      counts = null;
    }
  }

  const prs = db
    .prepare(
      `SELECT
         COALESCE(SUM(status = 'merged' AND merged_at >= ?), 0) AS merged,
         COALESCE(SUM(status = 'closed' AND closed_at >= ?), 0) AS closed
       FROM pull_requests
      WHERE project_id = ?`,
    )
    .get(sinceMs, sinceMs, project.id) as { merged: number; closed: number };

  const rounds = db
    .prepare(
      `SELECT COUNT(*) AS rounds,
              COALESCE(SUM(verdict = 'changes_requested'), 0) AS changes
         FROM finalize_review_rounds
        WHERE project_id = ? AND created_at >= ?`,
    )
    .get(project.id, sinceMs) as { rounds: number; changes: number };

  const runs = db
    .prepare(
      `SELECT COUNT(*) AS runs,
              COALESCE(SUM(status = 'infra_error'), 0) AS infra,
              COALESCE(SUM(status = 'timed_out'), 0) AS timed_out
         FROM finalize_runs
        WHERE project_id = ? AND started_at >= ?`,
    )
    .get(project.id, sinceMs) as { runs: number; infra: number; timed_out: number };

  const reasonRows = db
    .prepare(
      `SELECT failure_reason AS reason, COUNT(*) AS n
         FROM finalize_runs
        WHERE project_id = ? AND started_at >= ? AND status = 'infra_error'
        GROUP BY failure_reason`,
    )
    .all(project.id, sinceMs) as Array<{ reason: string | null; n: number }>;
  const byReason = new Map<string, number>();
  for (const r of reasonRows) {
    const key = normalizeInfraReason(r.reason);
    byReason.set(key, (byReason.get(key) ?? 0) + r.n);
  }
  const topReasons = [...byReason]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, PIPELINE_TOP_INFRA_REASONS);

  const c = counts ?? { agent: 0, unmarked: 0, automation: 0 };
  return {
    months,
    since,
    commits: {
      default_branch: history?.defaultBranch ?? null,
      history_available: counts !== null,
      total: c.agent + c.unmarked + c.automation,
      ...c,
    },
    pull_requests: { merged: prs.merged, closed_unmerged: prs.closed },
    review: {
      ...reviewFirstRoundStats(db, project.id, sinceMs),
      rounds: rounds.rounds,
      changes_requested_rounds: rounds.changes,
    },
    finalize: {
      runs: runs.runs,
      infra_error: runs.infra,
      timed_out: runs.timed_out,
      top_infra_reasons: topReasons,
    },
  };
}
