/**
 * Which commit a production app is built from: always one on the project's default branch.
 *
 * The branch and its commits are read where they are authoritative: the bare repository
 * for a project hosted on Agent Hub, otherwise the remote itself, asked each time. The
 * project's checkout is never asked. It can have any branch out, and commits nobody has
 * pushed.
 */
import config from '../config.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import { execGit } from '../git-exec.js';
import {
  lsRemoteDefaultHead,
  originGitEnv,
  resolveProjectOriginUrl,
  syncOriginMirror,
} from '../git-host/origin-mirror.js';
import {
  gitHostRepoPath,
  hostedRepoDefaultBranch,
  hostedRepoExists,
} from '../git-host/repo-store.js';
import type { Project } from '../types.js';

/** Building again would end the same way. */
export class CannotBuildError extends Error {}

const NO_DEFAULT_BRANCH =
  'The default branch of the project cannot be determined, and only that goes to production.';

/** The exit code of a git that ran to its end. Null when it did not. */
const exitCode = (err: unknown): number | null => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : null;
};

/** What git said, without its command line and without credentials of an address in it. */
function gitFailure(err: unknown): string {
  const { stderr, message } = err as { stderr?: unknown; message?: string };
  const text = (typeof stderr === 'string' && stderr.trim()) || message || String(err);
  return text.replace(/:\/\/[^/\s]+@/g, '://***@');
}

/** A bare repository that has the default branch as its remote has it now. */
async function defaultBranchRepo(project: Project): Promise<{ repo: string; branch: string }> {
  if (project.gitHost === 'agenthub') {
    const branch = hostedRepoExists(project.id) ? await hostedRepoDefaultBranch(project.id) : null;
    if (!branch) throw new CannotBuildError(NO_DEFAULT_BRANCH);
    return { repo: gitHostRepoPath(project.id), branch };
  }
  const url = await resolveProjectOriginUrl(project);
  if (!url) throw new CannotBuildError(`${NO_DEFAULT_BRANCH} It has no remote repository.`);
  try {
    const env = await originGitEnv(project);
    const head = await lsRemoteDefaultHead(url, env);
    if (!head) throw new CannotBuildError(NO_DEFAULT_BRANCH);
    const repo = await syncOriginMirror({
      ...{ projectId: project.id, dataDir: config.dataDir, url, env },
      ...{ branch: head.branch, headSha: head.sha },
    });
    return { repo, branch: head.branch };
  } catch (err) {
    if (err instanceof CannotBuildError) throw err;
    throw new Error(
      `The default branch could not be read from the project's repository: ${gitFailure(err)}`,
    );
  }
}

/**
 * The commit `ref` names, or the head of the default branch when it is null. Throws
 * {@link CannotBuildError} for one that is not on the default branch, whoever asks.
 */
export async function resolveProductionCommit(
  project: Project,
  ref: string | null,
): Promise<{ repo: string; sha: string }> {
  const { repo, branch } = await defaultBranchRepo(project);
  const git = async (...args: string[]): Promise<string> =>
    (await execGit(['-C', repo, ...args], { timeout: 60_000 })).stdout.trim();
  const commitOf = async (name: string): Promise<string | null> => {
    try {
      return await git('rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`);
    } catch (err) {
      if (exitCode(err) === null) throw err;
      return null;
    }
  };
  const head = await commitOf(`refs/heads/${branch}`);
  if (!head) throw new CannotBuildError(NO_DEFAULT_BRANCH);
  if (ref === null) return { repo, sha: head };
  const elsewhere = (): never => {
    const name = /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 12) : JSON.stringify(ref);
    throw new CannotBuildError(
      `Commit ${name} is not on the default branch (${branch}), and only that goes to production.`,
    );
  };
  const sha = await commitOf(ref);
  if (!sha) return elsewhere();
  try {
    await git('merge-base', '--is-ancestor', sha, head);
  } catch (err) {
    if (exitCode(err) === 1) return elsewhere();
    throw err;
  }
  return { repo, sha };
}

/** A checkout of that commit. The caller removes `worktreePath`. */
export async function checkOutForProduction(
  project: Project,
  ref: string | null,
): Promise<{ worktreePath: string; sha: string }> {
  const { repo, sha } = await resolveProductionCommit(project, ref);
  const { worktreePath } = await prepareDeploymentCheckout({ project, ref: sha, sourcePath: repo });
  return { worktreePath, sha };
}
