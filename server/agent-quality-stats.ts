/**
 * Agent-quality trend for the Stats page: monthly revert rate on the default
 * branch, and the cumulative count of corrections turned into checks.
 *
 * Revert rate = revert commits on the default branch / merged PRs, per UTC
 * month of the revert commit. It only sees rollbacks, so it undercounts bugs:
 * a fix-forward never shows up here.
 *
 * Git history comes from the Hub-hosted bare repo when the project has one,
 * otherwise from the project checkout. Session worktrees are shallow clones,
 * so they are never read. The git walk is cached per project and branch head.
 */
import { existsSync } from 'fs';
import type BetterSqlite3 from 'better-sqlite3';
import { execGit } from './git-exec.js';
import config from './config.js';
import { resolveDefaultBranch } from './git-default-branch.js';
import {
  gitHostRepoPath,
  hostedRepoDefaultBranch,
  hostedRepoExists,
} from './git-host/repo-store.js';
import { buildStatBuckets, type StatBucket } from './project-stats.js';
import type { Project } from './types.js';

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BYTES = 64 * 1024 * 1024;

export const QUALITY_MONTHS_DEFAULT = 12;
export const QUALITY_MONTHS_MAX = 24;

export type MergedPrSource = 'native_prs' | 'merge_commits' | 'none';

const REVERT_BODY_RE = /This reverts commit [0-9a-f]{7,40}/;
const FIELD = '\x1f';
const RECORD = '\x1e';

/** `git revert` subject, or the body line it writes (also kept by squash merges). */
export function isRevertCommit(subject: string, body: string): boolean {
  return subject.startsWith('Revert "') || REVERT_BODY_RE.test(body);
}

export interface DefaultBranchHistory {
  repoPath: string;
  ref: string;
  defaultBranch: string;
  headSha: string;
}

/** One shipped commit undone at one point of the branch. */
export interface BranchRevert {
  /** First-parent commit that brought the revert in. */
  integrationSha: string;
  /** The commit undone. */
  targetSha: string;
  /** Committer time (epoch seconds) of the integration commit. */
  at: number;
}

export interface GitWalk {
  /** Committer time (epoch seconds) of the integration commit of each counted rollback. */
  revertTimes: number[];
  /** Committer time of every first-parent merge commit (PR-count fallback). */
  mergeTimes: number[];
}

async function git(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await execGit(['-C', repoPath, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BYTES,
  });
  return stdout;
}

async function revParse(repoPath: string, ref: string): Promise<string | null> {
  try {
    return (await git(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
  } catch {
    return null;
  }
}

/** Locate the default branch's history for a project, or null when there is no usable repo. */
export async function resolveDefaultBranchHistory(
  project: Pick<Project, 'id' | 'cwd' | 'gitHost'>,
  dataDir: string = config.dataDir,
): Promise<DefaultBranchHistory | null> {
  if (project.gitHost === 'agenthub') {
    let hosted = false;
    try {
      hosted = hostedRepoExists(project.id, dataDir);
    } catch {
      hosted = false;
    }
    if (hosted) {
      const repoPath = gitHostRepoPath(project.id, dataDir);
      const branch = await hostedRepoDefaultBranch(project.id, dataDir);
      if (branch) {
        const ref = `refs/heads/${branch}`;
        const headSha = await revParse(repoPath, ref);
        if (headSha) return { repoPath, ref, defaultBranch: branch, headSha };
      }
    }
  }
  const cwd = project.cwd;
  if (!cwd || !existsSync(cwd)) return null;
  const branch = await resolveDefaultBranch(cwd);
  if (!branch) return null;
  // A checkout's origin ref sees merges the local branch may not have pulled yet.
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    const headSha = await revParse(cwd, ref);
    if (headSha) return { repoPath: cwd, ref, defaultBranch: branch, headSha };
  }
  return null;
}

async function isAncestor(repoPath: string, sha: string, of: string): Promise<boolean> {
  try {
    await git(repoPath, ['merge-base', '--is-ancestor', sha, of]);
    return true;
  } catch {
    return false;
  }
}

async function fullSha(repoPath: string, sha: string): Promise<string | null> {
  try {
    return (await git(repoPath, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).trim();
  } catch {
    return null;
  }
}

/** Shas named by `This reverts commit <sha>` lines. */
export function revertedShas(body: string): string[] {
  return [...body.matchAll(new RegExp(REVERT_BODY_RE.source, 'g'))].map((m) =>
    m[0].slice('This reverts commit '.length),
  );
}

/** Title quoted in a `Revert "<title>"` subject (a squash suffix like ` (#12)` is allowed). */
export function revertedTitle(subject: string): string | null {
  const m = /^Revert "(.*)"/.exec(subject);
  return m ? m[1] : null;
}

/**
 * Collect rollbacks of shipped work on the default branch.
 *
 * The unit is a rollback, not a commit: one distinct target commit rolled back
 * at one default-branch integration point (the first-parent commit that
 * brought the revert in: a squash or direct commit, or the merge of a revert
 * PR). Every revert-looking commit is resolved to the commit it undoes, by the
 * `This reverts commit <sha>` line or else by matching the quoted title to a
 * commit subject. It counts only when that target was already an ancestor of
 * the integration point's first parent, so reverts of feature-branch-only
 * work are dropped. Several commits describing the same rollback (a revert PR
 * whose merge message repeats the revert, a squash body listing it) collapse
 * into one; distinct targets in one PR stay distinct. Each rollback is dated
 * by its integration commit.
 *
 * `scope` limits which reverts are looked for: those not yet in `after`, or
 * those committed since a time.
 */
export async function findBranchReverts(
  repoPath: string,
  ref: string,
  scope: { after?: string; sinceSeconds?: number } = {},
): Promise<BranchRevert[]> {
  const mainline = (await git(repoPath, ['rev-list', '--first-parent', ref, '--']))
    .split('\n')
    .filter(Boolean);
  const mainlineSet = new Set(mainline);

  // git pre-filters candidates across every parent; `^` matches any message
  // line, so the subject check is repeated on our side.
  const candidates = await git(repoPath, [
    'log',
    '-E',
    '--grep=^Revert "',
    '--grep=This reverts commit [0-9a-f]{7,40}',
    `--format=%H${FIELD}%s${FIELD}%b${RECORD}`,
    ...(scope.sinceSeconds === undefined ? [] : [`--since=@${scope.sinceSeconds}`]),
    scope.after ? `${scope.after}..${ref}` : ref,
    '--',
  ]);

  let bySubject: Map<string, string[]> | null = null;
  const commitsWithSubject = async (title: string): Promise<string[]> => {
    if (!bySubject) {
      bySubject = new Map();
      const out = await git(repoPath, ['log', `--format=%H${FIELD}%s`, ref, '--']);
      for (const line of out.split('\n')) {
        const [sha, subject] = line.split(FIELD);
        if (!sha || subject === undefined) continue;
        // A squash merge appends the pull request number to the title.
        for (const key of new Set([subject, subject.replace(/ \(#\d+\)$/, '')])) {
          bySubject.set(key, [...(bySubject.get(key) ?? []), sha]);
        }
      }
    }
    return bySubject.get(title) ?? [];
  };

  const integrationOf = async (sha: string): Promise<string | undefined> => {
    if (mainlineSet.has(sha)) return sha;
    const descendants = (
      await git(repoPath, ['rev-list', '--ancestry-path', `${sha}..${ref}`, '--'])
    )
      .split('\n')
      .filter((d) => mainlineSet.has(d));
    return descendants[descendants.length - 1];
  };

  /** The shipped commits this revert undoes, as of `base`. */
  const shippedTargets = async (subject: string, body: string, base: string) => {
    const named = revertedShas(body);
    const pool: string[] = [];
    if (named.length > 0) {
      for (const short of named) {
        const full = await fullSha(repoPath, short);
        if (full) pool.push(full);
      }
    } else {
      const title = revertedTitle(subject);
      if (title !== null) pool.push(...(await commitsWithSubject(title)));
    }
    const shipped: string[] = [];
    for (const target of pool) {
      if (await isAncestor(repoPath, target, base)) {
        shipped.push(target);
        // A title can match several commits; the newest shipped one is the target.
        if (named.length === 0) break;
      }
    }
    return shipped;
  };

  const rollbacks = new Set<string>();
  for (const raw of candidates.split(RECORD)) {
    const rec = raw.replace(/^\n+/, '');
    if (!rec) continue;
    const [sha, subject = '', body = ''] = rec.split(FIELD);
    if (!sha || !isRevertCommit(subject, body)) continue;
    const integration = await integrationOf(sha);
    if (!integration) continue;
    for (const target of await shippedTargets(subject, body, `${integration}^1`)) {
      rollbacks.add(`${integration} ${target}`);
    }
  }

  const times = new Map<string, number>();
  const reverts: BranchRevert[] = [];
  for (const key of rollbacks) {
    const [integration = '', targetSha = ''] = key.split(' ');
    let t = times.get(integration);
    if (t === undefined) {
      t = Number.parseInt(
        (await git(repoPath, ['show', '-s', '--format=%ct', integration])).trim(),
        10,
      );
      times.set(integration, t);
    }
    if (Number.isFinite(t)) reverts.push({ integrationSha: integration, targetSha, at: t });
  }
  return reverts;
}

/** Every counted rollback and merge of the branch, for the stats. */
export async function walkDefaultBranch(repoPath: string, ref: string): Promise<GitWalk> {
  const revertTimes = (await findBranchReverts(repoPath, ref)).map((revert) => revert.at);

  const merges = await git(repoPath, [
    'log',
    '--first-parent',
    '--merges',
    '--format=%ct',
    ref,
    '--',
  ]);
  const mergeTimes = merges
    .split('\n')
    .map((l) => Number.parseInt(l, 10))
    .filter((n) => Number.isFinite(n));
  return { revertTimes, mergeTimes };
}

const walkCache = new Map<string, { key: string; walk: GitWalk }>();

export function __resetQualityStatsCache(): void {
  walkCache.clear();
}

async function cachedWalk(projectId: string, history: DefaultBranchHistory): Promise<GitWalk> {
  const key = `${history.repoPath}\0${history.ref}\0${history.headSha}`;
  const hit = walkCache.get(projectId);
  if (hit && hit.key === key) return hit.walk;
  const walk = await walkDefaultBranch(history.repoPath, history.ref);
  walkCache.set(projectId, { key, walk });
  return walk;
}

export function normalizeQualityMonths(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return QUALITY_MONTHS_DEFAULT;
  return Math.min(QUALITY_MONTHS_MAX, Math.max(1, Math.floor(requested)));
}

function monthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

function countByMonth(buckets: StatBucket[], timesMs: number[]): number[] {
  const index = new Map(buckets.map((b, i) => [b.label, i]));
  const out = buckets.map(() => 0);
  for (const t of timesMs) {
    const i = index.get(monthKey(t));
    if (i !== undefined) out[i] += 1;
  }
  return out;
}

/** Running total at the end of each bucket, including everything before the window. */
function cumulativeByMonth(buckets: StatBucket[], timesMs: number[]): number[] {
  const sorted = [...timesMs].sort((a, b) => a - b);
  return buckets.map((b, i) => {
    const next = buckets[i + 1];
    const endMs = next
      ? Date.parse(`${next.start}T00:00:00Z`)
      : Date.UTC(Number(b.start.slice(0, 4)), Number(b.start.slice(5, 7)), 1);
    let n = 0;
    for (const t of sorted) {
      if (t >= endMs) break;
      n += 1;
    }
    return n;
  });
}

export interface QualityStats {
  buckets: StatBucket[];
  reverts: {
    default_branch: string | null;
    history_available: boolean;
    merged_source: MergedPrSource;
    reverts: number[];
    merged_prs: number[];
    revert_rate: Array<number | null>;
    total_reverts: number;
    total_merged_prs: number;
  };
  corrections: {
    shipped_cumulative: number[];
    started_cumulative: number[];
    shipped_total: number;
    started_total: number;
    shipped_without_rule_name: number;
  };
}

export interface ComputeQualityStatsOptions {
  project: Pick<Project, 'id' | 'cwd' | 'gitHost'>;
  months: number;
  now: Date;
  dataDir?: string;
}

export async function computeQualityStats(
  db: BetterSqlite3.Database,
  opts: ComputeQualityStatsOptions,
): Promise<QualityStats> {
  const { project, now } = opts;
  const buckets = buildStatBuckets('month', opts.months, now);

  const history = await resolveDefaultBranchHistory(project, opts.dataDir);
  let walk: GitWalk | null = null;
  if (history) {
    try {
      walk = await cachedWalk(project.id, history);
    } catch {
      walk = null;
    }
  }
  const defaultBranch = history?.defaultBranch ?? null;

  const prRowCount = (
    db.prepare('SELECT COUNT(*) AS n FROM pull_requests WHERE project_id = ?').get(project.id) as {
      n: number;
    }
  ).n;

  let mergedSource: MergedPrSource = 'none';
  let mergedTimesMs: number[] = [];
  if (prRowCount > 0) {
    mergedSource = 'native_prs';
    const rows = (
      defaultBranch
        ? db
            .prepare(
              `SELECT merged_at FROM pull_requests
                WHERE project_id = ? AND status = 'merged' AND merged_at IS NOT NULL
                  AND base_branch = ?`,
            )
            .all(project.id, defaultBranch)
        : db
            .prepare(
              `SELECT merged_at FROM pull_requests
                WHERE project_id = ? AND status = 'merged' AND merged_at IS NOT NULL`,
            )
            .all(project.id)
    ) as Array<{ merged_at: number }>;
    mergedTimesMs = rows.map((r) => r.merged_at);
  } else if (walk) {
    mergedSource = 'merge_commits';
    mergedTimesMs = walk.mergeTimes.map((s) => s * 1000);
  }

  const reverts = countByMonth(
    buckets,
    (walk?.revertTimes ?? []).map((s) => s * 1000),
  );
  const mergedPrs = countByMonth(buckets, mergedTimesMs);
  // Without history there is no evidence about reverts, so no rate either.
  const revertRate = buckets.map((_, i) =>
    walk && mergedPrs[i] > 0 ? reverts[i] / mergedPrs[i] : null,
  );

  const checks = db
    .prepare(
      // A check the Hub proposed counts from when a person approved it.
      `SELECT status, COALESCE(approved_at, created_at) AS created_at, shipped_at, rule_name
         FROM correction_checks WHERE project_id = ? AND status IN ('started', 'shipped')`,
    )
    .all(project.id) as Array<{
    status: string;
    created_at: number;
    shipped_at: number | null;
    rule_name: string | null;
  }>;
  const shipped = checks.filter((c) => c.status === 'shipped');
  const shippedTimes = shipped.map((c) => c.shipped_at ?? c.created_at);
  const startedTimes = checks.map((c) => c.created_at);

  return {
    buckets,
    reverts: {
      default_branch: defaultBranch,
      history_available: walk !== null,
      merged_source: mergedSource,
      reverts,
      merged_prs: mergedPrs,
      revert_rate: revertRate,
      total_reverts: reverts.reduce((a, b) => a + b, 0),
      total_merged_prs: mergedPrs.reduce((a, b) => a + b, 0),
    },
    corrections: {
      shipped_cumulative: cumulativeByMonth(buckets, shippedTimes),
      started_cumulative: cumulativeByMonth(buckets, startedTimes),
      shipped_total: shipped.length,
      started_total: checks.length,
      shipped_without_rule_name: shipped.filter((c) => !c.rule_name?.trim()).length,
    },
  };
}
