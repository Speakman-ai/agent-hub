/**
 * The machine side of Finalize's git steps for a desktop-run session.
 *
 * `status` reads the session worktree: branch, head, and tracked files with
 * uncommitted changes. `rebase` fetches the base branch from `origin` and
 * rebases the session branch onto it. It refuses a dirty worktree, a
 * detached HEAD or a rebase already in progress instead of stashing or
 * resetting, and on a conflict or any other rebase failure it runs
 * `git rebase --abort`, so the user's branch and files are left exactly as
 * they were. The Hub then asks the session agent to resolve the conflict.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  FinalizeGitErrorCode,
  FinalizeGitOp,
  FinalizeGitState,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { defaultRunGit } from '../finalize/reviewer-dispatch.js';
import { gitFailureReason } from './local-worktree.js';
import { overlapOf } from '../changed-path-overlap.js';

const GIT_TIMEOUT_MS = 60_000;
const REBASE_TIMEOUT_MS = 5 * 60_000;
const MAX_LISTED_FILES = 200;

type RunGit = typeof defaultRunGit;

export class LocalFinalizeGitError extends Error {
  constructor(
    readonly code: FinalizeGitErrorCode,
    message: string,
    readonly state?: FinalizeGitState,
  ) {
    super(message);
    this.name = 'LocalFinalizeGitError';
  }
}

/** Never opens an editor or a credential prompt; the step runs unattended. */
const UNATTENDED_ENV: NodeJS.ProcessEnv = {
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_TERMINAL_PROMPT: '0',
};

function lines(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);
}

async function readState(folder: string, runGit: RunGit, env: NodeJS.ProcessEnv) {
  const opts = { cwd: folder, timeoutMs: GIT_TIMEOUT_MS, env };
  let branch: string | null = null;
  try {
    branch = (await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], opts)).stdout.trim();
  } catch {
    branch = null;
  }
  // Read the commit from the branch's own ref so branch and commit are a pair
  // even if the checkout moves between the two reads.
  const head = (
    await runGit(['rev-parse', '--verify', branch ? `refs/heads/${branch}` : 'HEAD'], opts)
  ).stdout.trim();
  const porcelain = (await runGit(['status', '--porcelain', '--untracked-files=no'], opts)).stdout;
  const dirtyFiles = lines(porcelain)
    .map((l) => l.slice(3))
    .slice(0, MAX_LISTED_FILES);
  return { branch: branch || null, headSha: head, dirtyFiles } satisfies FinalizeGitState;
}

async function rebaseInProgress(
  folder: string,
  runGit: RunGit,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  for (const marker of ['rebase-merge', 'rebase-apply']) {
    const out = await runGit(['rev-parse', '--git-path', marker], {
      cwd: folder,
      timeoutMs: GIT_TIMEOUT_MS,
      env,
    });
    const p = out.stdout.trim();
    if (p && existsSync(path.resolve(folder, p))) return true;
  }
  return false;
}

/**
 * Best effort: paths the branch changed (committed, uncommitted, untracked)
 * that the base also changed since the fork. Undefined when the base cannot
 * be read, so the caller treats overlap as unknown.
 */
async function overlapWithBase(
  folder: string,
  baseBranch: string,
  runGit: RunGit,
  env: NodeJS.ProcessEnv,
): Promise<string[] | undefined> {
  const opts = { cwd: folder, timeoutMs: GIT_TIMEOUT_MS, env };
  const upstream = `refs/remotes/origin/${baseBranch}`;
  try {
    await runGit(['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:${upstream}`], opts);
    const mergeBase = (await runGit(['merge-base', 'HEAD', upstream], opts)).stdout.trim();
    const base = lines((await runGit(['diff', '--name-only', mergeBase, upstream], opts)).stdout);
    const branch = [
      ...lines((await runGit(['diff', '--name-only', mergeBase], opts)).stdout),
      ...lines((await runGit(['ls-files', '--others', '--exclude-standard'], opts)).stdout),
    ];
    return overlapOf(base, branch).slice(0, MAX_LISTED_FILES);
  } catch {
    return undefined;
  }
}

export async function runLocalFinalizeGit(
  args: {
    folder: string;
    op: FinalizeGitOp;
    baseBranch: string;
    /** Refuse (`wrong_branch`) unless this branch is checked out. */
    expectedBranch?: string | null;
    /** On a refused dirty rebase, also report the changed path lists. */
    changedFiles?: boolean;
  },
  runGit: RunGit = defaultRunGit,
): Promise<FinalizeGitState> {
  const { folder, op, baseBranch } = args;
  const env = { ...process.env, ...UNATTENDED_ENV };
  if (await rebaseInProgress(folder, runGit, env)) {
    throw new LocalFinalizeGitError(
      'rebase_in_progress',
      'A rebase is already in progress in the session worktree. Finish or abort it, then start Finalize again.',
    );
  }
  const state = await readState(folder, runGit, env);
  // Checked before anything is changed: the user may have switched branches
  // since Finalize started, and a rebase must never rewrite another branch.
  if (args.expectedBranch && state.branch !== args.expectedBranch) {
    throw new LocalFinalizeGitError(
      'wrong_branch',
      `The session worktree is on ${state.branch ? `\`${state.branch}\`` : 'a detached HEAD'}, not the session branch \`${args.expectedBranch}\` Finalize started on. Switch back, then start Finalize again.`,
      state,
    );
  }
  if (op === 'status') return state;

  if (!state.branch) {
    throw new LocalFinalizeGitError(
      'failed',
      'The session worktree is on a detached HEAD, so there is no branch to rebase.',
      state,
    );
  }
  if (state.dirtyFiles.length > 0) {
    const overlapFiles = args.changedFiles
      ? await overlapWithBase(folder, baseBranch, runGit, env)
      : undefined;
    throw new LocalFinalizeGitError(
      'dirty',
      'The session worktree has uncommitted changes. Commit or revert them, then start Finalize again.',
      overlapFiles ? { ...state, overlapFiles } : state,
    );
  }
  const opts = { cwd: folder, timeoutMs: GIT_TIMEOUT_MS, env };
  try {
    await runGit(
      ['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
      opts,
    );
  } catch (err) {
    throw new LocalFinalizeGitError(
      'fetch_failed',
      `Could not fetch ${baseBranch} from origin: ${gitFailureReason(err, 'git fetch failed')}.`,
      state,
    );
  }
  const upstream = `refs/remotes/origin/${baseBranch}`;
  try {
    await runGit(['merge-base', '--is-ancestor', upstream, 'HEAD'], opts);
    return { ...state, rebase: 'up_to_date' };
  } catch {
    // Not an ancestor: the base moved, so rebase.
  }
  try {
    await runGit(['rebase', upstream], { ...opts, timeoutMs: REBASE_TIMEOUT_MS });
  } catch (err) {
    let conflictFiles: string[] = [];
    try {
      conflictFiles = lines(
        (await runGit(['diff', '--name-only', '--diff-filter=U'], opts)).stdout,
      ).slice(0, MAX_LISTED_FILES);
    } catch {
      conflictFiles = [];
    }
    try {
      if (await rebaseInProgress(folder, runGit, env)) await runGit(['rebase', '--abort'], opts);
    } catch (abortErr) {
      throw new LocalFinalizeGitError(
        'failed',
        `The rebase onto ${baseBranch} failed and could not be aborted: ${gitFailureReason(abortErr)}. Run git rebase --abort in the session worktree.`,
      );
    }
    const after = await readState(folder, runGit, env);
    if (conflictFiles.length > 0) {
      return { ...after, rebase: 'conflict', conflictFiles };
    }
    throw new LocalFinalizeGitError(
      'failed',
      `The rebase onto ${baseBranch} failed (${gitFailureReason(err, 'git rebase failed')}) and was aborted.`,
      after,
    );
  }
  return { ...(await readState(folder, runGit, env)), rebase: 'rebased' };
}
