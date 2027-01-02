/**
 * Finalize's push and merge for a project that lives only in the desktop app
 * and whose folder has no remote to push to.
 *
 * Session worktrees of such a project are cloned from the project folder, so
 * their `origin` is that folder. Push means: put the session branch into the
 * folder's repo. Merge Automatically means: merge it into the target branch
 * there (the card's, epic's or session's base, or the repo default). There is
 * no pull request; the run records a `local-branch:<base>...<head>` reference
 * in the place of a PR URL, and the merge reads base and head back from it.
 *
 * Only the base ref moves, by compare-and-swap `update-ref`; no working tree
 * is ever written. A base that is checked out anywhere refuses the merge (see
 * `landLocalBase`), so a person's checkout never ends up behind its branch.
 * The one exception is a merge a person asks for from the app: a base checked
 * out in one clean folder fast-forwards there with `git merge --ff-only`.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { execGit } from '../git-exec.js';
import type { Project } from '../types.js';
import { isLocalOnlyProject } from '../project-mode.js';
import { resolveMergeAuthor } from '../commit-identity.js';
import { mergePullRequest, type LandCheck } from '../native-pr/merge.js';
import { localShipUrl, parseLocalShipUrl } from '../../shared/utils/localShipRef.js';

export {
  LOCAL_SHIP_URL_PREFIX,
  localShipUrl,
  parseLocalShipUrl,
} from '../../shared/utils/localShipRef.js';

const GIT_TIMEOUT_MS = 60_000;
const UNATTENDED_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };

async function runGit(
  cwd: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<string> {
  const { stdout } = await execGit(['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, ...UNATTENDED_ENV, ...extraEnv },
  });
  return stdout;
}

/** A filesystem path from a remote URL (`/abs/path` or `file://`), else null. */
function localRemotePath(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(trimmed).pathname);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : null;
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a).replace(/\/+$/, '') === real(b).replace(/\/+$/, '');
}

/**
 * True when this session ships into the project folder's own repo: a
 * desktop-only project not hosted on Agent Hub, whose worktree's `origin` is
 * the project folder itself. A worktree cloned from a GitHub or other remote
 * keeps the usual push path.
 */
export async function shipsToLocalRepo(project: Project, worktreePath: string): Promise<boolean> {
  if (!isLocalOnlyProject(project) || project.gitHost === 'agenthub' || !project.cwd) return false;
  let origin: string;
  try {
    origin = (await runGit(worktreePath, ['remote', 'get-url', 'origin'])).trim();
  } catch {
    return false;
  }
  const remotePath = localRemotePath(origin);
  return !!remotePath && samePath(remotePath, project.cwd);
}

/**
 * Put the finalized commit into the project folder's repo as the session
 * branch. `headSha` is the commit review and checks passed, never whatever
 * the worktree has moved on to since.
 *
 * The project repo fetches that commit from the worktree's path; nothing is
 * pushed from the worktree. The worktree's git config (its remotes, push
 * URLs, URL rewrites, hooks) is the session's to change, so it must not
 * decide where a reviewed commit goes. The session owns the branch, so a
 * rebased head replaces what an earlier ship left there; a branch someone
 * has checked out in the folder is refused by the fetch.
 */
export async function pushToLocalRepo(args: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  headSha: string;
}): Promise<{ prUrl: string }> {
  const ref = `refs/heads/${args.branch}`;
  await runGit(args.repoPath, [
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    '--force',
    realpathSync(args.worktreePath),
    `${args.headSha}:${ref}`,
  ]);
  const landed = (await runGit(args.repoPath, ['rev-parse', '--verify', ref])).trim();
  if (landed !== args.headSha) {
    throw new Error(
      `${args.branch} in ${args.repoPath} is at ${landed.slice(0, 12)}, not the finalized ${args.headSha.slice(0, 12)}`,
    );
  }
  return { prUrl: localShipUrl(args.baseBranch, args.branch) };
}

/** Paths of every working tree of the repo at `repoPath` (main and linked). */
async function listWorktreePaths(repoPath: string): Promise<string[]> {
  const out = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
  return out
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).trim());
}

interface LockedTree {
  tree: string;
  gitDir: string;
}

/**
 * Run `fn` while holding `index.lock` in every working tree of the repo, or
 * return `busy` without running it. Git takes that lock for every checkout,
 * switch and reset, so while these are held nobody can put a working tree on
 * another branch.
 *
 * This is the only code that takes or drops those locks. Every git command
 * needed to find them runs before the first lock is taken, so taking them is
 * plain exclusive file creates, and whatever was taken is released on every
 * path out: a lock another git command holds, any error, or after `fn`. A
 * tree whose folder is gone cannot check anything out and is skipped; one
 * whose metadata cannot be read, or one added while the locks were taken,
 * refuses.
 */
/**
 * Replace a locked tree's index with `file`, the way git commits a lockfile:
 * the new contents go into the `index.lock` we hold, which is then renamed
 * over `index`. The lock is gone afterwards, so it is not released again.
 */
type InstallIndex = (gitDir: string, file: string) => void;

async function withAllIndexesLocked<T>(
  repoPath: string,
  busy: T,
  fn: (trees: LockedTree[], installIndex: InstallIndex) => Promise<T>,
): Promise<T> {
  let trees: LockedTree[];
  try {
    trees = [];
    for (const tree of await listWorktreePaths(repoPath)) {
      if (!existsSync(tree)) continue;
      trees.push({
        tree,
        gitDir: (await runGit(tree, ['rev-parse', '--absolute-git-dir'])).trim(),
      });
    }
  } catch {
    return busy;
  }
  const held: Array<{ lock: string; fd: number; gitDir: string; installed?: boolean }> = [];
  try {
    for (const { gitDir } of trees) {
      const lock = path.join(gitDir, 'index.lock');
      let fd: number;
      try {
        fd = openSync(lock, 'wx');
      } catch {
        return busy;
      }
      held.push({ lock, fd, gitDir });
    }
    const locked = new Set(trees.map((t) => t.tree));
    const now = (await listWorktreePaths(repoPath)).filter((t) => existsSync(t));
    if (now.some((t) => !locked.has(t))) return busy;
    const installIndex: InstallIndex = (gitDir, file) => {
      const h = held.find((x) => x.gitDir === gitDir && !x.installed);
      if (!h) throw new Error(`no index lock held for ${gitDir}`);
      writeSync(h.fd, readFileSync(file));
      fsyncSync(h.fd);
      closeSync(h.fd);
      renameSync(h.lock, path.join(gitDir, 'index'));
      h.installed = true;
    };
    return await fn(trees, installIndex);
  } finally {
    for (const h of held) {
      if (h.installed) continue;
      try {
        closeSync(h.fd);
      } catch {
        /* already closed */
      }
      rmSync(h.lock, { force: true });
    }
  }
}

/** Files in a working tree's git dir that mean an operation is in progress. */
const UNFINISHED_OPERATION_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'BISECT_LOG',
];

/** Every working tree of the repo that has `branch` checked out. */
async function checkedOutWorktreesFor(repoPath: string, branch: string): Promise<string[]> {
  const out = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
  const found: string[] = [];
  let current: string | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim();
    else if (line.trim() === `branch refs/heads/${branch}` && current) found.push(current);
  }
  return found;
}

/** True when the tree's index holds exactly the tree of commit `sha`. */
async function indexMatches(tree: string, sha: string): Promise<boolean> {
  return runGit(tree, ['diff-index', '--cached', '--quiet', sha]).then(
    () => true,
    () => false,
  );
}

/**
 * Move the base branch to the merged commit. Only the ref moves; no working
 * tree is ever written, so there is never a person's checkout to update or
 * restore.
 *
 *  1. With every working tree's index locked (no checkout or switch can
 *     land), a base that is checked out anywhere refuses the merge: moving it
 *     under a checkout would leave that checkout's files behind its branch.
 *  2. The ref moves by compare-and-swap, so no other branch can advance.
 *  3. Once moved, the ref is never moved back. Git has no lock that covers
 *     adding a worktree, so a checkout of the base can appear at any moment,
 *     on the old commit or the new one; moving the ref again would leave
 *     whichever one saw the move behind. The trees are listed once more and
 *     a checkout that took the old commit while the ref moved (its index
 *     holds neither the merge nor nothing yet) is reported to `onStale`, so
 *     the person can bring it level with `git read-tree -m -u <old> HEAD`. Nothing here
 *     writes to it.
 */
async function landLocalBase(args: {
  repoPath: string;
  baseBranch: string;
  baseSha: string;
  mergedSha: string;
  whileLocked?: () => void;
  beforeRefMove?: () => void;
  onStale: (trees: string[]) => void;
  fastForwardCheckout?: boolean;
}): Promise<string | null> {
  const { repoPath, baseBranch, baseSha, mergedSha } = args;
  const baseRef = `refs/heads/${baseBranch}`;
  const busy = `A working tree of ${repoPath} is busy with another git command, so ${baseBranch} was not moved. Merge again.`;
  return withAllIndexesLocked<string | null>(repoPath, busy, async (trees, installIndex) => {
    args.whileLocked?.();
    const checkedOut = await checkedOutWorktreesFor(repoPath, baseBranch);
    if (checkedOut.length === 1 && args.fastForwardCheckout) {
      const locked = trees.find((t) => samePath(t.tree, checkedOut[0]));
      if (!locked) return busy;
      return landInCheckout(locked, installIndex);
    }
    if (checkedOut.length > 0) {
      return args.fastForwardCheckout
        ? `${baseBranch} is checked out in ${checkedOut.join(', ')}. Leave it checked out in one folder only and merge again.`
        : `${baseBranch} is checked out in ${checkedOut.join(', ')}, and Auto Merge does not change files in a folder you may be working in. Switch that folder to another branch and merge again, or give the epic a target branch.`;
    }
    return landRef();
  });

  /**
   * Fast-forward the one folder that has the base checked out, for a merge a
   * person asked for. Runs entirely under the index locks, so the folder
   * cannot switch branches between the checks and the landing: the new index
   * is built in a scratch file, the files are updated from it, the ref moves
   * by compare-and-swap, and only then is the index committed through the
   * held lock.
   */
  async function landInCheckout(
    locked: LockedTree,
    installIndex: InstallIndex,
  ): Promise<string | null> {
    const { tree, gitDir } = locked;
    const head = (await runGit(tree, ['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim();
    const at = (
      await runGit(tree, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')
    ).trim();
    if (head !== baseRef || at !== baseSha) {
      return `${tree} is no longer on ${baseBranch} at ${baseSha.slice(0, 12)}. Merge again.`;
    }
    // Plumbing has none of porcelain's guards against a half-finished
    // operation: moving HEAD under a pending merge would let the person's
    // next commit finish that merge against the moved branch.
    const pending = UNFINISHED_OPERATION_FILES.filter((f) => existsSync(path.join(gitDir, f)));
    if (pending.length > 0) {
      return `${baseBranch} is checked out in ${tree} with an unfinished git operation (${pending.join(', ')}). Finish or abort it and merge again.`;
    }
    const scratch = mkdtempSync(path.join(os.tmpdir(), 'local-merge-index-'));
    const index = path.join(scratch, 'index');
    const env = { GIT_INDEX_FILE: index };
    try {
      const current = path.join(gitDir, 'index');
      if (existsSync(current)) copyFileSync(current, index);
      else await runGit(tree, ['read-tree', 'HEAD'], env);
      await runGit(tree, ['update-index', '-q', '--refresh'], env).catch(() => '');
      const clean = await runGit(tree, ['diff-index', '--quiet', 'HEAD', '--'], env).then(
        () => true,
        () => false,
      );
      if (!clean) {
        return `${baseBranch} is checked out in ${tree} with uncommitted changes. Commit or stash them and merge again.`;
      }
      try {
        await runGit(tree, ['read-tree', '-m', '-u', baseSha, mergedSha], env);
      } catch (err) {
        const detail = (err as { stderr?: string }).stderr?.trim().split('\n')[0] || String(err);
        return `Could not update the files of ${baseBranch} in ${tree}: ${detail}`;
      }
      args.beforeRefMove?.();
      try {
        await runGit(repoPath, ['update-ref', baseRef, mergedSha, baseSha]);
      } catch {
        // Put the files back: the branch did not move.
        await runGit(tree, ['read-tree', '-m', '-u', mergedSha, baseSha], env).catch(() => '');
        return `${baseBranch} moved while merging, so it was not changed. Merge again.`;
      }
      installIndex(gitDir, index);
      await afterRefMoved();
      return null;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async function landRef(): Promise<string | null> {
    args.beforeRefMove?.();
    await runGit(repoPath, ['update-ref', baseRef, mergedSha, baseSha]);
    await afterRefMoved();
    return null;
  }

  /**
   * Every landing ends here once the ref has moved. Git has no lock that
   * covers adding a worktree, so a checkout of the base can appear at any
   * moment; one that took the old commit while the ref moved (its index
   * holds neither the merge nor nothing yet) is reported to `onStale`.
   */
  async function afterRefMoved(): Promise<void> {
    const stale: string[] = [];
    for (const tree of await checkedOutWorktreesFor(repoPath, baseBranch)) {
      const gitDir = (
        await runGit(tree, ['rev-parse', '--absolute-git-dir']).catch(() => '')
      ).trim();
      if (gitDir && !existsSync(path.join(gitDir, 'index'))) continue;
      if (!(await indexMatches(tree, mergedSha))) stale.push(tree);
    }
    if (stale.length > 0) args.onStale(stale);
  }
}

/** A worktree that checked out the base at its old commit while the ref moved. */
export interface LocalStaleWorktree {
  path: string;
  oldSha: string;
  /** Run in `path` to bring its files level with the moved branch. */
  command: string;
}

export function staleWorktreeCommand(oldSha: string): string {
  return `git read-tree -m -u ${oldSha} HEAD`;
}

export type LocalMergeResult =
  | { merged: true; mergedSha: string; note: string; staleWorktrees: LocalStaleWorktree[] }
  | { merged: false; note: string };

/**
 * Merge a locally shipped branch into its base in the project folder's repo.
 * Squash by default, like the hosted paths.
 */
export async function mergeIntoLocalRepo(args: {
  project: Project;
  shipUrl: string;
  title?: string | null;
  method?: 'squash' | 'merge';
  actor: string;
  /** Owner of the session that wrote the branch, for `Project.commitAsOwner`. */
  ownerUserId?: string | null;
  /** Re-checked right before the base moves; a reason refuses the merge. */
  landGuard?: (land: { headSha: string }) => string | null;
  /** Asked before `landGuard` about the commits about to be merged. */
  landCheck?: LandCheck;
  /** Runs while every working tree's index is locked (tests drive races here). */
  whileLocked?: () => void;
  /** Runs right before the base ref moves (tests drive races here). */
  beforeRefMove?: () => void;
  /**
   * A person asked for this merge: a base checked out in one clean folder
   * fast-forwards there instead of refusing. Automation never sets it.
   */
  fastForwardCheckout?: boolean;
}): Promise<LocalMergeResult> {
  const ref = parseLocalShipUrl(args.shipUrl);
  if (!ref) return { merged: false, note: `not a local branch reference: ${args.shipUrl}` };
  const repoPath = args.project.cwd;
  if (!repoPath) return { merged: false, note: 'the project has no folder' };
  const { baseBranch, headBranch } = ref;
  const baseRef = `refs/heads/${baseBranch}`;
  let stale: string[] = [];
  let baseShaLanded = '';
  const result = await mergePullRequest({
    repoPath,
    baseBranch,
    headBranch,
    prNumber: null,
    prTitle: args.title?.trim() || `Merge ${headBranch}`,
    prBody: '',
    method: args.method ?? 'squash',
    actor: args.actor,
    author: await resolveMergeAuthor(args.project, args.ownerUserId),
    checkLand: args.landCheck,
    ...(args.landGuard ? { beforeLand: args.landGuard } : {}),
    // Cleaned up below, only once the base is confirmed to hold the merge.
    deleteHeadBranch: false,
    landBase: ({ baseSha, mergedSha }) =>
      landLocalBase({
        repoPath,
        baseBranch,
        baseSha,
        mergedSha,
        ...(args.whileLocked ? { whileLocked: args.whileLocked } : {}),
        ...(args.beforeRefMove ? { beforeRefMove: args.beforeRefMove } : {}),
        ...(args.fastForwardCheckout ? { fastForwardCheckout: true } : {}),
        onStale: (trees) => {
          stale = trees;
          baseShaLanded = baseSha;
        },
      }),
  });
  if (!result.ok) {
    return {
      merged: false,
      note: `local merge of ${headBranch} into ${baseBranch} failed (${result.reason}): ${result.detail}`,
    };
  }
  const landed = (
    await runGit(repoPath, ['rev-parse', '--verify', '--quiet', baseRef]).catch(() => '')
  ).trim();
  if (landed !== result.mergedSha) {
    return {
      merged: false,
      note: `local merge of ${headBranch} into ${baseBranch} did not land: ${baseBranch} is at ${landed.slice(0, 12) || 'nothing'}, not ${result.mergedSha.slice(0, 12)}`,
    };
  }
  // `update-ref -d` would also delete a branch someone has checked out,
  // leaving that folder on no branch, so a checked-out one is kept. Existing
  // trees are locked while that is checked; a worktree added onto the branch
  // around the delete is caught by listing again after it, and the branch is
  // put back for it.
  const headRef = `refs/heads/${headBranch}`;
  await withAllIndexesLocked(repoPath, undefined, async () => {
    try {
      if ((await checkedOutWorktreesFor(repoPath, headBranch)).length > 0) return;
      await runGit(repoPath, ['update-ref', '-d', headRef, result.headSha]);
      if ((await checkedOutWorktreesFor(repoPath, headBranch)).length > 0) {
        await runGit(repoPath, ['update-ref', headRef, result.headSha, '']);
      }
    } catch {
      /* the branch moved or came back; leave it */
    }
  });
  const staleWorktrees: LocalStaleWorktree[] = stale.map((tree) => ({
    path: tree,
    oldSha: baseShaLanded,
    command: staleWorktreeCommand(baseShaLanded),
  }));
  return {
    merged: true,
    mergedSha: result.mergedSha,
    staleWorktrees,
    note:
      `merged ${headBranch} into ${baseBranch} in ${repoPath} sha=${result.mergedSha.slice(0, 12)}` +
      (result.messageRedactions.length
        ? `; redacted from the commit message: ${result.messageRedactions.join(', ')}`
        : '') +
      (stale.length
        ? `; ${stale.join(', ')} checked out ${baseBranch} at its old commit while it moved: run \`${staleWorktreeCommand(baseShaLanded)}\` there to bring it level`
        : ''),
  };
}

/** Branches of a local ship reference that no longer exist in the project folder. */
export async function missingLocalShipBranches(
  repoPath: string,
  ref: { baseBranch: string; headBranch: string },
): Promise<string[]> {
  const missing: string[] = [];
  for (const branch of [ref.baseBranch, ref.headBranch]) {
    const sha = await runGit(repoPath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${branch}^{commit}`,
    ]).catch(() => '');
    if (!sha.trim()) missing.push(branch);
  }
  return missing;
}
