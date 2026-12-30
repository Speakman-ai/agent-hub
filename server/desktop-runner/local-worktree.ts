/**
 * The git worktree a desktop-run session works in on the owner's machine.
 *
 * A desktop-run session opens the way a Hub session does: on its own branch
 * (`agent-hub/<agentId>/session-<id>`) cut from an up-to-date default branch
 * (or the session's target branch when the Hub names one),
 * in its own checkout, so the linked folder the user works in is never
 * touched. Unlike Hub sessions, which are shallow clones authenticated with a
 * stored token, this is a `git worktree` of the linked repo: it shares its
 * objects and the user's own remotes and credentials.
 *
 * No branch guard applies here. The user or agent may create or switch
 * branches from the terminal; the Hub is told which branch is checked out.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, type Stats } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { removeSessionTmpDir } from '../session-tmp-dir.js';
import {
  isRunnerWorktreeName,
  runnerWorktreeName,
} from '../../shared/utils/desktopRunnerProtocol.js';

const execFileP = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 60_000;

export interface LocalWorktreeArgs {
  /** The linked folder: the user's own clone of the project repo. */
  repoDir: string;
  /** Parent of every session worktree on this machine. */
  rootDir: string;
  projectId: string;
  agentId: string;
  sessionId: string;
  /**
   * Only reuse a worktree or branch the session already has; never cut a new
   * one. Set for sessions whose CLI conversation already ran in the linked
   * folder, so their resume id keeps matching the folder it was started in.
   */
  reuseOnly?: boolean;
  /**
   * Cut a new branch from `origin/<baseBranch>` (the session's PR target)
   * instead of the default branch. Falls back to the default, with a note,
   * when origin has no such branch.
   */
  baseBranch?: string | null;
  /**
   * The session moved here from the Hub on this branch, which the machine
   * already fetched into the linked repo: open the worktree on it instead of
   * cutting a new branch. Ignored when the repo has no such branch.
   */
  checkoutBranch?: string | null;
  /** Link or install dependencies in a new worktree (not awaited). */
  provisionDependencies?: (repoDir: string, worktreeDir: string) => Promise<void> | void;
  fetchTimeoutMs?: number;
}

export type LocalWorktreeResult =
  | {
      kind: 'worktree';
      path: string;
      branch: string | null;
      created: boolean;
      /** Shown in the session when the branch could not be cut from origin. */
      note: string | null;
    }
  | { kind: 'in-place'; reason: 'not-git' | 'reuse-only' };

function gitEnv(): NodeJS.ProcessEnv {
  // Never wait on a credential or host-key prompt nobody can answer.
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=10',
  };
}

async function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execFileP('git', args, {
    cwd,
    env: gitEnv(),
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.toString().trim();
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

function rawGitError(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown };
  return String(e?.stderr || e?.message || err || '').trim();
}

/**
 * A fixed, path-free reason for a git failure. Git's own messages name local
 * paths (the repo, a file-path remote, the worktree), and this text reaches
 * the Hub, where only folder names may go. The raw output stays in the local
 * log.
 */
export function gitFailureReason(err: unknown, fallback = 'git failed'): string {
  const e = err as { killed?: unknown; signal?: unknown };
  const raw = rawGitError(err);
  if (e?.killed || e?.signal || /timed? ?out/i.test(raw)) return 'it timed out';
  if (
    /authentication|permission denied|could not read (username|password)|terminal prompts disabled|\b403\b/i.test(
      raw,
    )
  ) {
    return 'authentication failed';
  }
  if (
    /could not resolve host|network is unreachable|connection refused|unable to access|could not connect/i.test(
      raw,
    )
  ) {
    return 'the remote is unreachable';
  }
  if (
    /no such remote|does not appear to be a git repository|repository .*not found|not a git repository/i.test(
      raw,
    )
  ) {
    return 'origin is missing or is not a git repository';
  }
  return fallback;
}

function logGitFailure(what: string, err: unknown): void {
  const line =
    rawGitError(err)
      .split('\n')
      .find((l) => l.trim()) ?? '';
  console.warn(`[desktop-runner] ${what}: ${line.slice(0, 500)}`);
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const x = norm(a);
  const y = norm(b);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? x.toLowerCase() === y.toLowerCase()
    : x === y;
}

/**
 * The branch a session moved here on is gone from the linked repo and origin
 * does not have it. The message names no local path, so it can go to the Hub.
 */
export class MovedBranchMissingError extends Error {
  constructor(readonly branch: string) {
    super(
      `The branch ${branch} this session moved here on is not in the linked repo, and origin does not have it. Move the session to Cloud and back to fetch it again, then send your message again.`,
    );
    this.name = 'MovedBranchMissingError';
  }
}

/** Same short id Hub session branches and folders use. */
export function localSessionWorktreeName(sessionId: string): string {
  return runnerWorktreeName(sessionId);
}

export function localSessionBranchName(agentId: string, sessionId: string): string {
  return `agent-hub/${agentId}/${localSessionWorktreeName(sessionId)}`;
}

export function localSessionWorktreePath(
  rootDir: string,
  projectId: string,
  sessionId: string,
): string {
  const safeProject = projectId.replace(/[^A-Za-z0-9._-]/g, '_') || 'project';
  return path.join(rootDir, safeProject, localSessionWorktreeName(sessionId));
}

/** The checked-out branch, or null on a detached HEAD or a broken checkout. */
export async function currentBranch(dir: string): Promise<string | null> {
  try {
    const ref = await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return ref || null;
  } catch {
    return null;
  }
}

export type HandoffReadiness =
  | { kind: 'ready'; branch: string; headSha: string }
  | { kind: 'dirty'; changed: number }
  | { kind: 'detached' };

/**
 * Whether a session folder can be handed to the Hub as it is: every change
 * committed (untracked files count; ignored ones do not) and a branch checked
 * out. Throws when `dir` is not a git checkout.
 */
export async function handoffReadiness(dir: string): Promise<HandoffReadiness> {
  const status = await git(dir, ['status', '--porcelain', '--untracked-files=normal']);
  const changed = status.split('\n').filter((l) => l.trim()).length;
  if (changed > 0) return { kind: 'dirty', changed };
  const branch = await currentBranch(dir);
  if (!branch) return { kind: 'detached' };
  // The commit comes from the branch's own ref, not HEAD, so the pair stays
  // true even if the checkout moves between the two reads.
  const headSha = await git(dir, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  return { kind: 'ready', branch, headSha };
}

/** `dir` is the top of a git checkout (not just somewhere inside one). */
async function isCheckoutRoot(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    return samePath(await git(dir, ['rev-parse', '--show-toplevel']), dir);
  } catch {
    return false;
  }
}

/**
 * The branch origin's HEAD points at, asked of the remote. Needed when
 * `refs/remotes/origin/HEAD` is unset (a repo made with `git init` +
 * `remote add`), where the default may be trunk, develop or anything else.
 */
async function remoteHeadBranch(repoDir: string, timeout: number): Promise<string | null> {
  try {
    const out = await git(repoDir, ['ls-remote', '--symref', 'origin', 'HEAD'], timeout);
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(out);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * The repo's default branch name. Origin's live answer wins whenever origin
 * is reachable: a fetch does not update `refs/remotes/origin/HEAD`, so that
 * cache goes stale when the remote's default changes, and it is unset in a
 * repo made with `git init` + `remote add`. The cache and the usual names
 * are fallbacks for when origin cannot be asked.
 */
async function defaultBranch(
  repoDir: string,
  opts: { askRemote: boolean; timeout: number },
): Promise<string | null> {
  if (opts.askRemote) {
    const name = await remoteHeadBranch(repoDir, opts.timeout);
    if (name) return name;
  }
  try {
    const ref = await git(repoDir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    const name = ref.replace(/^refs\/remotes\/origin\//, '');
    if (name) return name;
  } catch {
    /* unset: fall through to the usual names */
  }
  for (const name of ['main', 'master']) {
    if (await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]))
      return name;
  }
  for (const name of ['main', 'master']) {
    if (await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]))
      return name;
  }
  return null;
}

function provision(args: LocalWorktreeArgs, wtPath: string): void {
  if (!args.provisionDependencies) return;
  // Best effort, in the background: a missing node_modules shows up when the app runs.
  void Promise.resolve()
    .then(() => args.provisionDependencies!(args.repoDir, wtPath))
    .catch(() => {});
}

/**
 * Reuse the session's worktree, or create it: fetch origin, then add a
 * worktree on a new session branch from `origin/<default>`. When the fetch
 * fails (offline, no origin, auth) the branch is cut from the local default
 * branch instead and `note` says so.
 */
export async function ensureLocalSessionWorktree(
  args: LocalWorktreeArgs,
): Promise<LocalWorktreeResult> {
  const { repoDir, sessionId } = args;
  const wtPath = localSessionWorktreePath(args.rootDir, args.projectId, sessionId);
  const branch = localSessionBranchName(args.agentId, sessionId);

  if (await isCheckoutRoot(wtPath)) {
    return {
      kind: 'worktree',
      path: wtPath,
      branch: await currentBranch(wtPath),
      created: false,
      note: null,
    };
  }
  if (!(await isCheckoutRoot(repoDir))) return { kind: 'in-place', reason: 'not-git' };

  await mkdir(path.dirname(wtPath), { recursive: true });
  // A worktree folder deleted by hand leaves a stale registration that blocks re-adding it.
  await gitOk(repoDir, ['worktree', 'prune']);

  // The session moved here on this branch, and its committed work exists
  // nowhere else on this machine: open it, fetch it again from origin when
  // the local copy went missing, or refuse. Never fall back to a new branch,
  // which would run the session without the work it moved with.
  const moved = args.checkoutBranch?.trim() || null;
  if (moved) {
    if (moved.startsWith('-')) throw new MovedBranchMissingError(moved);
    const ref = `refs/heads/${moved}`;
    if (!(await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', ref]))) {
      try {
        await git(
          repoDir,
          ['fetch', '--quiet', '--no-tags', 'origin', `${ref}:${ref}`],
          args.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
        );
      } catch (err) {
        logGitFailure('fetch of the moved branch failed', err);
      }
      if (!(await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', ref]))) {
        throw new MovedBranchMissingError(moved);
      }
    }
    await git(repoDir, ['worktree', 'add', wtPath, moved]);
    provision(args, wtPath);
    return { kind: 'worktree', path: wtPath, branch: moved, created: true, note: null };
  }
  if (await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    await git(repoDir, ['worktree', 'add', wtPath, branch]);
    provision(args, wtPath);
    return { kind: 'worktree', path: wtPath, branch, created: true, note: null };
  }
  if (args.reuseOnly) return { kind: 'in-place', reason: 'reuse-only' };

  let fetchError: string | null = null;
  try {
    await git(repoDir, ['fetch', '--quiet', 'origin'], args.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);
  } catch (err) {
    logGitFailure('git fetch failed', err);
    fetchError = gitFailureReason(err, 'git fetch failed');
  }
  const fetchTimeout = args.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const wanted = args.baseBranch?.trim() || null;
  if (!fetchError && wanted) {
    const wantedRef = `refs/remotes/origin/${wanted}`;
    try {
      await git(
        repoDir,
        ['fetch', '--quiet', 'origin', `+refs/heads/${wanted}:${wantedRef}`],
        fetchTimeout,
      );
    } catch (err) {
      logGitFailure('git fetch of the target branch failed', err);
    }
    if (await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', wantedRef])) {
      await git(repoDir, [
        'worktree',
        'add',
        '--no-track',
        '-b',
        branch,
        wtPath,
        `origin/${wanted}`,
      ]);
      provision(args, wtPath);
      return { kind: 'worktree', path: wtPath, branch, created: true, note: null };
    }
  }
  const def = await defaultBranch(repoDir, { askRemote: !fetchError, timeout: fetchTimeout });
  let base: string;
  let note: string | null = null;
  const remoteRef = def ? `refs/remotes/origin/${def}` : null;
  if (!fetchError && def && remoteRef) {
    // A single-branch clone's refspec may not cover the default: fetch it by name.
    try {
      await git(
        repoDir,
        ['fetch', '--quiet', 'origin', `+refs/heads/${def}:${remoteRef}`],
        args.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
      );
    } catch (err) {
      logGitFailure('git fetch failed', err);
      fetchError = gitFailureReason(err, 'git fetch failed');
    }
  }
  if (
    !fetchError &&
    remoteRef &&
    (await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', remoteRef]))
  ) {
    base = `origin/${def}`;
  } else {
    const localRef =
      def && (await gitOk(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${def}`]))
        ? def
        : 'HEAD';
    base = localRef;
    const why = fetchError
      ? `Could not fetch origin (${fetchError}).`
      : `origin has no ${def ?? 'default'} branch.`;
    note = `${why} Branch ${branch} was cut from the local ${localRef === 'HEAD' ? 'checkout' : localRef} instead, which may be behind.`;
  }
  if (wanted && !note) {
    note = `origin has no ${wanted} branch, so branch ${branch} was cut from ${base} instead.`;
  } else if (wanted && note) {
    note = `${note} The target branch ${wanted} could not be used.`;
  }
  // --no-track: a bare `git push` must never target the default branch.
  await git(repoDir, ['worktree', 'add', '--no-track', '-b', branch, wtPath, base]);
  provision(args, wtPath);
  return { kind: 'worktree', path: wtPath, branch, created: true, note };
}

export interface RemoveLocalWorktreeArgs {
  rootDir: string;
  /** The local project the worktree was made for (its folder under `rootDir`). */
  projectId: string;
  sessionId: string;
  /** From the Hub; must be this session's worktree name. Never used as a path. */
  worktreeName: string;
  /** The commit the Hub adopted on a hand-off; the branch may go when it adds nothing past it. */
  pushedSha?: string | null;
  /**
   * Asked after every check passed, right before anything is removed. False
   * (the Hub cancelled, or did not answer) removes nothing.
   */
  confirm?: () => Promise<boolean>;
}

export type RemoveLocalWorktreeResult =
  | {
      outcome: 'removed';
      branch: string | null;
      /** Why the branch stayed; null when it was deleted or there was none. */
      branchKept:
        | null
        | { reason: 'unpushed'; commits: number | null }
        | { reason: 'not-session-branch' }
        | { reason: 'in-use' };
    }
  | { outcome: 'missing' }
  | { outcome: 'cancelled' }
  | { outcome: 'kept-dirty'; changed: number; branch: string | null }
  /** Detached HEAD with commits on no branch and not on origin: removing would lose them. */
  | { outcome: 'kept-detached'; commits: number | null }
  | { outcome: 'refused'; reason: string };

/** The session's own branch: `agent-hub/<agent>/session-<id8>`. Others are never deleted. */
function isSessionBranch(branch: string, worktreeName: string): boolean {
  const parts = branch.split('/');
  return parts.length === 3 && parts[0] === 'agent-hub' && !!parts[1] && parts[2] === worktreeName;
}

/** Commits on `rev` that no origin ref (nor `pushedSha`) has. Throws when git cannot tell. */
async function unpushedCommits(
  cwd: string,
  gitArgs: string[],
  rev: string,
  pushedSha: string | null,
): Promise<number> {
  const out = await git(cwd, [
    ...gitArgs,
    'rev-list',
    '--count',
    rev,
    '--not',
    // Only origin counts: a commit that is only on another remote is not on
    // the remote the session works against.
    '--remotes=origin',
    ...(pushedSha ? [pushedSha] : []),
  ]);
  const n = Number.parseInt(out, 10);
  if (!Number.isFinite(n)) throw new Error(`git rev-list printed ${JSON.stringify(out)}`);
  return n;
}

/** The entry at `p`, or null when nothing is there. Any other error (EACCES, EIO) throws. */
function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * The checked-out branch; null only when git says HEAD is detached. Unlike
 * `currentBranch`, a failed lookup throws rather than reading as detached.
 */
async function checkedOutBranch(dir: string): Promise<string | null> {
  try {
    return (await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])) || null;
  } catch (err) {
    // `symbolic-ref --quiet` exits 1, printing nothing, exactly when HEAD is detached.
    if ((err as { code?: unknown })?.code === 1) return null;
    throw err;
  }
}

/**
 * Remove a session's worktree from this machine. The path comes from
 * `rootDir`, the project and the session id; the Hub's `worktreeName` only
 * has to agree with it. A folder with uncommitted or untracked (not ignored)
 * files is kept as it is. After removal the session's own branch is deleted
 * unless it has commits that are not on origin (or past the adopted commit);
 * any other branch the worktree was switched to is left alone. A detached
 * HEAD with such commits keeps the folder, since no ref would keep them.
 */
export async function removeLocalSessionWorktree(
  args: RemoveLocalWorktreeArgs,
): Promise<RemoveLocalWorktreeResult> {
  if (!isRunnerWorktreeName(args.worktreeName, args.sessionId)) {
    return { outcome: 'refused', reason: "The folder name is not this session's worktree." };
  }
  const wtPath = localSessionWorktreePath(args.rootDir, args.projectId, args.sessionId);
  // Every answer below other than a removal is final on the Hub, so each one
  // must come from something observed. A failed lookup throws instead, and the
  // caller reports `failed`, which the Hub retries.
  const stat = lstatOrNull(wtPath);
  if (!stat) return { outcome: 'missing' };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { outcome: 'refused', reason: 'The session folder is not a directory this app made.' };
  }
  // A linked worktree has a `.git` file pointing at its git dir; a repository
  // has a `.git` directory.
  const dotGit = lstatOrNull(path.join(wtPath, '.git'));
  if (!dotGit) return { outcome: 'refused', reason: 'The session folder is not a git worktree.' };
  if (!dotGit.isFile()) {
    return { outcome: 'refused', reason: 'The session folder is a repository, not a worktree.' };
  }
  const topLevel = await git(wtPath, ['rev-parse', '--show-toplevel']);
  const gitDir = await git(wtPath, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const commonDir = await git(wtPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!samePath(topLevel, wtPath)) {
    return { outcome: 'refused', reason: 'The session folder is not a git worktree.' };
  }
  if (samePath(gitDir, commonDir)) {
    return { outcome: 'refused', reason: 'The session folder is a repository, not a worktree.' };
  }

  const branch = await checkedOutBranch(wtPath);
  const status = await git(wtPath, ['status', '--porcelain', '--untracked-files=normal']);
  const changed = status.split('\n').filter((l) => l.trim()).length;
  if (changed > 0) return { outcome: 'kept-dirty', changed, branch };
  if (!branch) {
    // Commits made on a detached HEAD live only in this worktree's HEAD and
    // reflog, which removal deletes.
    const detached = await unpushedCommits(wtPath, [], 'HEAD', args.pushedSha ?? null);
    if (detached > 0) return { outcome: 'kept-detached', commits: detached };
  }

  if (args.confirm && !(await args.confirm())) return { outcome: 'cancelled' };
  // No --force: git refuses on its own if a file appeared since the check.
  await git(wtPath, ['worktree', 'remove', wtPath]);
  // Run from beside the common dir: the worktree folder is gone now.
  const cwd = path.dirname(commonDir);
  const common = `--git-dir=${commonDir}`;
  await gitOk(cwd, [common, 'worktree', 'prune']);

  if (!branch) return { outcome: 'removed', branch, branchKept: null };
  if (!isSessionBranch(branch, args.worktreeName)) {
    return { outcome: 'removed', branch, branchKept: { reason: 'not-session-branch' } };
  }
  // The folder is gone, so the removal is done; when git cannot count, keep the branch.
  const ahead = await unpushedCommits(
    cwd,
    [common],
    `refs/heads/${branch}`,
    args.pushedSha ?? null,
  ).catch(() => null);
  if (ahead === null || ahead > 0) {
    return { outcome: 'removed', branch, branchKept: { reason: 'unpushed', commits: ahead } };
  }
  // -D: the branch is on a remote but need not be merged into the local HEAD.
  // Git refuses while another worktree has it checked out.
  if (!(await gitOk(cwd, [common, 'branch', '-D', branch]))) {
    return { outcome: 'removed', branch, branchKept: { reason: 'in-use' } };
  }
  return { outcome: 'removed', branch, branchKept: null };
}

/**
 * `removeLocalSessionWorktree`, and with a worktree that is gone, the temp folder
 * the session's turns used on this machine.
 */
export async function removeLocalSessionFiles(
  args: RemoveLocalWorktreeArgs,
  dataDir: string,
): Promise<RemoveLocalWorktreeResult> {
  const result = await removeLocalSessionWorktree(args);
  if (result.outcome === 'removed' || result.outcome === 'missing') {
    await removeSessionTmpDir(args.sessionId, dataDir);
  }
  return result;
}
