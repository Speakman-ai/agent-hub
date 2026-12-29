/**
 * Merges of github.com pull requests that Agent Hub observed, kept so other
 * features can tell whether a session's PR merged and when.
 *
 * Hub-hosted repos already have this in `pull_requests`; github.com PRs leave
 * no local row, and inbound GitHub webhooks are gone, so the only merges the
 * Hub sees are the ones it performs (Finalize auto-merge, auto-git, the PR
 * page). All of them go through `handleGithubCardOnMerge`, which records the
 * merge here. A kanban card's column is never merge evidence: a person can
 * drag a card to Done before anything merged.
 */
import { currentDbHandle, getDb, withDbHandle } from './db.js';

/** Record one observed merge. The first observation's time wins. Never throws. */
export function recordGithubPrMerge(args: {
  projectId: string;
  prUrl: string;
  prNumber?: number | null;
  headRef?: string | null;
  mergedAt?: number;
}): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO github_pr_merges (project_id, pr_url, pr_number, head_ref, merged_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, pr_url) DO UPDATE SET
           head_ref = COALESCE(github_pr_merges.head_ref, excluded.head_ref),
           pr_number = COALESCE(github_pr_merges.pr_number, excluded.pr_number)`,
      )
      .run(
        args.projectId,
        args.prUrl,
        args.prNumber ?? null,
        args.headRef ?? null,
        args.mergedAt ?? Date.now(),
      );
  } catch (err) {
    console.warn(
      `[github-pr] recording merge failed for ${args.prUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * When a session's github.com PR merged, or null. The PR is the session's when
 * its head branch is the session branch, or the Hub opened it for the session
 * (`pr_creation_logs`).
 */
export function githubMergedAtForSession(
  projectId: string,
  sessionId: string,
  branch: string | null,
): number | null {
  const row = getDb()
    .prepare(
      `SELECT MAX(merged_at) AS merged_at FROM github_pr_merges
        WHERE project_id = ?
          AND ((? IS NOT NULL AND head_ref = ?)
            OR pr_url IN (SELECT pr_url FROM pr_creation_logs
                           WHERE project_id = ? AND session_id = ?))`,
    )
    .get(projectId, branch, branch, projectId, sessionId) as { merged_at: number | null };
  return row?.merged_at ?? null;
}

/** How often one branch is asked of GitHub at most. */
export const GITHUB_MERGE_RECONCILE_MS = 2 * 60_000;
const lastReconciled = new Map<string, number>();

interface GithubPullListItem {
  number?: number;
  html_url?: string;
  merged_at?: string | null;
  head?: { ref?: string };
}

/**
 * Ask GitHub whether a branch's PR merged and record any merge found, so
 * merges the Hub never observed (done on github.com, or before the Hub kept
 * this table) still count. Lists closed PRs with `head=<owner>:<branch>`
 * (REST "List pull requests"). Throttled per branch; never throws. Returns
 * the number of merges recorded.
 */
export async function reconcileGithubMergesForBranch(args: {
  projectId: string;
  githubRepo: string | null | undefined;
  branch: string | null | undefined;
  resolveToken: (githubRepo: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<number> {
  const repo = args.githubRepo?.trim();
  const branch = args.branch?.trim();
  if (!repo || !branch || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return 0;
  const key = `${args.projectId}:${branch}`;
  const now = args.now ?? Date.now();
  const last = lastReconciled.get(key);
  if (last !== undefined && now - last < GITHUB_MERGE_RECONCILE_MS) return 0;
  lastReconciled.set(key, now);
  // The active org can change while GitHub answers.
  const org = currentDbHandle();
  try {
    const token = await args.resolveToken(repo);
    if (!token) return 0;
    const { githubUserApiRequest } = await import('./github-oauth.js');
    const owner = repo.split('/')[0];
    const pulls = await githubUserApiRequest<GithubPullListItem[]>({
      accessToken: token,
      endpoint: `/repos/${repo}/pulls?state=closed&per_page=20&head=${encodeURIComponent(`${owner}:${branch}`)}`,
      fetchImpl: args.fetchImpl,
    });
    let recorded = 0;
    for (const pr of Array.isArray(pulls) ? pulls : []) {
      const mergedAt = pr.merged_at ? Date.parse(pr.merged_at) : NaN;
      if (!pr.html_url || !Number.isFinite(mergedAt)) continue;
      const merge = {
        projectId: args.projectId,
        prUrl: pr.html_url,
        prNumber: pr.number ?? null,
        headRef: pr.head?.ref ?? branch,
        mergedAt,
      };
      withDbHandle(org, () => recordGithubPrMerge(merge));
      recorded += 1;
    }
    return recorded;
  } catch (err) {
    console.warn(
      `[github-pr] merge reconcile failed for ${repo}:${branch}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return 0;
  }
}

/** Test-only: forget throttle state. */
export function __testResetGithubMergeReconcile(): void {
  lastReconciled.clear();
}
