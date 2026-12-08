/**
 * Filesystem confinement for the session Terminal tab.
 *
 * The terminal shell runs as the Hub's own OS user, so without this it can
 * read and write every other session's worktree under `WORKSPACES_ROOT` and the
 * Hub data dir (SQLite DB, per-user credentials). On a Linux server the shell
 * is started through `landlock-exec.py`, which applies a Landlock ruleset
 * before exec'ing it: the shell and its children can then open files only
 * beneath the paths granted here.
 *
 * Granted read-write: the session worktree, its HOME, a private TMPDIR and
 * /dev. Granted read-only: system dirs, PATH entries, the git / gh / AWS
 * config files the terminal env points at, and the project's hosted bare repo
 * (from project metadata, so `git fetch` works). Every grant comes from server
 * state, never from a file the shell can write, and is judged by its canonical
 * path: none may contain the workspaces root, the data dir or the worktree's
 * parent, and inside those only the worktree, HOME, the private dirs, the
 * hosted repo and this project's AWS files may be granted, each only for its
 * own source.
 *
 * Landlock limits opening, creating, removing and renaming files. On kernels
 * before Landlock ABI 3 the launcher also blocks truncate(2) by path with
 * seccomp. No Landlock ABI covers chmod, chown, utimes or xattrs, so the shell
 * can still change the mode or timestamps of files its OS user owns outside
 * its grants. Network access (including the Hub API on loopback) and pathname
 * UNIX sockets such as the docker socket are not covered either.
 *
 * Not applied on the local desktop app (one user, the person at the machine)
 * or off Linux. `AGENT_HUB_TERMINAL_SANDBOX=off` disables it on a server whose
 * kernel lacks Landlock; with the sandbox on, such a kernel refuses to open the
 * terminal rather than hand out an unconfined shell.
 */

import {
  accessSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  realpathSync,
  rmSync,
} from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import config from '../config.js';
import { isLocalBundledServer } from '../local-mode.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import { WORKSPACES_ROOT } from '../worktree.js';

export const LANDLOCK_EXEC_PATH = fileURLToPath(new URL('./landlock-exec.py', import.meta.url));

const SYSTEM_READ_ONLY = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/etc',
  '/opt',
  '/proc',
  '/sys',
  '/run',
  '/var/lib',
];

/** Env keys whose values are files or dirs the shell must be able to read. */
const READ_ONLY_ENV_PATHS = [
  'GIT_CONFIG_GLOBAL',
  'GH_CONFIG_DIR',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
];

export interface ShellLaunch {
  /** Shell program; undefined means the env's default login shell. */
  command?: string;
  args: string[];
  env: Record<string, string | undefined>;
}

export interface TerminalSandboxPolicy {
  readWrite: string[];
  readOnly: string[];
  /** Env overlay additions (private HOME / TMPDIR). */
  env: Record<string, string>;
  /** Private dirs to create before the shell starts. */
  createDirs: string[];
}

export interface TerminalSandboxEnabledOpts {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  localBundled?: boolean;
}

export function isTerminalSandboxEnabled(opts: TerminalSandboxEnabledOpts = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return false;
  if (opts.localBundled ?? isLocalBundledServer()) return false;
  const flag = (opts.env ?? process.env).AGENT_HUB_TERMINAL_SANDBOX?.trim().toLowerCase();
  return !(flag === 'off' || flag === '0' || flag === 'false' || flag === 'no');
}

/** True when `ancestor` is `child` or one of its parent dirs. */
function isAncestorOrSelf(ancestor: string, child: string): boolean {
  const rel = path.relative(ancestor, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface BuildTerminalSandboxPolicyOpts {
  sessionId: string;
  worktreePath: string;
  /** Env the shell will see (base env merged with the terminal overlay). */
  shellEnv: Record<string, string | undefined>;
  /**
   * Roots no grant may contain, besides the worktree's parent dir. Defaults to
   * the workspaces root and data dir.
   */
  protectedRoots?: string[];
  /** Data dir for the private HOME / TMPDIR. Defaults to `config.dataDir`. */
  dataDir?: string;
  /**
   * The project's hosted bare repo, from server project metadata. Never read
   * from the worktree's `.git/config`: the shell can rewrite that file.
   */
  originRepoPath?: string | null;
  /** Project id, for the exact paths of its AWS config files. */
  projectId?: string;
  /** Canonical path of an existing file or dir, or null. Defaults to `fs.realpathSync`. */
  realpath?: (p: string) => string | null;
}

function defaultRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** Raised when the sandbox cannot be set up safely; the terminal is refused. */
export class TerminalSandboxError extends Error {}

/**
 * Every path is compared in canonical form: protected roots, the worktree,
 * HOME and each grant. A root whose canonical path cannot be established
 * refuses the terminal, since a symlinked root compared by its spelled path
 * would let a grant such as /var/lib contain it unnoticed. The launcher then
 * refuses a grant whose opened file no longer has the checked path, so a
 * symlink the shell plants later (inside its writable HOME, say) cannot
 * redirect one.
 */
export function buildTerminalSandboxPolicy(
  opts: BuildTerminalSandboxPolicyOpts,
): TerminalSandboxPolicy {
  const realpath = opts.realpath ?? defaultRealpath;
  const canonical = (p: string, what: string): string => {
    const real = realpath(p);
    if (!real) {
      throw new TerminalSandboxError(`cannot resolve ${what} ${p}; refusing to open the terminal`);
    }
    return real;
  };
  const dataDir = canonical(path.resolve(opts.dataDir ?? config.dataDir), 'data dir');
  const worktree = canonical(path.resolve(opts.worktreePath), 'session worktree');
  // The worktree's own parent holds its sibling sessions, wherever the
  // project keeps them. Both the spelled and the canonical form are kept.
  const spelled = [
    ...(opts.protectedRoots ?? [WORKSPACES_ROOT]),
    opts.dataDir ?? config.dataDir,
    path.dirname(path.resolve(opts.worktreePath)),
  ].map((p) => path.resolve(p));
  const protectedRoots = [
    ...new Set([
      ...spelled,
      ...spelled.map((p) => canonical(p, 'protected root')),
      dataDir,
      path.dirname(worktree),
    ]),
  ];
  const containsProtected = (p: string): boolean =>
    protectedRoots.some((root) => isAncestorOrSelf(p, root));

  const sandboxRoot = path.join(dataDir, 'terminal-sandbox', opts.sessionId);
  const env: Record<string, string> = { TMPDIR: path.join(sandboxRoot, 'tmp') };
  const home = opts.shellEnv.HOME;
  const homeReal = home && path.isAbsolute(home) ? realpath(home) : null;
  // The server HOME holds the workspaces root, so an ownerless terminal gets
  // a private HOME instead. git keeps the server's global config read-only.
  if (!homeReal || containsProtected(homeReal)) {
    env.HOME = path.join(sandboxRoot, 'home');
    if (home && !opts.shellEnv.GIT_CONFIG_GLOBAL) {
      env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig');
    }
  }
  const effectiveHome = env.HOME ?? homeReal!;

  // A grant may land inside a protected root only where its own source says
  // it should: the worktree, HOME and TMPDIR anywhere beneath themselves, the
  // hosted repo and this project's AWS files at exactly their path. Any other
  // source (PATH, git / gh config) gets no exception, so a symlink the shell
  // plants on its path cannot reach into the data dir or another session.
  type Inside = { subtree: string } | { exact: string[] } | null;
  const canonicalOrNull = (p: string): string | null => realpath(p);
  const judge = (candidate: string, inside: Inside): string | null => {
    if (!path.isAbsolute(candidate)) return null;
    const real = realpath(candidate);
    if (!real || containsProtected(real)) return null;
    if (!protectedRoots.some((root) => isAncestorOrSelf(root, real))) return real;
    if (!inside) return null;
    if ('subtree' in inside) return isAncestorOrSelf(inside.subtree, real) ? real : null;
    return inside.exact.includes(real) ? real : null;
  };
  const own = (p: string): string | null => {
    const real = canonicalOrNull(p);
    return real && judge(real, { subtree: real });
  };

  const awsFiles = opts.projectId
    ? ['config', 'credentials']
        .map((f) => canonicalOrNull(path.join(dataDir, 'project-aws-config', opts.projectId!, f)))
        .filter((p): p is string => p !== null)
    : [];
  const originReal = opts.originRepoPath ? canonicalOrNull(opts.originRepoPath) : null;
  const merged = { ...opts.shellEnv, ...env };

  const readWrite = [own(worktree), own(effectiveHome), own(env.TMPDIR), judge('/dev', null)];
  const readOnly = SYSTEM_READ_ONLY.map((p) => judge(p, null));
  for (const key of READ_ONLY_ENV_PATHS) {
    const value = merged[key];
    if (!value) continue;
    const isAws = key === 'AWS_CONFIG_FILE' || key === 'AWS_SHARED_CREDENTIALS_FILE';
    readOnly.push(judge(value, isAws ? { exact: awsFiles } : null));
  }
  for (const dir of (merged.PATH ?? '').split(path.delimiter)) {
    if (dir) readOnly.push(judge(dir, null));
  }
  if (originReal) readOnly.push(judge(originReal, { exact: [originReal] }));

  const resolveAll = (list: (string | null)[]) => [
    ...new Set(list.filter((p): p is string => p !== null)),
  ];
  return {
    readWrite: resolveAll(readWrite),
    readOnly: resolveAll(readOnly),
    env,
    createDirs: [env.TMPDIR, ...(env.HOME ? [env.HOME] : [])],
  };
}

const PYTHON_CANDIDATES = ['/usr/bin/python3', '/usr/local/bin/python3'];

/** True when the Hub's OS user can write `p` or any dir above it. */
function writableByHub(p: string): boolean {
  for (let dir = p; ; dir = path.dirname(dir)) {
    try {
      accessSync(dir, fsConstants.W_OK);
      return true;
    } catch {
      // not writable: keep walking up
    }
    if (dir === path.dirname(dir)) return false;
  }
}

/**
 * The interpreter that runs the launcher. It runs before the sandbox exists,
 * so it is taken from a fixed system location the Hub's OS user cannot
 * write, never from PATH.
 */
export function resolveTrustedPython(
  candidates: string[] = PYTHON_CANDIDATES,
  isWritable: (p: string) => boolean = writableByHub,
): string {
  for (const candidate of candidates) {
    const real = defaultRealpath(candidate);
    if (real && !isWritable(real)) return real;
  }
  throw new TerminalSandboxError(
    `no python3 the Hub user cannot modify was found in ${candidates.join(', ')}`,
  );
}

/**
 * Rewrite a shell launch to run under `landlock-exec.py` with `policy`.
 *
 * Everything before `landlock_restrict_self` runs unconfined, so nothing on
 * that path may come from a place the shell can write: Python runs with `-I`
 * (no PYTHON* env vars, no user site in HOME, no script or cwd dir on
 * sys.path) and `-S` (no site module, so no .pth hooks), and the launcher must
 * not sit inside a read-write grant.
 */
export function wrapShellInSandbox(
  launch: ShellLaunch,
  policy: TerminalSandboxPolicy,
  opts: { launcherPath?: string; python?: string; defaultShell?: string } = {},
): ShellLaunch {
  const launcher = opts.launcherPath ?? LANDLOCK_EXEC_PATH;
  const launcherReal = defaultRealpath(launcher) ?? path.resolve(launcher);
  if (policy.readWrite.some((dir) => isAncestorOrSelf(dir, launcherReal))) {
    throw new TerminalSandboxError(`the sandbox launcher ${launcherReal} is writable by the shell`);
  }
  const shell = launch.command ?? opts.defaultShell ?? process.env.SHELL ?? '/bin/bash';
  const args: string[] = ['-I', '-S', launcher];
  for (const p of policy.readWrite) args.push('--rw', p);
  for (const p of policy.readOnly) args.push('--ro', p);
  args.push('--', shell, ...launch.args);
  return {
    command: opts.python ?? resolveTrustedPython(),
    args,
    env: { ...launch.env, ...policy.env },
  };
}

/** Remove a session's private HOME / TMPDIR. Called when the session is purged. */
export function removeTerminalSandbox(sessionId: string, dataDir: string = config.dataDir): void {
  if (
    !sessionId ||
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId.startsWith('.')
  ) {
    return;
  }
  rmSync(path.join(dataDir, 'terminal-sandbox', sessionId), { recursive: true, force: true });
}

/** Create the private HOME / TMPDIR the policy points at. */
export function ensureSandboxDirs(policy: TerminalSandboxPolicy): void {
  for (const dir of policy.createDirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * `PtySession.wrapLaunch` for a host session env: confine the shell to the
 * worktree when the sandbox is enabled, otherwise pass the launch through.
 */
export async function sandboxTerminalLaunch(
  launch: ShellLaunch,
  opts: {
    sessionId: string;
    projectId: string;
    envKind: string;
    resolveWorktreePath: () => Promise<string>;
    baseEnv?: Record<string, string | undefined>;
  },
): Promise<ShellLaunch> {
  if (opts.envKind !== 'host' || !isTerminalSandboxEnabled()) return launch;
  const worktreePath = await opts.resolveWorktreePath();
  // Grants are judged by canonical path, so the private dirs must exist first.
  const sandboxRoot = path.join(config.dataDir, 'terminal-sandbox', opts.sessionId);
  for (const dir of ['tmp', 'home']) {
    mkdirSync(path.join(sandboxRoot, dir), { recursive: true, mode: 0o700 });
  }
  let originRepoPath: string | null = null;
  try {
    const hosted = gitHostRepoPath(opts.projectId);
    if (existsSync(hosted)) originRepoPath = hosted;
  } catch {
    originRepoPath = null;
  }
  const policy = buildTerminalSandboxPolicy({
    sessionId: opts.sessionId,
    worktreePath,
    shellEnv: { ...(opts.baseEnv ?? process.env), ...launch.env },
    originRepoPath,
    projectId: opts.projectId,
  });
  return wrapShellInSandbox(launch, policy);
}
