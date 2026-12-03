/**
 * The git worktree a desktop-run session works in on the owner's machine.
 *
 * A desktop-run session opens the way a Hub session does: on its own branch
 * (`agent-hub/<agentId>/session-<id>`) cut from an up-to-date default branch,
 * in its own checkout, so the linked folder the user works in is never
 * touched. Unlike Hub sessions, which are shallow clones authenticated with a
 * stored token, this is a `git worktree` of the linked repo: it shares its
 * objects and the user's own remotes and credentials.
 *
 * No branch guard applies here. The user or agent may create or switch
 * branches from the terminal; the Hub is told which branch is checked out.
 */
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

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

/** Same short id Hub session branches and folders use. */
export function localSessionWorktreeName(sessionId: string): string {
  return `session-${sessionId.slice(0, 8)}`;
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
  const headSha = await git(dir, ['rev-parse', 'HEAD']);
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
  const def = await defaultBranch(repoDir, {
    askRemote: !fetchError,
    timeout: args.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
  });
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
  // --no-track: a bare `git push` must never target the default branch.
  await git(repoDir, ['worktree', 'add', '--no-track', '-b', branch, wtPath, base]);
  provision(args, wtPath);
  return { kind: 'worktree', path: wtPath, branch, created: true, note };
}
