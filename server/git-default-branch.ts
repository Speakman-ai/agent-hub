import { execGit } from './git-exec.js';
import type { SessionWorktreeIo } from './session-env/worktree-io.js';

/** Run git and report success separately from output, however git is reached. */
type DefaultBranchGit = (args: string[]) => Promise<{ stdout: string; ok: boolean }>;

/**
 * Resolve the repo's default branch.
 *
 * Order matches `auto-git.ts` (now shared):
 *   1. `origin/HEAD` symbolic ref
 *   2. local `main`
 *   3. local `master`
 *   4. `null` when unknown
 */
async function resolveDefaultBranchVia(git: DefaultBranchGit): Promise<string | null> {
  const symbolic = await git(['symbolic-ref', 'refs/remotes/origin/HEAD']);
  if (symbolic.ok) {
    const ref = symbolic.stdout.trim().replace('refs/remotes/origin/', '');
    if (ref) return ref;
  }
  for (const candidate of ['main', 'master']) {
    if ((await git(['rev-parse', '--verify', candidate])).ok) return candidate;
  }
  return null;
}

/**
 * Resolve the default branch of a checkout at a host path.
 *
 * For a *session* worktree prefer {@link resolveDefaultBranchIn}, which reads
 * through the session's worktree io. This overload is for project checkouts
 * and bare repos.
 */
export async function resolveDefaultBranch(cwd: string): Promise<string | null> {
  return resolveDefaultBranchVia(async (args) => {
    try {
      const { stdout } = await execGit(args, { cwd });
      return { stdout, ok: true };
    } catch {
      return { stdout: '', ok: false };
    }
  });
}

/** Resolve the default branch of a session worktree, wherever it lives. */
export async function resolveDefaultBranchIn(io: SessionWorktreeIo): Promise<string | null> {
  return resolveDefaultBranchVia(async (args) => {
    const { stdout, exitCode } = await io.git(args);
    return { stdout, ok: exitCode === 0 };
  });
}
