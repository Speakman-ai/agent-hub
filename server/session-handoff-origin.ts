/**
 * Where a handed-off branch must already be before a Hub session takes it:
 * the project's hosted bare repo, or GitHub for a project the Hub does not
 * host. Both hand-offs use these checks: a local session handed to a new
 * cloud session, and a desktop-run session adopted in place.
 */
import config from './config.js';
import { git, revParse } from './native-pr/git-read.js';
import { bareRepoPath } from './native-pr/host.js';
import { hostedRepoDefaultBranch } from './git-host/repo-store.js';
import { resolveOrgOwnerGithubToken, resolveUserGithubToken } from './auto-git.js';
import { openGithubHandoffRepo } from './github-handoff-branch.js';

/** Where a handed-off branch must already be: the hosted bare repo or GitHub. */
export interface BranchOrigin {
  /** Shown in messages: "this Hub's repo" or "GitHub (owner/repo)". */
  where: string;
  defaultBranch: string;
  branchSha(branch: string): Promise<string | null>;
  aheadBy(base: string, sha: string): Promise<number>;
}

export async function hostedOrigin(projectId: string): Promise<BranchOrigin> {
  const repoPath = bareRepoPath(projectId);
  return {
    where: "this Hub's repo",
    defaultBranch: (await hostedRepoDefaultBranch(projectId)) || 'main',
    branchSha: (branch) => revParse(repoPath, `refs/heads/${branch}`),
    aheadBy: async (base, sha) =>
      Number((await git(repoPath, ['rev-list', '--count', `refs/heads/${base}..${sha}`])).trim()),
  };
}

/** GitHub read with the caller's own GitHub token first, then an org Owner's with access. */
export async function githubOrigin(repo: string, userId: string): Promise<BranchOrigin> {
  const gh = await openGithubHandoffRepo({
    repo,
    tokens: [
      () => resolveUserGithubToken(userId, config),
      () => resolveOrgOwnerGithubToken(config, repo),
    ],
  });
  return {
    where: `GitHub (${repo})`,
    defaultBranch: gh.defaultBranch,
    branchSha: (branch) => gh.branchSha(branch),
    aheadBy: (base, sha) => gh.aheadBy(base, sha),
  };
}

/**
 * The same refusals for every origin: the default branch, a branch that is
 * missing or not at `headSha`, a missing base, and a branch with nothing to
 * finalize.
 */
export async function checkPushedBranch(
  origin: BranchOrigin,
  input: { branch: string; headSha: string; baseBranch: string | null },
): Promise<
  | { defaultBranch: string; baseBranch: string }
  | { status: number; error: string; message?: string }
> {
  const { branch, headSha } = input;
  const { defaultBranch, where } = origin;
  if (branch === defaultBranch) {
    return {
      status: 422,
      error: 'default_branch',
      message: `"${branch}" is the default branch. Hand off a feature branch instead.`,
    };
  }
  const branchSha = await origin.branchSha(branch);
  if (!branchSha) {
    return {
      status: 404,
      error: 'branch_not_found',
      message: `Branch "${branch}" is not on ${where}. Push it first.`,
    };
  }
  if (branchSha !== headSha) {
    return {
      status: 409,
      error: 'head_mismatch',
      message: `Branch "${branch}" is at ${branchSha.slice(0, 12)}, not ${headSha.slice(0, 12)}. Push again, then retry.`,
    };
  }
  const baseBranch = input.baseBranch || defaultBranch;
  if (baseBranch === branch) {
    return {
      status: 422,
      error: 'base_is_branch',
      message: 'The base branch is the branch itself.',
    };
  }
  if (!(await origin.branchSha(baseBranch))) {
    return {
      status: 404,
      error: 'base_not_found',
      message: `Base branch "${baseBranch}" is not on ${where}.`,
    };
  }
  const ahead = await origin.aheadBy(baseBranch, branchSha);
  if (!(ahead > 0)) {
    return {
      status: 422,
      error: 'empty_branch',
      message: `Branch "${branch}" has no commits ahead of "${baseBranch}", so there is nothing to finalize.`,
    };
  }
  return { defaultBranch, baseBranch };
}
