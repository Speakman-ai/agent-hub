/**
 * The diff an on-demand review reads: the session's current changes against
 * the base branch, uncommitted work included.
 *
 * The working tree is written as a tree through a throwaway index (a copy of
 * the real one, so git only hashes changed files), then wrapped in a commit
 * object that no ref points at. Staged, unstaged and untracked files are in
 * it; ignored files are not. The real index, HEAD, branches and stash are
 * never written. The snapshot commit lets the editor read the file as the
 * reviewer saw it and map finding lines onto the file now; git's gc drops it
 * on its own schedule.
 *
 * The base is the merge base of the snapshot with the base branch, so commits
 * that landed on the base after the session branched are not shown reversed.
 * The base branch is fetched from `origin` into its remote-tracking ref only;
 * no local branch moves. When the fetch fails the last fetched copy is used,
 * and when there is no remote copy the local branch, each with a note.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ReviewDiffPayload } from '../../shared/utils/desktopRunnerProtocol.js';
import { collectDiffBetween, defaultRunGit } from '../finalize/reviewer-dispatch.js';

type RunGit = typeof defaultRunGit;

/** git's empty tree: the base of a folder whose base branch and HEAD are both missing. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const FETCH_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 120_000;

const SNAPSHOT_IDENTITY: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'Agent Hub',
  GIT_AUTHOR_EMAIL: 'agent-hub@localhost',
  GIT_COMMITTER_NAME: 'Agent Hub',
  GIT_COMMITTER_EMAIL: 'agent-hub@localhost',
};

/** Options that keep a throwaway index from leaning on the real one or on daemons. */
const SAFE_CONFIG = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.ignoreStat=false',
  '-c',
  'core.splitIndex=false',
];

export interface WorkingTreeReviewDiff extends ReviewDiffPayload {
  /** True when there is nothing to review: no file differs from the base. */
  noChanges: boolean;
}

export class WorkingTreeDiffError extends Error {
  constructor(
    readonly code: 'not_git' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'WorkingTreeDiffError';
  }
}

function errText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown } | null;
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  if (stderr) return stderr.split('\n')[0];
  return typeof e?.message === 'string' ? e.message.split('\n')[0] : String(err);
}

async function tryText(run: () => Promise<{ stdout: string }>): Promise<string | null> {
  try {
    const out = (await run()).stdout.trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Write the working tree as a commit object through a throwaway index.
 * Exported for tests.
 */
export async function snapshotWorkingTree(
  folder: string,
  runGit: RunGit = defaultRunGit,
): Promise<{ commit: string; head: string | null }> {
  const base = { cwd: folder, timeoutMs: GIT_TIMEOUT_MS };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-hub-review-'));
  const index = path.join(tmp, 'index');
  try {
    const realIndex = path.resolve(
      folder,
      (await runGit(['rev-parse', '--git-path', 'index'], base)).stdout.trim(),
    );
    // Keep the real index's timestamps on the copy: git treats an entry whose
    // file changed in the same second as the index was written as possibly
    // dirty and rehashes it, but only when the index mtime says so. A copy
    // stamped now would make such a same-size edit look clean and leave it out.
    try {
      const st = await fsp.stat(realIndex);
      await fsp.copyFile(realIndex, index);
      await fsp.utimes(index, st.atime, st.mtime);
    } catch {
      // No index yet (a repository with nothing added): git starts from empty.
    }
    const env = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_OPTIONAL_LOCKS: '0',
      ...SNAPSHOT_IDENTITY,
    };
    const top = (await runGit(['rev-parse', '--show-toplevel'], base)).stdout.trim() || folder;
    // The copy is only a stat cache: entries flagged assume-unchanged or
    // skip-worktree would keep their indexed blob, so clear those in the copy.
    const listed = (
      await runGit([...SAFE_CONFIG, 'ls-files', '-v', '-z'], {
        cwd: top,
        env,
        timeoutMs: GIT_TIMEOUT_MS,
      })
    ).stdout;
    const assumed: string[] = [];
    const skipped: string[] = [];
    for (const record of listed.split('\0')) {
      const tag = record[0];
      if (!tag || record[1] !== ' ') continue;
      if (tag !== tag.toUpperCase()) assumed.push(record.slice(2));
      if (tag === 'S' || tag === 's') skipped.push(record.slice(2));
    }
    for (const [flag, paths] of [
      ['--no-assume-unchanged', assumed],
      ['--no-skip-worktree', skipped],
    ] as const) {
      for (const p of paths) {
        await runGit([...SAFE_CONFIG, 'update-index', flag, '--', p], {
          cwd: top,
          env,
          timeoutMs: GIT_TIMEOUT_MS,
        });
      }
    }
    await runGit([...SAFE_CONFIG, 'add', '--all', '--', '.'], {
      cwd: top,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
    });
    const tree = (
      await runGit([...SAFE_CONFIG, 'write-tree'], { cwd: top, env, timeoutMs: GIT_TIMEOUT_MS })
    ).stdout.trim();
    const head = await tryText(() =>
      runGit(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], base),
    );
    const commit = (
      await runGit(
        [
          'commit-tree',
          tree,
          ...(head ? ['-p', head] : []),
          '-m',
          'Agent Hub on-demand review snapshot',
        ],
        { cwd: top, env, timeoutMs: GIT_TIMEOUT_MS },
      )
    ).stdout.trim();
    return { commit, head };
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

/** The base ref to compare against, refreshed from `origin` when there is one. */
async function resolveBase(
  folder: string,
  baseBranch: string,
  runGit: RunGit,
  fetch: boolean,
): Promise<{ ref: string | null; note: string | null }> {
  const opts = { cwd: folder, timeoutMs: FETCH_TIMEOUT_MS };
  const hasOrigin = (await tryText(() => runGit(['remote', 'get-url', 'origin'], opts))) !== null;
  let note: string | null = null;
  if (hasOrigin && fetch) {
    try {
      await runGit(
        [
          'fetch',
          '--quiet',
          '--no-tags',
          'origin',
          `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
        ],
        opts,
      );
    } catch (err) {
      note = `Could not fetch ${baseBranch} from origin (${errText(err)}), so the changes are compared with the last fetched copy.`;
    }
  }
  const verify = (ref: string) =>
    tryText(() => runGit(['rev-parse', '--verify', '-q', `${ref}^{commit}`], opts));
  if (hasOrigin && (await verify(`refs/remotes/origin/${baseBranch}`))) {
    return { ref: `refs/remotes/origin/${baseBranch}`, note };
  }
  if (await verify(`refs/heads/${baseBranch}`)) {
    return {
      ref: `refs/heads/${baseBranch}`,
      note: hasOrigin
        ? `origin has no ${baseBranch}, so the changes are compared with the local ${baseBranch}.`
        : note,
    };
  }
  return {
    ref: null,
    note: `There is no ${baseBranch} branch here, so only the changes since the last commit are reviewed.`,
  };
}

/**
 * The current changes of the folder against `baseBranch`. Throws
 * {@link WorkingTreeDiffError} when the folder is not a git repository.
 */
export async function collectWorkingTreeReviewDiff(
  args: { folder: string; baseBranch: string; fetch?: boolean },
  runGit: RunGit = defaultRunGit,
): Promise<WorkingTreeReviewDiff> {
  const { folder, baseBranch } = args;
  const inside = await tryText(() =>
    runGit(['rev-parse', '--is-inside-work-tree'], { cwd: folder, timeoutMs: GIT_TIMEOUT_MS }),
  );
  if (inside !== 'true') {
    throw new WorkingTreeDiffError(
      'not_git',
      'This folder is not a git repository, so there is no base to compare the changes with.',
    );
  }
  const { ref, note } = await resolveBase(folder, baseBranch, runGit, args.fetch !== false);
  let snapshot: { commit: string; head: string | null };
  try {
    snapshot = await snapshotWorkingTree(folder, runGit);
  } catch (err) {
    throw new WorkingTreeDiffError('failed', `Could not read the working tree: ${errText(err)}`);
  }
  const opts = { cwd: folder, timeoutMs: GIT_TIMEOUT_MS };
  let baseSha: string;
  if (ref) {
    baseSha =
      (await tryText(() => runGit(['merge-base', ref, snapshot.commit], opts))) ??
      (await runGit(['rev-parse', ref], opts)).stdout.trim();
  } else {
    baseSha = snapshot.head ?? EMPTY_TREE_SHA;
  }
  const inputs = await collectDiffBetween({
    cwd: folder,
    runGit,
    baseSha,
    headSha: snapshot.commit,
  });
  const noChanges =
    !inputs.fileListUnavailable && inputs.changedFiles.length === 0 && !inputs.unifiedDiff.trim();
  return {
    baseSha,
    headSha: snapshot.commit,
    changedFiles: inputs.changedFiles,
    unifiedDiff: inputs.unifiedDiff,
    omittedFileCount: inputs.omittedFileCount ?? 0,
    omittedFiles: inputs.omittedFiles ?? [],
    severedPatch: !!inputs.severedPatch,
    diffDegraded: !!inputs.diffDegraded,
    fileListUnavailable: !!inputs.fileListUnavailable,
    ...(note ? { baseNote: note } : {}),
    noChanges,
  };
}
