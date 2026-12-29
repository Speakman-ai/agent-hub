/**
 * Whether a reviewer can read the worktree it reviews, and how it is kept
 * read-only while it does.
 *
 * Codex runs its read-only sandbox with bubblewrap on Linux, which needs
 * unprivileged user namespaces. A Hub in a container usually cannot create
 * one, so every command the reviewer runs fails with
 * `bwrap: No permissions to create a new namespace` and the model answers
 * from the attached diff alone. Before a review we check that a process
 * launched like the reviewer's tool calls can read a known worktree file,
 * and pick a mode:
 *
 * - `sandbox`: the engine's own read-only sandbox works here.
 * - `guarded`: Codex runs without its own sandbox, launched through
 *   `landlock-exec.py`, which uses Linux Landlock (no user namespaces
 *   needed) so the kernel refuses every write outside a per-turn scratch
 *   dir and /dev, and every read of the Hub's data dir, the real Codex home
 *   and other credential dirs. The worktree stays readable, never writable.
 *   Unavailable off Linux or without Landlock; then guarded mode is
 *   refused and the review fails as infrastructure.
 * - `unsandboxed`: the engine has no OS sandbox in reviewer spawns (Claude,
 *   Gemini, Grok, Cursor with its sandbox disabled); a plain read decides.
 *
 * When no mode can read the worktree the check throws
 * {@link ReviewerWorktreeUnreadableError}, which Finalize records as an
 * infrastructure failure instead of letting a diff-only verdict through.
 */
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { SupportedEngine } from '../engine-availability.js';
import {
  prepareGuardedCodexHome,
  readRegularWithMode,
  type GuardedCodexHome,
  type GuardedCodexHomeOptions,
} from './guarded-codex-home.js';
import {
  ensureFreshCodexAuth,
  shadowAuthJson,
  type CodexRefreshDeps,
} from './codex-token-refresh.js';

/** The Landlock launcher guarded reviews run under. */
export const LANDLOCK_EXEC_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'landlock-exec.py',
);

export type ReviewerSandboxSetting = 'auto' | 'sandbox' | 'guarded';
export type ReviewerReadMode = 'sandbox' | 'guarded' | 'unsandboxed';

export function coerceReviewerSandboxMode(raw: unknown): ReviewerSandboxSetting {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return v === 'sandbox' || v === 'guarded' ? v : 'auto';
}

/** Why a review ran from the diff alone. */
export type DiffOnlyReason = 'no_access' | 'reads_failed';

export class ReviewerWorktreeUnreadableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`The reviewer could not read the worktree: ${reason}`);
    this.name = 'ReviewerWorktreeUnreadableError';
    this.reason = reason;
  }
}

export function isReviewerWorktreeUnreadableError(
  err: unknown,
): err is ReviewerWorktreeUnreadableError {
  return err instanceof ReviewerWorktreeUnreadableError;
}

/**
 * Output that means an OS sandbox refused to start or refused the access,
 * as opposed to an ordinary failing command (a `grep` with no match).
 */
// Matched against a failed command's output only, and only as diagnostic
// lines, so a file whose source mentions bwrap or Landlock reads as a read.
const SANDBOX_DENIAL_RE =
  /^\s*(?:bwrap: |landlock-exec: |sandbox-exec: )|No permissions to create a new namespace|unshare failed: Operation not permitted/im;

export function looksLikeSandboxDenial(text: string): boolean {
  return SANDBOX_DENIAL_RE.test(text);
}

/**
 * File reads the reviewer tried during a review, from the CLI event stream.
 * Only reads count: a successful unrelated tool call says nothing about
 * whether the reviewer could see the worktree.
 */
export interface ReviewerToolStats {
  readAttempts: number;
  readSuccesses: number;
  sandboxDenials: number;
}

export function emptyReviewerToolStats(): ReviewerToolStats {
  return { readAttempts: 0, readSuccesses: 0, sandboxDenials: 0 };
}

export function addReviewerToolStats(into: ReviewerToolStats, from: ReviewerToolStats): void {
  into.readAttempts += from.readAttempts;
  into.readSuccesses += from.readSuccesses;
  into.sandboxDenials += from.sandboxDenials;
}

const READ_TOOL_RE = /^(?:read|read_?file|grep|glob|ls|list_?dir(?:ectory)?|view|search|find)$/i;
const READ_COMMAND_RE =
  /(?:^|[\s;&|('"])(?:cat|sed|head|tail|nl|less|more|rg|grep|ls|find|awk|wc|tree|stat|git\s+(?:show|diff|log|blame|grep|ls-files|cat-file))(?=\s|$)/;

/** A tool call that reads the worktree: a read-type tool, or a shell command that reads files. */
export function isWorktreeReadTool(tool: string | null | undefined, input: unknown): boolean {
  if (tool && READ_TOOL_RE.test(tool)) return true;
  const command =
    input && typeof input === 'object' && 'command' in input
      ? (input as { command?: unknown }).command
      : null;
  const text = Array.isArray(command)
    ? command.join(' ')
    : typeof command === 'string'
      ? command
      : '';
  return READ_COMMAND_RE.test(text);
}

export function recordReviewerToolResult(
  stats: ReviewerToolStats,
  call: { tool?: string | null; input?: unknown } | null,
  ev: { isError?: boolean; output?: unknown },
): void {
  const out = typeof ev.output === 'string' ? ev.output : '';
  const denied = !!ev.isError && !!out && looksLikeSandboxDenial(out);
  // A sandbox denial means the tool never got to read, whatever it was.
  if (!denied && !isWorktreeReadTool(call?.tool, call?.input)) return;
  stats.readAttempts++;
  if (denied) stats.sandboxDenials++;
  else if (!ev.isError) stats.readSuccesses++;
}

/**
 * The reviewer tried to read the worktree and never managed to: no read
 * succeeded and at least one was refused by a sandbox.
 */
export function reviewerReadsAllDenied(stats: ReviewerToolStats): boolean {
  return stats.sandboxDenials > 0 && stats.readSuccesses === 0;
}

const READ_CHECK_CANDIDATES = ['package.json', 'README.md', 'readme.md', '.gitignore'];

/** A small regular file in `cwd` to read: a changed file first, then common ones. */
export function pickReadCheckFile(cwd: string, preferred: readonly string[] = []): string | null {
  for (const rel of [...preferred.slice(0, 20), ...READ_CHECK_CANDIDATES]) {
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
    try {
      const st = fs.statSync(path.join(cwd, rel));
      if (st.isFile() && st.size > 0) return rel;
    } catch {
      /* next */
    }
  }
  try {
    for (const name of fs.readdirSync(cwd)) {
      const st = fs.statSync(path.join(cwd, name));
      if (st.isFile() && st.size > 0) return name;
    }
  } catch {
    /* none */
  }
  return null;
}

export type SandboxProbeResult =
  | { status: 'ok' }
  | { status: 'denied'; error: string }
  | { status: 'inconclusive'; error: string };

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const probeCache = new Map<string, { at: number; result: SandboxProbeResult }>();
// Turns that start together (several advisors in one multi-agent round) share one probe
// per key instead of each spawning their own.
const probeInFlight = new Map<string, Promise<SandboxProbeResult>>();

export function resetReviewerReadCheckCache(): void {
  probeCache.clear();
  probeInFlight.clear();
}

async function cachedProbe(
  key: string,
  now: () => number,
  run: () => Promise<SandboxProbeResult>,
  shouldCache: (r: SandboxProbeResult) => boolean,
): Promise<SandboxProbeResult> {
  const cached = probeCache.get(key);
  if (cached && now() - cached.at < PROBE_CACHE_TTL_MS) return cached.result;
  const pending = probeInFlight.get(key);
  if (pending) return pending;
  const p = run()
    .then((result) => {
      if (shouldCache(result)) probeCache.set(key, { at: now(), result });
      return result;
    })
    .finally(() => {
      probeInFlight.delete(key);
    });
  probeInFlight.set(key, p);
  return p;
}

/** Run a probe command; `ok` when it exits 0 having printed the start of `expected`. */
function runReadProbe(args: {
  bin: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  expected: string;
  spawnFn?: typeof spawn;
  timeoutMs?: number;
  classifyFailure: (text: string, code: number | null) => SandboxProbeResult;
}): Promise<SandboxProbeResult> {
  const spawnFn = args.spawnFn ?? spawn;
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: SandboxProbeResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let proc: ChildProcess;
    try {
      proc = spawnFn(args.bin, args.argv, {
        cwd: args.cwd,
        env: args.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }) as ChildProcess;
    } catch (e) {
      resolve(args.classifyFailure(e instanceof Error ? e.message : String(e), null));
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* gone */
      }
      finish(args.classifyFailure('probe timed out', null));
    }, args.timeoutMs ?? PROBE_TIMEOUT_MS);
    proc.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
    });
    proc.stderr?.on('data', (c: Buffer) => {
      err += c.toString();
    });
    proc.on('error', (e: Error) => finish(args.classifyFailure(e.message, null)));
    proc.on('close', (code: number | null) => {
      if (code === 0 && out.length > 0 && args.expected.startsWith(out.slice(0, 64))) {
        finish({ status: 'ok' });
      } else {
        finish(args.classifyFailure(`${err}\n${out}`.trim().slice(0, 500) || `exit ${code}`, code));
      }
    });
  });
}

/**
 * Run `head` on `file` inside Codex's read-only sandbox, the way the
 * reviewer's tool calls run. `denied` means the sandbox refused (cache it,
 * it is a property of the host); `inconclusive` means the probe itself did
 * not work (an older CLI without `codex sandbox -P`), so nothing is concluded.
 */
export function probeCodexSandboxRead(args: {
  codexBin: string;
  cwd: string;
  file: string;
  expected: string;
  env: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  timeoutMs?: number;
}): Promise<SandboxProbeResult> {
  return runReadProbe({
    bin: args.codexBin,
    argv: [
      'sandbox',
      '-P',
      ':read-only',
      '-C',
      args.cwd,
      '--',
      'head',
      '-c',
      '64',
      '--',
      args.file,
    ],
    cwd: args.cwd,
    env: args.env,
    expected: args.expected,
    spawnFn: args.spawnFn,
    timeoutMs: args.timeoutMs,
    classifyFailure: (text) =>
      looksLikeSandboxDenial(text)
        ? { status: 'denied', error: text }
        : { status: 'inconclusive', error: text },
  });
}

/**
 * Prove the Landlock launcher works here, under the same writable dirs as a
 * real launch: `file` reads, creating a file outside them is refused, and
 * truncating or chmod-ing an existing file outside them is refused (the
 * seccomp half: Landlock never covers chmod, and below ABI 3 not truncate), and
 * creating a Unix socket is refused (a daemon could write for it), and a file
 * under a denied path cannot be read. The write attempts run
 * in subshells or separate processes, because a failed redirection on the
 * `:` special builtin would end a POSIX shell. Anything else fails closed.
 */
export async function probeLandlockLauncher(args: {
  cwd: string;
  file: string;
  expected: string;
  env: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  timeoutMs?: number;
}): Promise<SandboxProbeResult> {
  if (process.platform !== 'linux') {
    return { status: 'denied', error: `Landlock is Linux only (this host is ${process.platform})` };
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-landlock-probe-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-landlock-deny-'));
  const existing = path.join(outside, 'existing');
  fs.writeFileSync(existing, 'keep\n', { mode: 0o644 });
  fs.chmodSync(existing, 0o644);
  const existingMode = 0o644;
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-landlock-secret-'));
  const secret = path.join(secretDir, 'auth.json');
  fs.writeFileSync(secret, 'secret\n', { mode: 0o600 });
  try {
    const result = await runReadProbe({
      bin: 'python3',
      argv: [
        '-I',
        LANDLOCK_EXEC_PATH,
        '--rw',
        scratch,
        '--rw',
        '/dev',
        '--deny-read',
        secretDir,
        '--',
        'sh',
        '-c',
        [
          'head -c 64 -- "$1" || exit 1',
          'if cat -- "$4" >/dev/null 2>&1; then echo "landlock did not refuse a read" >&2; exit 7; fi',
          'if (: > "$2") 2>/dev/null; then echo "landlock did not refuse a write" >&2; exit 3; fi',
          `if python3 -I -c 'import os, sys; os.truncate(sys.argv[1], 0)' "$3" 2>/dev/null; then echo "truncate was not refused" >&2; exit 4; fi`,
          `if python3 -I -c 'import os, sys; os.chmod(sys.argv[1], 0o755)' "$3" 2>/dev/null; then echo "chmod was not refused" >&2; exit 5; fi`,
          `if python3 -I -c 'import socket; socket.socket(socket.AF_UNIX)' 2>/dev/null; then echo "unix sockets were not refused" >&2; exit 6; fi`,
        ].join('\n'),
        'sh',
        args.file,
        path.join(outside, 'probe'),
        existing,
        secret,
      ],
      cwd: args.cwd,
      env: args.env,
      expected: args.expected,
      spawnFn: args.spawnFn,
      timeoutMs: args.timeoutMs,
      classifyFailure: (text) => ({ status: 'denied', error: text }),
    });
    if (result.status === 'ok') {
      if (fs.existsSync(path.join(outside, 'probe'))) {
        return { status: 'denied', error: 'landlock did not refuse a write' };
      }
      if (fs.readFileSync(existing, 'utf8') !== 'keep\n') {
        return { status: 'denied', error: 'truncate was not refused' };
      }
      if ((fs.statSync(existing).mode & 0o777) !== existingMode) {
        return { status: 'denied', error: 'chmod was not refused' };
      }
    }
    return result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(secretDir, { recursive: true, force: true });
  }
}

/**
 * Environment a guarded turn does not get: any variable named like a
 * credential (the Hub API key, GitHub, other providers, 1Password, AWS,
 * skill passwords, Hub service tokens). Codex needs only its own API key in
 * API-key mode. `GIT_CONFIG_*` holds credential-helper scripts, not secrets,
 * and git refuses a partial set.
 */
const GUARDED_STRIPPED_ENV_RE =
  /(?:^|_)(?:KEYS?|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)(?:_|$)/i;
const GUARDED_KEPT_ENV = new Set(['CODEX_API_KEY', 'OPENAI_API_KEY']);

export function guardedLaunchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (GUARDED_KEPT_ENV.has(key) || key.startsWith('GIT_CONFIG_')) continue;
    if (GUARDED_STRIPPED_ENV_RE.test(key)) delete out[key];
  }
  return out;
}

/** Credential files and dirs under a home dir a guarded turn may not read. */
const HOME_CREDENTIAL_ENTRIES = [
  '.codex',
  '.claude',
  '.claude.json',
  '.cursor',
  '.gemini',
  '.grok',
  '.copilot',
  '.config/gh',
  '.config/gcloud',
  '.aws',
  '.azure',
  '.kube',
  '.ssh',
  '.gnupg',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.agent-hub/data',
];

/** Codex login files: never readable, whatever else is granted. */
const CODEX_SECRET_FILES = ['auth.json', '.credentials.json'];

/** Home entries that hold readable things the turn needs (config, skills), not just secrets. */
const HOME_CONTAINER_ENTRIES = new Set(['.codex', '.agent-hub/data']);

export interface GuardedReadDenials {
  /**
   * Unreadable folders that also hold things the turn is granted back (the
   * Codex home's config and skills, the per-user HOME's gitconfig).
   */
  deny: string[];
  /**
   * Unreadable credentials that nothing legitimate lives beneath: the
   * launcher refuses any grant at, over or beneath one. Only login files
   * and credential dirs go here, never a folder that holds config.
   */
  secrets: string[];
}

/**
 * What a guarded turn may not read: the Hub's data dir (database, config
 * with keys, every user's CLI logins and homes), the real Codex home, and
 * the credential entries of the spawn's HOME and the Hub's own home.
 */
export function guardedReadDenials(
  env: NodeJS.ProcessEnv,
  realCodexHome: string,
): GuardedReadDenials {
  const deny = new Set<string>();
  const secrets = new Set<string>();
  const codexHomes = [path.resolve(realCodexHome)];
  // A spawn names the Hub's data dir only through its token folder.
  const hubDataDir = env.AGENT_HUB_SPAWN_CREDS_DIR
    ? path.dirname(env.AGENT_HUB_SPAWN_CREDS_DIR)
    : env.AGENT_HUB_DATA_DIR;
  if (hubDataDir) {
    const dataDir = path.resolve(hubDataDir);
    deny.add(dataDir);
    secrets.add(path.join(dataDir, 'config.json'));
    // Every user's per-user Codex home: their login files are secrets too.
    const perUserCodex = path.join(dataDir, 'per-user-cli-home', 'codex');
    try {
      for (const user of fs.readdirSync(perUserCodex))
        codexHomes.push(path.join(perUserCodex, user));
    } catch {
      /* none */
    }
  }
  for (const home of [env.HOME, os.homedir()]) {
    if (!home || path.resolve(home) === '/') continue;
    for (const rel of HOME_CREDENTIAL_ENTRIES) {
      const p = path.resolve(home, rel);
      if (rel === '.codex') codexHomes.push(p);
      else if (HOME_CONTAINER_ENTRIES.has(rel)) deny.add(p);
      else secrets.add(p);
    }
  }
  for (const home of codexHomes) {
    deny.add(home);
    for (const name of CODEX_SECRET_FILES) secrets.add(path.join(home, name));
  }
  return { deny: [...deny], secrets: [...secrets] };
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** A real git dir: a directory holding a regular HEAD file. */
function isGitDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory() && fs.lstatSync(path.join(dir, 'HEAD')).isFile();
  } catch {
    return false;
  }
}

/**
 * The worktree and, for a linked worktree, the git dirs it points at. The
 * pointers (`.git` and `commondir`) are worktree content the turn's author
 * controls, so a pointed-at dir is granted only when it is a real git dir
 * outside every denied path; anything else is dropped and git just fails.
 */
export function worktreeReadPaths(cwd: string, denied: readonly string[] = []): string[] {
  const out = [cwd];
  const deniedReal = denied.map(realOrSelf);
  const usable = (dir: string): string | null => {
    const real = realOrSelf(dir);
    if (!isGitDir(real)) return null;
    if (deniedReal.some((d) => isWithin(d, real) || isWithin(real, d))) return null;
    return real;
  };
  try {
    // Non-blocking and bounded: a FIFO here would otherwise block the Hub.
    const dotGit = readRegularWithMode(path.join(cwd, '.git'), 64 * 1024);
    if (!dotGit) return out;
    const m = /^gitdir:\s*(.+)$/m.exec(dotGit.data.toString('utf8'));
    if (!m) return out;
    const gitDir = usable(path.resolve(cwd, m[1]!.trim()));
    if (!gitDir) return out;
    out.push(gitDir);
    try {
      const common = (
        readRegularWithMode(path.join(gitDir, 'commondir'), 64 * 1024)?.data.toString('utf8') ?? ''
      ).trim();
      const commonDir = common ? usable(path.resolve(gitDir, common)) : null;
      if (commonDir) out.push(commonDir);
    } catch {
      /* no commondir */
    }
  } catch {
    /* no .git file */
  }
  return out;
}

export interface LandlockLaunchOptions extends Omit<GuardedCodexHomeOptions, 'log' | 'authJson'> {
  /** The turn's working dir: readable even when it sits under a denied path. */
  cwd?: string;
  /** A read-only Hub key (review-read-key.ts), in place of the stripped `AGENT_HUB_API_KEY`. */
  hubReadKey?: string;
  refresh?: CodexRefreshDeps;
}

/**
 * The command line that runs `bin args` under the Landlock launcher: writes
 * allowed only in a fresh per-turn scratch dir and /dev, and no reads of the
 * paths from {@link guardedReadDenials}, the real Codex home among them.
 * Codex runs with a shadow home in the scratch dir (see
 * guarded-codex-home.ts) whose auth.json the Hub writes after refreshing
 * the real login itself, without the refresh token. Throws
 * {@link CodexTokenRefreshError} when the login needs a refresh that fails.
 * `cleanup` copies back what may persist (with `keepRollouts`, the
 * session's rollouts) and removes the scratch dir.
 */
export async function landlockLaunch(
  bin: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  opts: LandlockLaunchOptions = {},
): Promise<{ bin: string; args: string[]; env: NodeJS.ProcessEnv; cleanup: () => void }> {
  const realCodexHome = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  const realAuth = await ensureFreshCodexAuth(realCodexHome, opts.refresh);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-review-scratch-'));
  const tmpDir = path.join(scratch, 'tmp');
  let shadow: GuardedCodexHome;
  try {
    fs.mkdirSync(tmpDir, { mode: 0o700 });
    shadow = prepareGuardedCodexHome(realCodexHome, path.join(scratch, 'codex-home'), {
      resumeThreadId: opts.resumeThreadId,
      keepRollouts: opts.keepRollouts,
      authJson: realAuth ? shadowAuthJson(realAuth, opts.refresh?.now?.()) : null,
    });
  } catch (err) {
    fs.rmSync(scratch, { recursive: true, force: true });
    throw err;
  }
  const writable = [scratch, '/dev'].filter((d) => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  });
  const denied = guardedReadDenials(env, realCodexHome);
  const readable = [
    ...(opts.cwd ? worktreeReadPaths(opts.cwd, [...denied.deny, ...denied.secrets]) : []),
    ...shadow.linked,
    ...(env.HOME ? [path.join(env.HOME, '.gitconfig'), path.join(env.HOME, '.config', 'git')] : []),
  ];
  // Codex's read-only sandbox also cuts network access; Landlock here does
  // not, so drop the credentials that could act over the network instead.
  const launchEnv = guardedLaunchEnv({ ...env, TMPDIR: tmpDir, CODEX_HOME: shadow.path });
  if (opts.hubReadKey) launchEnv.AGENT_HUB_API_KEY = opts.hubReadKey;
  // Python adds an existing user site dir to sys.path even when it cannot
  // read it, and then prints a traceback on every start.
  if (env.HOME && denied.deny.some((d) => isWithin(d, path.resolve(env.HOME!)))) {
    launchEnv.PYTHONNOUSERSITE = '1';
  }
  let cleaned = false;
  return {
    bin: 'python3',
    args: [
      '-I',
      LANDLOCK_EXEC_PATH,
      ...writable.flatMap((d) => ['--rw', d]),
      ...denied.deny.flatMap((d) => ['--deny-read', d]),
      ...denied.secrets.flatMap((d) => ['--secret', d]),
      ...readable.flatMap((d) => ['--ro', d]),
      '--',
      bin,
      ...argv,
    ],
    env: launchEnv,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        shadow.persist();
      } finally {
        removeTurnWrittenDir(scratch);
      }
    },
  };
}

/**
 * Remove a dir the guarded turn could fill with any number of entries
 * without walking it on the event loop: move it aside at once, then delete
 * it in the background.
 */
function removeTurnWrittenDir(dir: string): void {
  let target = dir;
  try {
    target = `${dir}.removing`;
    fs.renameSync(dir, target);
  } catch {
    target = dir;
  }
  void fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
}

export interface ReadAccessDecision {
  mode: ReviewerReadMode;
  /** The file the check read, repo-relative. */
  file: string;
  /** Set when `auto` fell back to guarded mode: what Codex's sandbox said. */
  sandboxError?: string;
}

/**
 * Decide how this reviewer engine reads the worktree, or throw
 * {@link ReviewerWorktreeUnreadableError} when nothing can.
 */
export async function checkReviewerReadAccess(args: {
  engine: SupportedEngine | string;
  cwd: string;
  setting: ReviewerSandboxSetting;
  codexBin: string;
  /** Codex is spawned with the bypass flag anyway (not used by reviewers today). */
  codexBypass?: boolean;
  env: NodeJS.ProcessEnv;
  preferredFiles?: readonly string[];
  spawnFn?: typeof spawn;
  log?: (msg: string) => void;
  now?: () => number;
  /** Who is kept read-only, for error text: `the reviewer` by default. */
  subject?: string;
  /** The setting that forced `sandbox`, for error text. */
  settingName?: string;
}): Promise<ReadAccessDecision> {
  const now = args.now ?? (() => Date.now());
  const subject = args.subject ?? 'the reviewer';
  const settingName = args.settingName ?? 'the reviewer sandbox mode';
  const file = pickReadCheckFile(args.cwd, args.preferredFiles ?? []);
  if (!file) {
    throw new ReviewerWorktreeUnreadableError(`no readable file found in ${args.cwd}`);
  }
  let expected: string;
  try {
    // Non-blocking: the worktree could swap the file for a FIFO after the stat.
    const fd = fs.openSync(
      path.join(args.cwd, file),
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    try {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(fd, buf, 0, 64, 0);
      expected = buf.subarray(0, n).toString();
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    throw new ReviewerWorktreeUnreadableError(
      `${file}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (args.engine !== 'codex-cli' || args.codexBypass) {
    return { mode: 'unsandboxed', file };
  }
  // Guarded mode only where the kernel enforces it; otherwise fail closed.
  const guarded = async (sandboxError?: string): Promise<ReadAccessDecision> => {
    const ll = await cachedProbe(
      `landlock:${process.platform}`,
      now,
      () =>
        probeLandlockLauncher({
          cwd: args.cwd,
          file,
          expected,
          env: args.env,
          spawnFn: args.spawnFn,
        }),
      () => true,
    );
    if (ll.status === 'ok') {
      return { mode: 'guarded', file, ...(sandboxError ? { sandboxError } : {}) };
    }
    const why = ll.status === 'denied' || ll.status === 'inconclusive' ? firstLine(ll.error) : '';
    throw new ReviewerWorktreeUnreadableError(
      sandboxError
        ? `Codex's read-only sandbox cannot run on this host (${sandboxError}), and the Landlock fallback that keeps ${subject} read-only is unavailable (${why})`
        : `the guarded mode needs Landlock to keep ${subject} read-only, and it is unavailable (${why})`,
    );
  };
  if (args.setting === 'guarded') return guarded();

  const result = await cachedProbe(
    `${process.platform}:${args.codexBin}`,
    now,
    () =>
      probeCodexSandboxRead({
        codexBin: args.codexBin,
        cwd: args.cwd,
        file,
        expected,
        env: args.env,
        spawnFn: args.spawnFn,
      }),
    // An inconclusive probe says nothing about the host; try again next time.
    (r) => r.status !== 'inconclusive',
  );
  if (result.status === 'ok') return { mode: 'sandbox', file };
  if (result.status === 'inconclusive') {
    args.log?.(
      `[reviewer-read-access] codex sandbox probe inconclusive, keeping the sandbox: ${result.error}`,
    );
    return { mode: 'sandbox', file };
  }
  if (args.setting === 'sandbox') {
    throw new ReviewerWorktreeUnreadableError(
      `Codex's read-only sandbox cannot run on this host (${firstLine(result.error)}), and ${settingName} is set to sandbox, so there is no fallback`,
    );
  }
  args.log?.(
    `[reviewer-read-access] codex sandbox denied on this host, trying guarded mode: ${firstLine(result.error)}`,
  );
  return guarded(firstLine(result.error));
}

function firstLine(text: string): string {
  return (text.split('\n').find((l) => l.trim()) ?? text).trim().slice(0, 300);
}

/** The notice prepended to a review that did not see the worktree. */
export function diffOnlyReviewNotice(reason: DiffOnlyReason, detail?: string | null): string {
  const why =
    reason === 'reads_failed'
      ? 'every file read the reviewer tried was refused by its sandbox'
      : `the reviewer could not read the worktree${detail ? ` (${detail})` : ''}`;
  return `**Diff-only review**: ${why}, so it reviewed the attached diff alone and did not check the code around it.`;
}
