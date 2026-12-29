/**
 * Whether and when a session's work merged. Correction checks, QA setup and the
 * readiness check wait for it.
 */
import { getDb } from './db.js';
import { githubMergedAtForSession, reconcileGithubMergesForBranch } from './github-pr-merges.js';
import type { Project, RouteDeps, SessionRow } from './types.js';

export type SessionMergeDeps = Pick<RouteDeps, 'config'> & {
  /** GitHub token for a repo; defaults to the org owner's (`resolveOrgOwnerGithubToken`). */
  resolveGithubToken?: (githubRepo: string) => Promise<string | null>;
  /** fetch for GitHub calls; tests inject one. */
  githubFetch?: typeof fetch;
};

/**
 * When the session's work merged (epoch ms), or null when it has not.
 *
 * Only a pull request merge counts; a kanban card's column never does, since
 * a person can drag a card to Done before anything merged and a session may
 * have no card at all. Agent Hub-hosted repos (and any branch with a native
 * PR row) are answered by `pull_requests`; github.com PRs by
 * `github_pr_merges` (`github-pr-merges.ts`), which the Hub writes for merges
 * it performs and `reconcileSessionMerge` backfills from GitHub for the rest.
 */
export function sessionMergedAt(
  session: Pick<SessionRow, 'id' | 'worktree_branch'>,
  project: Pick<Project, 'id' | 'gitHost'>,
): number | null {
  const branch = session.worktree_branch || null;
  if (branch) {
    const prs = getDb()
      .prepare(
        `SELECT status, merged_at FROM pull_requests
          WHERE project_id = ? AND head_branch = ?`,
      )
      .all(project.id, branch) as Array<{ status: string; merged_at: number | null }>;
    if (prs.length > 0 || project.gitHost === 'agenthub') {
      const merged = prs
        .filter((p) => p.status === 'merged' && p.merged_at != null)
        .map((p) => p.merged_at as number);
      return merged.length > 0 ? Math.max(...merged) : null;
    }
  } else if (project.gitHost === 'agenthub') {
    return null;
  }
  return githubMergedAtForSession(project.id, session.id, branch);
}

/**
 * For a github.com session not yet known to be merged, ask GitHub (throttled)
 * and record any merge, so a PR merged on github.com, or before the Hub kept
 * merge records, still counts. Hub-hosted repos and branches with native PR
 * rows already have authoritative state. Never throws.
 */
export async function reconcileSessionMerge(
  deps: SessionMergeDeps,
  session: Pick<SessionRow, 'id' | 'worktree_branch'>,
  project: Pick<Project, 'id' | 'gitHost' | 'githubRepo'>,
): Promise<void> {
  if (project.gitHost === 'agenthub' || !session.worktree_branch || !project.githubRepo) return;
  if (sessionMergedAt(session, project) !== null) return;
  const native = getDb()
    .prepare('SELECT 1 FROM pull_requests WHERE project_id = ? AND head_branch = ? LIMIT 1')
    .get(project.id, session.worktree_branch);
  if (native) return;
  await reconcileGithubMergesForBranch({
    projectId: project.id,
    githubRepo: project.githubRepo,
    branch: session.worktree_branch,
    resolveToken: githubTokenResolver(deps),
    fetchImpl: deps.githubFetch,
  });
}

function githubTokenResolver(
  deps: Pick<SessionMergeDeps, 'config' | 'resolveGithubToken'>,
): (repo: string) => Promise<string | null> {
  return (
    deps.resolveGithubToken ??
    (async (repo) => {
      const { resolveOrgOwnerGithubToken } = await import('./auto-git.js');
      return resolveOrgOwnerGithubToken(deps.config ?? {}, repo);
    })
  );
}
