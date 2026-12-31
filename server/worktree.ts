import { AsyncLocalStorage } from 'async_hooks';
import { execFile, exec } from 'child_process';
import { promisify } from 'util';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import {
  cp as cpAsync,
  link as linkAsync,
  lstat as lstatAsync,
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  readlink as readlinkAsync,
  rm as rmAsync,
  symlink as symlinkAsync,
} from 'fs/promises';
import path from 'path';
import { homedir } from 'os';
import { createRequire } from 'module';
import { createHash } from 'crypto';
import { parse as parseYaml } from 'yaml';
import config from './config.js';
import { execGit } from './git-exec.js';
import type { SessionRow } from './types.js';
import {
  classifyCloneUrl,
  buildAuthenticatedUrl,
  redactToken,
  redactAuthHeader,
  normalizeGitCloneAuthError,
  isGitAuthCloneFailure,
} from './clone-url-auth.js';
import { gitAuthArgsForGithubPat, resolveUserGithubToken } from './skill-credentials-github.js';
import { resolveOAuthAppCredentials } from './spawn-github-credentials.js';
import {
  rebaseOntoBase,
  restoreInterruptedReplay,
  type RebaseOntoBaseOptions,
} from './pre-push-rebase.js';
import { CURSOR_HUB_SESSION_RULE_GLOB } from './spawn-prompt-payload.js';
import { isExhaustionCode, isExhaustionOutput } from './transient-local-error.js';
import { sanitizeSpawnPythonEnv } from './spawn-python-env.js';
import { classifyWorktreeFailure } from './worktree-failure-cause.js';
import { WORKSPACES_ROOT } from './workspaces-root.js';
import { claimWorkspace, forgetWorkspace, workspaceOwner } from './workspace-ownership.js';
import { childEnvFromHub } from './child-env.js';
import { execDocker } from './docker-cli.js';
import { secondaryHubReason } from './second-hub.js';
import { isPathInside } from './db-safety.js';
import { mayChangeRecordedFolder } from './own-folders.js';

/**
 * Root for all per-session / per-process git clones the workspace manager
 * creates. Exported so callers (session-purge, tests) can construct or assert
 * on paths inside this root without re-deriving it.
 */
export { WORKSPACES_ROOT };

/**
 * Promisified `execFile` — used everywhere in this module instead of
 * `execSync` so git network I/O does not block the Node event loop.
 *
 * The whole `getOrCreateProcessWorktree` / `ensureSessionWorkspace` graph runs
 * at the top of every scheduled process run (background agents, Finalize).
 * Synchronous git calls there
 * froze the loop for up to ~60s under network slowness, which manifested as
 * the node-cron `missed execution` warning bursts on PID 19954.
 */
const execFileP = promisify(execFile);
const execP = promisify(exec);

/**
 * Host-side path of {@link WORKSPACES_ROOT}, used only by the privileged-removal
 * escalation in {@link forceRemoveWorkspaceTree}.
 *
 * The Hub container bind-mounts the host's workspaces directory at
 * `WORKSPACES_ROOT`. Preview / finalize compose stacks write artifacts into that
 * mount as uid 0 (`.agent-hub-preview/data`, `.angular/cache`, `__pycache__`),
 * so the `node`-uid Hub process cannot unlink them — `rmSync(..., {force:true})`
 * surfaces `EACCES` (force only swallows `ENOENT`). The orphan dirs then never
 * get reclaimed and accumulate, so each synchronous sweep walks more trees and
 * blocks the event loop longer (observed: a ~100s stall → `node-cron` missed
 * execution bursts → nginx 504s, and a 234 GB / 130-dir workspace pile).
 *
 * To delete those root-owned leftovers we spawn a throwaway root container with
 * the SAME host directory mounted and `rm -rf` the subtree there. That needs the
 * host path, which differs from the in-container path. Defaults to the
 * production bind source; override with `AGENT_HUB_HOST_WORKSPACES_ROOT` (set it
 * equal to `WORKSPACES_ROOT` on bare-metal / dev where they coincide).
 */
const HOST_WORKSPACES_ROOT: string =
  process.env.AGENT_HUB_HOST_WORKSPACES_ROOT?.trim() || '/var/lib/agent-hub/workspaces';

/** Tiny always-available image for the privileged-removal escalation. */
const FORCE_RM_IMAGE: string = process.env.AGENT_HUB_FORCE_RM_IMAGE?.trim() || 'alpine:3';

/**
 * When `1`, the docker-root escalation is skipped (stage 1 `rm -rf` only). Set in
 * unit tests so the sweep never shells out to docker; production leaves it unset.
 */
const FORCE_RM_DOCKER_DISABLED: boolean = process.env.AGENT_HUB_DISABLE_FORCE_RM_DOCKER === '1';

/** Hard cap on any single `rm` / `docker run` removal so a wedged unlink can't hang the sweep. */
const FORCE_RM_TIMEOUT_MS = 120_000;

/** How many orphan trees the sweep removes concurrently — bounded so the disk isn't thrashed. */
const WORKSPACE_CLEANUP_CONCURRENCY = 3;

/**
 * Remove a workspace subtree off the event loop, escalating to a privileged
 * container when the `node`-uid `rm` cannot unlink container-written artifacts.
 *
 * Stage 1 — spawn `rm -rf` as a child process (async; never blocks the loop,
 * even for a multi-GB `node_modules` tree). Clears everything owned by `node`.
 *
 * Stage 2 — if anything survives (the `EACCES` root-owned leftovers described on
 * {@link HOST_WORKSPACES_ROOT}), spawn a throwaway root container with the host
 * workspaces dir mounted and `rm -rf` the subtree there. Best-effort: logs and
 * returns `false` if docker is unavailable rather than throwing.
 *
 * Returns `true` iff an existing path was removed (matching
 * {@link removeWorkspace}'s "something was actually unlinked" contract); `false`
 * for empty input, a path outside the managed root, a missing path, or a
 * removal that left the tree behind.
 */
export async function forceRemoveWorkspaceTree(fullPath: string): Promise<boolean> {
  if (!fullPath) return false;

  // Path-safety: must live strictly inside the managed root. A bare equality to
  // the root itself is also rejected — we never remove the root.
  if (!fullPath.startsWith(WORKSPACES_ROOT + path.sep)) {
    console.warn(`[Workspace] Refusing to force-remove path outside managed root: ${fullPath}`);
    return false;
  }
  if (!existsSync(fullPath)) return false;
  if (!mayRemove(fullPath)) return false;

  // Stage 1: async `rm -rf` as the node user.
  try {
    await execFileP('rm', ['-rf', '--', fullPath], { timeout: FORCE_RM_TIMEOUT_MS });
  } catch {
    // Ignore — fall through to the existence check; a partial failure (EACCES on
    // a root-owned subpath) leaves the dir present and triggers escalation.
  }
  if (!existsSync(fullPath)) {
    forgetWorkspace(fullPath);
    return true;
  }

  // Stage 2: privileged escalation for root-owned leftovers. Not for a second Hub:
  // the host folder this mounts is the live Hub's, whatever root this Hub uses.
  if (!FORCE_RM_DOCKER_DISABLED && !secondaryHubReason()) {
    const rel = path.relative(WORKSPACES_ROOT, fullPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      // Can't happen given the prefix guard above, but never hand docker a path
      // that could escape the mounted root.
      console.warn(`[Workspace] Skipping escalation — unexpected relative path: ${rel}`);
    } else {
      const containerTarget = path.posix.join('/ws', rel.split(path.sep).join('/'));
      try {
        await execDocker(
          [
            'run',
            '--rm',
            '-v',
            `${HOST_WORKSPACES_ROOT}:/ws`,
            FORCE_RM_IMAGE,
            'rm',
            '-rf',
            '--',
            containerTarget,
          ],
          { timeout: FORCE_RM_TIMEOUT_MS },
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[Workspace] Privileged remove failed for ${fullPath}:`, message);
      }
    }
  }

  forgetWorkspace(fullPath);
  return !existsSync(fullPath);
}

/** Only this Hub's own folders are removed, whoever asks and whatever its settings. */
function mayRemove(folder: string): boolean {
  const owner = workspaceOwner(folder);
  if (owner === 'own') return true;
  console.warn(
    `[Workspace] Keeping ${folder}: ${owner === 'other' ? 'another Hub made it' : 'this Hub has no record of making it'}`,
  );
  return false;
}

/**
 * Async, EACCES-resilient sibling of {@link removeWorkspace}. Same
 * `WORKSPACES_ROOT` safety contract and `true`-only-when-unlinked return, but
 * routes through {@link forceRemoveWorkspaceTree} so it (a) never blocks the
 * event loop and (b) reclaims root-owned container artifacts the sync version
 * leaves behind. Preferred by `session-purge.ts`.
 */
export async function removeWorkspaceAsync(workspacePath: string): Promise<boolean> {
  const removed = await forceRemoveWorkspaceTree(workspacePath);
  if (removed) console.log(`[Workspace] Removed: ${workspacePath}`);
  return removed;
}

/** Written in the session clone when an awaited dependency install fails; reuse opens fail fast instead of repeating the install timeout. */
export const SESSION_DEPENDENCY_INSTALL_FAILURE_MARKER = '.agent-hub-dependency-install-failed';

/** Thrown when {@link setupDependencies} is asked to await an install that fails so callers can invoke {@link OnFailureFn} and skip returning a falsely-ready worktree path. */
export class SessionDependencyInstallError extends Error {
  override readonly name = 'SessionDependencyInstallError';
  constructor(message: string) {
    super(message);
  }
}

function dependencyInstallFailureMarkerPath(cloneDir: string): string {
  return path.join(cloneDir, SESSION_DEPENDENCY_INSTALL_FAILURE_MARKER);
}

function readDependencyInstallFailureMarker(cloneDir: string): string | null {
  const p = dependencyInstallFailureMarkerPath(cloneDir);
  if (!existsSync(p)) return null;
  try {
    const text = readFileSync(p, 'utf8').trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

function writeDependencyInstallFailureMarker(cloneDir: string, reason: string): void {
  const line = reason.replace(/\r?\n/g, ' ').slice(0, 4000);
  writeFileSync(dependencyInstallFailureMarkerPath(cloneDir), `${line}\n`, 'utf8');
}

export function clearDependencyInstallFailureMarker(cloneDir: string): void {
  try {
    unlinkSync(dependencyInstallFailureMarkerPath(cloneDir));
  } catch {
    /* noop */
  }
}

/** Session clones await install so Husky / lint-staged can run before the first commit. */
const SESSION_INSTALL_TIMEOUT_MS = 600_000;

/** Fire-and-forget installs for heartbeat/cron process clones stay bounded. */
const BACKGROUND_INSTALL_TIMEOUT_MS = 120_000;

/**
 * Short-op timeout (ms) — applied to all metadata-only git commands
 * (`rev-parse`, `remote get-url`, `config`, `symbolic-ref`, `checkout`, …).
 * 5s is generous for any local git plumbing call; if we exceed it, something
 * is wedged (auth prompt, hung SSH agent, frozen filesystem) and we want to
 * fail fast rather than block agents.
 */
const SHORT_GIT_TIMEOUT_MS = 5000;

/**
 * Fetch timeout (ms) — applied to `git fetch origin --quiet` on the reuse
 * path. 30s is a balance between transient network blips (which fetch
 * tolerates) and avoiding the historical multi-minute stalls when DNS or
 * the remote was unreachable.
 */
const FETCH_TIMEOUT_MS = 30000;

/**
 * Clone timeout (ms) — applied to `git clone --depth 1`. Larger than fetch
 * because a fresh shallow clone may transfer a few MB of objects on first
 * use, especially for repos with a large `.git/objects` set.
 */
const CLONE_TIMEOUT_MS = 60000;

/**
 * Maximum number of `git clone` attempts before giving up. The first attempt
 * counts, so a value of 3 means "1 try + up to 2 retries".
 */
const MAX_CLONE_ATTEMPTS = 3;

/**
 * Base delay (ms) for the exponential backoff between clone retries.
 * Schedule with factor 3: attempt 1 fail -> wait ~500ms; attempt 2 fail ->
 * wait ~1500ms (plus jitter). Caps the worst-case retry window at ~6s on
 * top of the per-attempt CLONE_TIMEOUT_MS budget.
 */
const CLONE_RETRY_BASE_MS = 500;

/**
 * Stderr/message patterns that indicate a *transient* git clone failure
 * (network blip, GitHub returning HTTP 5xx, peer hangup, connection reset,
 * connect timeout). Retrying these usually succeeds within 1-2 attempts.
 *
 * Sample lines we want to match:
 *   error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500
 *   fatal: expected 'packfile'
 *   remote: Internal Server Error
 *   fatal: the remote end hung up unexpectedly
 *   fatal: early EOF
 *
 * `BUG: refs/files-backend.c:NNNN: initial ref transaction called with existing
 * refs` is in this list too. It is not a network blip: it fires when something
 * wrote refs into the destination while `git clone` was still running, so the
 * clone's *initial* ref transaction found refs it was about to create (see
 * `files_initial_transaction_commit`). `withKeyedLock` now serialises workspace
 * setup per session so that race should not recur, but the failure is still
 * retryable — and classifying it as transient is what makes `cloneWithRetry`
 * run `cleanupPartialClone` between attempts. Without that, git's `BUG()` path
 * aborts via SIGABRT *without* running its own junk-dir cleanup, leaving a
 * half-built `.git` that poisons the session directory permanently.
 */
const TRANSIENT_CLONE_PATTERNS: ReadonlyArray<RegExp> = [
  /RPC failed/i,
  /HTTP\s+5\d\d/i,
  /Internal Server Error/i,
  /expected ['"]?packfile['"]?/i,
  /early EOF/i,
  /fetch-pack: unexpected disconnect/i,
  /index-pack failed/i,
  /the remote end hung up unexpectedly/i,
  /\bECONNRESET\b/,
  /\bETIMEDOUT\b/,
  /\bENETUNREACH\b/,
  /\bEAI_AGAIN\b/,
  /Connection reset by peer/i,
  /Connection timed out/i,
  /Could not resolve host/i,
  /BUG: refs\/files-backend/i,
  /initial ref transaction called with existing refs/i,
];

/**
 * Patterns that indicate a *non-transient* failure where retrying is
 * pointless (and possibly harmful, e.g. burning auth attempts). Checked
 * before TRANSIENT_CLONE_PATTERNS so an HTTP 401 carrying "RPC failed"
 * still fails fast.
 */
const NON_TRANSIENT_CLONE_PATTERNS: ReadonlyArray<RegExp> = [
  /HTTP\s+40\d/i, // 401, 403, 404, 405, ...
  /Authentication failed/i,
  /could not read Username/i,
  /Repository not found/i,
  /access denied/i,
  /Permission denied \(publickey\)/i,
  /destination path .* already exists and is not an empty directory/i,
  /not a valid repository/i,
  /does not appear to be a git repository/i,
];

/**
 * Heuristic: did this clone failure look like a transient remote-side issue
 * (HTTP 5xx, RPC reset, peer hangup) that's worth retrying?
 *
 * The check inspects the full error string — `runGit` rejects with the
 * `child_process` ExecFileException whose `message` already includes the
 * captured stderr — so we don't need to wire `stderr` through separately.
 */
function isTransientCloneError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  // Some Node ExecFileException objects also carry .stderr / .stdout — fold
  // those in too, in case the runtime ever stops appending them to .message.
  const e = err as { stderr?: unknown; stdout?: unknown } | null;
  const haystack = [message, String(e?.stderr ?? ''), String(e?.stdout ?? '')].join('\n');
  if (NON_TRANSIENT_CLONE_PATTERNS.some((p) => p.test(haystack))) return false;
  return TRANSIENT_CLONE_PATTERNS.some((p) => p.test(haystack));
}

type GitRunner = (args: string[], opts?: RunGitOptions) => Promise<string>;

interface RetryOptions {
  /** Override the runner (test seam — production path uses `runGit`). */
  runner?: GitRunner;
  /** Override the inter-attempt delay (test seam — production uses setTimeout). */
  sleep?: (ms: number) => Promise<void>;
}

interface CloneRetryOptions extends RetryOptions {
  /** Override the post-failure cleanup (test seam). */
  cleanup?: (cloneDir: string) => void;
}

/**
 * Resolve the user id whose GitHub token should be used to clone /
 * fetch the session worktree.
 *
 *   1. **`sessionOwnerId`** — when the session has a persisted owner
 *      (chat, autonomous dispatch with a real card creator, kanban
 *      assign), that user pays for their own work.
 *   2. **Repo-aware Owner probe** — when the session is system-spawned
 *      (`owner_user_id` is NULL, e.g. PR reviewer, fan-out, bug-report
 *      intake) AND we know the project's `githubRepo`, ask
 *      `resolveOwnerWithRepoAccess` for an Owner whose stored token
 *      actually has access. This is the fix for the "first user wins
 *      even when their OAuth scope can't see the repo" bug that broke
 *      the reviewer pipeline for ~2 days. When no Owner probes 2xx the
 *      helper returns `null` — there is no org-owner fallback.
 *   3. **`null`** — no real Owner with repo access could be determined.
 *      The clone runs without injected creds and surfaces a clear
 *      "Authentication failed" rather than borrowing an arbitrary
 *      Owner's GitHub identity.
 */
/** Shared PAT/OAuth resolution for session and process (heartbeat/cron) clones. */
async function resolveProcessWorktreeAuth(githubRepo?: string | null): Promise<{
  userToken: string | null;
  authArgs: string[];
  tokenOwnerId: string | null;
}> {
  const tokenOwnerId = await resolveWorktreeTokenOwnerId(null, githubRepo ?? null);
  const userToken: string | null = await resolveUserGithubToken(tokenOwnerId, {
    oauthCredentials: resolveOAuthAppCredentials(config),
  });
  const authArgs: string[] = userToken ? gitAuthArgsForGithubPat(userToken) : [];
  return { userToken, authArgs, tokenOwnerId };
}

async function resolveWorktreeTokenOwnerId(
  sessionOwnerId: string | null,
  githubRepo?: string | null,
): Promise<string | null> {
  if (sessionOwnerId) return sessionOwnerId;
  try {
    if (githubRepo && githubRepo.trim()) {
      const probe = await import('./repo-aware-token.js');
      const userId = await probe.resolveOwnerWithRepoAccess(githubRepo);
      if (userId) return userId;
    }
    // No org-owner fallback — no real Owner with repo access.
    return null;
  } catch {
    return null;
  }
}

/**
 * Generic transient-retry loop shared by clone and fetch paths.
 *
 * Retries up to `MAX_CLONE_ATTEMPTS` times when the failure stderr matches a
 * known transient pattern. Bails out immediately on non-transient errors
 * (auth, repository-not-found, etc.). Between attempts, an optional
 * `betweenAttempts` hook runs (used by clone to nuke the partial directory).
 *
 * Returns the runner's stdout from the successful attempt.
 */
async function withTransientRetry(
  args: string[],
  opts: RunGitOptions,
  retryOpts: RetryOptions & {
    label: 'clone' | 'fetch';
    betweenAttempts?: () => void;
  },
): Promise<string> {
  const runner = retryOpts.runner ?? runGit;
  const sleep =
    retryOpts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_CLONE_ATTEMPTS; attempt++) {
    try {
      return await runner(args, opts);
    } catch (err: unknown) {
      lastErr = err;
      const transient = isTransientCloneError(err);
      if (!transient || attempt === MAX_CLONE_ATTEMPTS) {
        throw err;
      }

      retryOpts.betweenAttempts?.();

      const baseDelay = CLONE_RETRY_BASE_MS * Math.pow(3, attempt - 1);
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = baseDelay + jitter;
      const summary = (err instanceof Error ? err.message : String(err)).split('\n')[0];
      console.warn(
        `[Workspace] Transient ${retryOpts.label} failure (attempt ${attempt}/${MAX_CLONE_ATTEMPTS}): ${summary}; retrying in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }
  // Defensive — loop above always either returns or throws.
  throw lastErr;
}

/**
 * Run `git clone …` with retry-on-transient-failure.
 *
 * Retries up to `MAX_CLONE_ATTEMPTS` times when the failure stderr matches a
 * known transient pattern (HTTP 5xx from the remote, RPC reset, peer hangup,
 * connection reset/timeout). Backs off with exponential delay + jitter
 * between attempts. Bails out immediately on auth failures, "repository not
 * found", "destination path already exists", and any error not classified
 * as transient.
 *
 * Between retries, the partial clone directory is removed so the next
 * attempt isn't blocked by a half-populated tree from the previous failure.
 */
async function cloneWithRetry(
  args: string[],
  opts: RunGitOptions,
  cloneDir: string,
  retryOpts: CloneRetryOptions = {},
): Promise<void> {
  const cleanup = retryOpts.cleanup ?? cleanupPartialClone;
  await withTransientRetry(args, opts, {
    runner: retryOpts.runner,
    sleep: retryOpts.sleep,
    label: 'clone',
    // Wipe whatever the failed attempt left behind so the next clone
    // doesn't see "destination path already exists".
    betweenAttempts: () => cleanup(cloneDir),
  });
}

/**
 * Run `git fetch …` with retry-on-transient-failure.
 *
 * Same retry policy as `cloneWithRetry`, but without directory cleanup —
 * the local clone is intact, only the network fetch failed. Targets the
 * reuse path in `getOrCreateProcessWorktree` and `ensureSessionWorkspace`,
 * where a transient `fatal: expected 'packfile'` or HTTP 5xx from GitHub
 * was previously eaten with a single warn-and-continue.
 *
 * Resolves on success, rejects with the final attempt's error if every
 * retry exhausts the budget. Callers that prefer "log and continue with the
 * stale tree" semantics should wrap in try/catch (see the existing reuse
 * sites — they intentionally tolerate fetch failure).
 */
async function fetchWithRetry(
  args: string[],
  opts: RunGitOptions,
  retryOpts: RetryOptions = {},
): Promise<void> {
  await withTransientRetry(args, opts, {
    runner: retryOpts.runner,
    sleep: retryOpts.sleep,
    label: 'fetch',
  });
}

/**
 * Fully remove a partial clone directory between retry attempts. Unlike
 * `removeZombieCloneDir` (which only acts when there's no `.git` inside),
 * this one is unconditional because a `git clone` that failed partway
 * through pack-file fetch may have left a `.git` directory in place.
 */
function cleanupPartialClone(cloneDir: string): void {
  if (!existsSync(cloneDir) || workspaceOwner(cloneDir) === 'other') return;
  try {
    rmSync(cloneDir, { recursive: true, force: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Failed to clean partial clone ${cloneDir}:`, message);
  }
}

/**
 * Fail-fast git environment.
 *
 * - `GIT_TERMINAL_PROMPT=0` — never prompt for credentials. Without this,
 *   git silently waits on stdin for a username/password when an
 *   authenticated remote rejects credentials, which produces an event-loop
 *   stall that only ends at the configured timeout.
 * - `GIT_SSH_COMMAND` — for SSH remotes, refuse interactive prompts
 *   (`BatchMode=yes`), refuse host-key prompts (`StrictHostKeyChecking=accept-new`
 *   would still be interactive on first contact — `BatchMode=yes` already
 *   forces SSH to fail rather than prompt), and cap the TCP connect at 5s.
 *
 * Merged on top of `process.env` so PATH / HOME / GIT_* overrides from the
 * caller still apply.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...childEnvFromHub(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=5',
  };
}

interface RunGitOptions {
  cwd?: string;
  timeoutMs?: number;
}

/**
 * Run `git <args>` via `execFile` with the fail-fast env and a short
 * default timeout. Returns trimmed stdout. Rejects on non-zero exit /
 * timeout — callers that want to silently swallow the error wrap this in
 * try/catch (mirrors the previous `execSync` + try/catch shape).
 */
async function runGit(args: string[], opts: RunGitOptions = {}): Promise<string> {
  try {
    const { stdout } = await execGit(args, {
      cwd: opts.cwd,
      env: gitEnv(),
      timeout: opts.timeoutMs ?? SHORT_GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.toString().trim();
  } catch (err: unknown) {
    noteHostExhaustion(err);
    throw err;
  }
}

/**
 * The host could not start or finish a command (no processes, no memory), so
 * provisioning stopped. Nothing is wrong with the project or the session: the
 * same call can succeed a minute later, and callers must not record a lasting
 * failure for it.
 */
export class HostExhaustedError extends Error {
  constructor(detail: string) {
    super(`The host is out of processes or memory, try again shortly: ${redactGitSecrets(detail)}`);
    this.name = 'HostExhaustedError';
  }
}

/**
 * Whether any command of the current provisioning call hit host exhaustion.
 * Recorded where commands run, because many helpers between there and the
 * fallback decision swallow the error or reduce it to a message.
 */
const hostExhaustionScope = new AsyncLocalStorage<{ exhausted: boolean }>();

/**
 * Our own timeouts (`killed`) do not count: a clone or install that is simply
 * too slow would time out again on every retry.
 */
function isHostExhaustion(err: unknown): boolean {
  const e = err as {
    code?: string | number;
    killed?: boolean;
    signal?: string | null;
    stderr?: string | Buffer;
    message?: string;
  } | null;
  if (isExhaustionCode(e?.code)) return true;
  if (e?.signal && !e.killed) return true;
  return isExhaustionOutput(String(e?.stderr || e?.message || ''));
}

/** Record `err` for the current provisioning call when it is host exhaustion. */
function noteHostExhaustion(err: unknown): boolean {
  const exhausted = isHostExhaustion(err);
  if (exhausted) markHostExhausted();
  return exhausted;
}

function markHostExhausted(): void {
  const scope = hostExhaustionScope.getStore();
  if (scope) scope.exhausted = true;
}

function hostExhausted(): boolean {
  return hostExhaustionScope.getStore()?.exhausted === true;
}

/**
 * Strips credentials git echoes back, whoever they belong to: auth headers and
 * URL userinfo. A checkout's origin can carry a token no caller knows about.
 */
function redactGitSecrets(text: string): string {
  return redactAuthHeader(text).replace(/(https?:\/\/)[^/\s]+@/gi, '$1***@');
}

/** `detail` reaches the chat. A token known only to the caller must already be out of it. */
function throwIfHostExhausted(detail: string): void {
  if (hostExhausted()) throw new HostExhaustedError(detail);
}

/**
 * The one place that decides how a provisioning call ends. Reuse, fresh clone
 * and every fallback return through here, so none of them can report success
 * (a stale or half set up workspace, or the shared checkout) after a command
 * could not run. Checks elsewhere only stop side effects that cannot be undone
 * once made: a lasting failure report, a recorded worktree, a rebase.
 */
async function runProvisioning<T>(provision: () => Promise<T>): Promise<T> {
  return hostExhaustionScope.run({ exhausted: false }, async () => {
    let result: T;
    try {
      result = await provision();
    } catch (err: unknown) {
      // In-process filesystem calls hit the limits without passing a git runner.
      noteHostExhaustion(err);
      if (err instanceof HostExhaustedError || !hostExhausted()) throw err;
      throw new HostExhaustedError(err instanceof Error ? err.message : String(err));
    }
    throwIfHostExhausted('workspace setup was interrupted');
    return result;
  });
}

/**
 * Git could not say whether a directory is a repository. The directory may
 * well be a healthy checkout, so it must never be deleted on this error.
 */
export class GitProbeError extends Error {
  constructor(dir: string, detail: string) {
    super(`Could not check whether ${dir} is a git repo, leaving it untouched: ${detail}`);
    this.name = 'GitProbeError';
  }
}

/**
 * Whether `dir` is a git repo, as answered by git itself. `false` only when
 * git ran and said "not a git repository"; any other failure (git could not
 * be started, was killed, refused the directory) throws {@link GitProbeError}.
 * Use this, not {@link isGitRepo}, wherever `false` leads to a delete.
 */
export async function probeGitRepo(dir: string): Promise<boolean> {
  try {
    await execGit(['rev-parse', '--git-dir'], {
      cwd: dir,
      // The verdict is read from git's message, so it must not be translated.
      env: { ...gitEnv(), LC_ALL: 'C' },
      timeout: SHORT_GIT_TIMEOUT_MS,
    });
    return true;
  } catch (err: unknown) {
    const e = err as {
      code?: string | number;
      killed?: boolean;
      stderr?: string | Buffer;
      message?: string;
    };
    const stderr = String(e.stderr ?? '').trim();
    if (e.code === 128 && /^fatal: not a git repository/m.test(stderr)) return false;
    // This local lookup takes milliseconds, so a timeout means a starved host.
    if (e.killed) markHostExhausted();
    else noteHostExhaustion(err);
    throw new GitProbeError(dir, stderr || e.message || String(err));
  }
}

/** Best-effort form of {@link probeGitRepo}: an inconclusive probe reads as `false`. */
export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    return await probeGitRepo(dir);
  } catch {
    return false;
  }
}

async function getRemoteUrl(cwd: string): Promise<string | null> {
  try {
    return await runGit(['remote', 'get-url', 'origin'], { cwd });
  } catch {
    return null;
  }
}

/**
 * Heal a clone's `origin` to point at the project's Agent Hub-hosted bare
 * repo. Clones created BEFORE a project enabled git hosting still carry
 * the old GitHub origin — without this, their pushes (auto-git "Create
 * PR", session commits) keep landing on GitHub. Called on every worktree
 * ensure/reuse for hosted projects; cheap no-op when origin already
 * matches, and for a checkout a second Hub only knows from a copied database.
 * Best-effort: never throws, returns the redacted error or null.
 */
export async function ensureOriginPointsAtHostedRepo(
  dir: string,
  hostedBarePath: string,
): Promise<string | null> {
  try {
    const current = await getRemoteUrl(dir);
    if (current === hostedBarePath || !mayChangeRecordedFolder(dir)) return null;
    await runGit(['remote', current ? 'set-url' : 'add', 'origin', hostedBarePath], { cwd: dir });
    console.log(`[Workspace] origin → hosted repo for ${dir} (was ${current ?? '(none)'})`);
    return null;
  } catch (err: unknown) {
    const message = redactGitSecrets(err instanceof Error ? err.message : String(err));
    console.warn(`[Workspace] origin heal failed for ${dir}: ${message}`);
    return message;
  }
}

function projectSlug(projectCwd: string): string {
  return path.basename(projectCwd).replace(/[^a-zA-Z0-9_-]/g, '-');
}

/**
 * Folder under `WORKSPACES_ROOT` for a project's clones. Projects the Hub sets up
 * itself all live in `<projects>/<id>/workspace`, the Hub's own project included,
 * so for those the folder above names the project.
 */
function projectDirName(projectCwd: string): string {
  const name = projectSlug(projectCwd);
  const parent = projectSlug(path.dirname(path.resolve(projectCwd)));
  return name === 'workspace' && parent ? `${parent}-workspace` : name;
}

/** The project's folder, and the one its clones went to when only the last part of the path counted. */
function projectWorkspaceDirs(projectCwd: string): string[] {
  const names = new Set([projectDirName(projectCwd), projectSlug(projectCwd)]);
  return [...names].map((name) => path.join(WORKSPACES_ROOT, name));
}

/** Where a clone lives: where it already is, else in the project's folder. */
function cloneDirFor(projectCwd: string, entry: string): string {
  const candidates = projectWorkspaceDirs(projectCwd).map((dir) => path.join(dir, entry));
  return candidates.find((dir) => existsSync(dir)) ?? candidates[0]!;
}

/**
 * If the cloned repo ships a `.husky/` directory, point `core.hooksPath` at it.
 *
 * Husky's `prepare` script only wires `core.hooksPath` during `npm install`,
 * and **process** worktree creation (heartbeats / crons) still does not await
 * install (see {@link setupDependencies} with `awaitInstall: false`). Session
 * clones also use non-blocking install at clone/reuse time; call
 * {@link ensureSessionWorktreeDependenciesInstalled} immediately before
 * `git commit` / the `changes_ready` banner so eslint and Husky hooks exist
 * when publishing.
 *
 * **Assumes husky v9+** — the shipped hook scripts are self-contained and do
 * not source `.husky/_/husky.sh`. Husky v8 and earlier sourced that helper
 * from the `husky` npm package, so pre-commit would error in a worktree
 * whose `node_modules` don't have husky installed. The hub repo uses v9+.
 *
 * Idempotent: safe to call on reuse. Non-fatal — logs and continues on error.
 */
async function enableHuskyHooks(cloneDir: string): Promise<void> {
  try {
    if (!existsSync(path.join(cloneDir, '.husky'))) return;
    await runGit(['config', 'core.hooksPath', '.husky'], { cwd: cloneDir });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Failed to enable husky hooks in ${cloneDir}:`, message);
  }
}

/**
 * Marker line that opens the Agent-Hub-managed block appended to a clone's
 * `.git/info/exclude`. Used to detect (and avoid duplicating) the block on
 * reuse.
 */
const GIT_EXCLUDE_MARKER = '# agent-hub: keep Agent-Hub-injected Claude settings out of git status';

/**
 * Paths Agent Hub itself writes into a worktree that must never surface as an
 * uncommitted change. `.claude/settings.json` carries the session-scoped Stop
 * hook + format guard we inject on every claude-code spawn
 * (see {@link ../server/hooks.ts writeHooksConfig}); the other two are
 * Claude Code's own local state / the retired MCP config file.
 */
const GIT_EXCLUDE_PATHS = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/mcp-config.json',
  CURSOR_HUB_SESSION_RULE_GLOB,
] as const;

/**
 * Given the current contents of a `.git/info/exclude` file, return the new
 * contents with the Agent-Hub-managed paths present, or `null` when every
 * managed path is already listed (so the caller can skip the write).
 *
 * When the marker exists but the block predates a newly-introduced managed path
 * (e.g. the Cursor session rule added to an already-excluded worktree), the
 * missing paths are appended so the Hub-owned file can never surface as an
 * untracked/committable change in a reused worktree.
 */
export function computeGitExcludeContent(existing: string): string | null {
  const lines = existing.split(/\r?\n/);
  const hasMarker = lines.includes(GIT_EXCLUDE_MARKER);
  const missing = GIT_EXCLUDE_PATHS.filter((p) => !lines.includes(p));
  if (hasMarker) {
    if (missing.length === 0) return null;
    // Marker already present: append only the paths it lacks. Their exact
    // location in the file is irrelevant to git; grouping under the marker is
    // cosmetic, so a plain append keeps this simple and idempotent.
    const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    return existing + sep + missing.join('\n') + '\n';
  }
  const block = [GIT_EXCLUDE_MARKER, ...GIT_EXCLUDE_PATHS].join('\n');
  if (existing.length === 0) return block + '\n';
  const sep = existing.endsWith('\n') ? '' : '\n';
  return existing + sep + block + '\n';
}

/**
 * Keep Agent-Hub-injected Claude settings files out of `git status` for a
 * clone by appending them to the repo's local `.git/info/exclude`. This is a
 * local, never-committed ignore file, so it applies "by default for all
 * projects" without touching the project's tracked `.gitignore`. It only
 * affects *untracked* files — a repo that deliberately commits
 * `.claude/settings.json` is unaffected.
 *
 * Idempotent (guarded by {@link GIT_EXCLUDE_MARKER}) and best-effort: a missing
 * repo, permissions error, or unusual git layout logs and continues so it can
 * never block clone setup.
 */
async function ensureAgentHubGitExclude(cloneDir: string): Promise<void> {
  try {
    // `--git-path info/exclude` resolves the correct location for both plain
    // clones and linked worktrees without us hand-assembling the path.
    const rel = (
      await runGit(['rev-parse', '--git-path', 'info/exclude'], { cwd: cloneDir })
    ).trim();
    if (!rel) return;
    const excludePath = path.isAbsolute(rel) ? rel : path.join(cloneDir, rel);
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf-8') : '';
    const next = computeGitExcludeContent(existing);
    if (next === null) return;
    mkdirSync(path.dirname(excludePath), { recursive: true });
    writeFileSync(excludePath, next, 'utf-8');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Failed to write git exclude in ${cloneDir}:`, message);
  }
}

/**
 * Copy git user.name and user.email from a source repo (or global config)
 * into a newly-cloned directory so that `git commit` works without a global identity.
 */
async function copyGitUserConfig(sourceCwd: string, targetCwd: string): Promise<void> {
  const keys = ['user.name', 'user.email'] as const;
  for (const key of keys) {
    try {
      // Try source repo's local config first, then falls back to global
      const value = await runGit(['config', key], { cwd: sourceCwd });
      if (value) {
        await runGit(['config', key, value], { cwd: targetCwd });
      }
    } catch {
      // Key not set anywhere — skip
    }
  }
}

/** Claim a clone's folder. False when it is there already and is not this Hub's. */
function claimCloneDir(cloneDir: string): boolean {
  const existed = existsSync(cloneDir);
  const owner = claimWorkspace(cloneDir);
  return owner === 'own' || (owner === 'unknown' && !existed);
}

/**
 * The folder for a process clone. These are reset on every use, so one that is
 * not this Hub's is left alone and a numbered one is used instead.
 */
function claimProcessClone(projectCwd: string, safeName: string): string {
  for (let n = 1; n <= 20; n++) {
    const cloneDir = cloneDirFor(projectCwd, n === 1 ? safeName : `${safeName}-${n}`);
    if (claimCloneDir(cloneDir)) return cloneDir;
  }
  throw new Error(`No folder for ${safeName}: this Hub made none of the existing ones`);
}

function assertMayChangeFolder(projectCwd: string): void {
  if (mayChangeRecordedFolder(projectCwd)) return;
  throw new Error(
    `Not setting up ${projectCwd}: ${secondaryHubReason()}, and that is not its folder`,
  );
}

function ensureWorkspaceDir(projectCwd: string): string {
  const dir = path.join(WORKSPACES_ROOT, projectDirName(projectCwd));
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Tail of the in-flight chain for each workspace key. Entries are deleted as
 * soon as the last waiter drains, so this never grows with session count.
 */
const workspaceLocks = new Map<string, Promise<unknown>>();

/**
 * Serialise `fn` against every other call sharing `key`.
 *
 * Workspace setup is *not* idempotent under concurrency. `ensureSessionWorkspace`
 * and `getOrCreateProcessWorktree` both branch on "does a clone already exist
 * here?" and then either clone or fetch-and-reuse. Two overlapping calls for the
 * same session would each pick a branch against the same directory: one starts
 * `git clone`, the other sees the `.git` that clone just created, concludes the
 * clone is done, and fetches into it. The fetch writes `refs/remotes/origin/*`,
 * and the still-running clone then aborts in `initial_ref_transaction_commit`
 * with `BUG: refs/files-backend.c:NNNN: initial ref transaction called with
 * existing refs`, leaving a half-built repo behind.
 *
 * This is a mutex, not a promise-dedupe: each caller runs its own body with its
 * own arguments (they differ — `prBaseBranch`, `installCommand`, callbacks), it
 * just runs after the previous one finishes rather than alongside it. The second
 * caller then correctly observes a completed clone and takes the reuse path.
 *
 * A rejecting `fn` does not poison the chain: successors run regardless of how
 * their predecessor settled.
 */
async function withKeyedLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = workspaceLocks.get(key) ?? Promise.resolve();
  // `then(fn, fn)` runs `fn` whether the predecessor fulfilled or rejected.
  const current = prev.then(fn, fn);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  workspaceLocks.set(key, tail);
  try {
    return await current;
  } finally {
    // Only clear when nobody queued behind us, so a later waiter still chains.
    if (workspaceLocks.get(key) === tail) workspaceLocks.delete(key);
  }
}

/**
 * Marker file written inside the git dir once `git clone` has returned
 * successfully. It lives under `.git/` so it never shows up in `git status`
 * and can never be committed.
 *
 * For any workspace this Hub created, the marker is the authoritative answer
 * to "did the clone finish?" — no filesystem heuristic can match it, because
 * only the process that saw `git clone` exit 0 writes it. The heuristics below
 * exist purely to classify directories cloned before the marker existed.
 */
const CLONE_COMPLETE_MARKER = 'agent-hub-clone-complete';

/** sha1 (40 hex) or sha256 (64 hex) object id. */
const OBJECT_ID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Resolve `<cloneDir>/.git` to a real git directory, or null when it is
 * missing, is neither a directory nor a regular file, or is a linked-worktree
 * pointer that does not resolve.
 *
 * `git worktree add` writes `.git` as a *file* containing `gitdir: <path>`.
 * Accepting any non-directory `.git` unconditionally would let a truncated,
 * empty, or dangling pointer masquerade as a healthy worktree, so the pointer
 * is parsed and its target verified.
 */
function resolveGitDir(cloneDir: string): string | null {
  const gitPath = path.join(cloneDir, '.git');
  let stat;
  try {
    stat = statSync(gitPath);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return gitPath;
  // Anything that is not a directory and not a regular file (socket, fifo,
  // device) is not a git dir pointer.
  if (!stat.isFile()) return null;
  let contents: string;
  try {
    contents = readFileSync(gitPath, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
  if (!match) return null;
  const target = path.isAbsolute(match[1]) ? match[1] : path.resolve(cloneDir, match[1]);
  try {
    if (!statSync(target).isDirectory()) return null;
  } catch {
    return null;
  }
  return target;
}

/**
 * Resolve the *common* git directory for `gitDir`.
 *
 * A linked worktree's gitdir (`.git/worktrees/<name>/`) holds only per-worktree
 * state — HEAD, index, logs — and a `commondir` file pointing at the shared
 * repository, which is where `objects/`, `refs/` and `packed-refs` actually
 * live. Checking those under the per-worktree gitdir would find nothing and
 * wrongly classify every healthy linked worktree as incomplete.
 *
 * Returns `gitDir` unchanged for an ordinary (non-linked) repository.
 */
function resolveCommonDir(gitDir: string): string {
  let raw: string;
  try {
    raw = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
  } catch {
    return gitDir;
  }
  if (!raw) return gitDir;
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
  try {
    return statSync(resolved).isDirectory() ? resolved : gitDir;
  } catch {
    return gitDir;
  }
}

/**
 * Characters `git check-ref-format` forbids anywhere in a refname: ASCII
 * control characters and space (`\0`-`\x20`), DEL, and `~ ^ : ? * [ \`.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_REFNAME_CHARS = /[\u0000-\u0020\u007f~^:?*[\\]/;

/**
 * Is `name` a valid full refname, per the rules `git check-ref-format`
 * enforces?
 *
 * Checking only `startsWith('refs/')` accepted the bare namespace — `refs/`,
 * `refs/heads/` — so a truncated symref or a malformed `packed-refs` line
 * counted as a real branch and made an incomplete clone look healthy.
 *
 * Rules implemented: at least two slash-separated components; no empty
 * component; no component starting with `.` or ending with `.lock`; no `..`,
 * `@{`, leading/trailing slash, consecutive slashes, or trailing `.`; not the
 * single character `@`; and none of the forbidden characters above.
 *
 * Cross-checked against `git check-ref-format` in the test suite.
 */
function isValidRefName(name: string): boolean {
  if (!name || name === '@') return false;
  if (name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.includes('//') || name.includes('..') || name.includes('@{')) return false;
  if (FORBIDDEN_REFNAME_CHARS.test(name)) return false;
  const components = name.split('/');
  if (components.length < 2) return false;
  for (const component of components) {
    if (!component) return false;
    if (component.startsWith('.') || component.endsWith('.lock')) return false;
  }
  return true;
}

/**
 * Is `name` a concrete ref beneath a namespace — `refs/<namespace>/<name>` with
 * a non-empty, valid name part?
 *
 * `isValidRefName` alone is not enough here: git considers `refs/heads` a
 * well-formed refname, but as the *target* of a symref or as a `packed-refs`
 * entry it names the namespace rather than a branch, and treating it as one
 * would make an incomplete clone look healthy.
 */
function isConcreteRefPath(name: string): boolean {
  return name.startsWith('refs/') && name.split('/').length >= 3 && isValidRefName(name);
}

/** A loose ref file holds either an object id or a `ref: <valid refname>` symref. */
function isValidRefContent(text: string): boolean {
  const line = text.trim();
  if (!line) return false;
  if (line.startsWith('ref:')) return isConcreteRefPath(line.slice(4).trim());
  return OBJECT_ID_RE.test(line);
}

/**
 * Walk loose refs under `<gitDir>/refs/<namespace>` looking for one file whose
 * contents are a well-formed ref.
 *
 * Recursive because refs nest: session branches live at
 * `refs/heads/agent-hub/<agentId>/session-<id>`, so the top level of
 * `refs/heads` is often a *directory*. Counting directory entries (as the first
 * version of this did) would accept an empty `refs/heads/agent-hub/` left by an
 * interrupted write.
 */
function hasLooseRefUnder(gitDir: string, namespace: string): boolean {
  const base = path.join(gitDir, 'refs', namespace);
  const stack = [base];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      // Validate the reconstructed refname, not just the file contents, so a
      // `.lock` file or a stray dotfile is never mistaken for a branch.
      const relative = path.relative(base, full).split(path.sep).join('/');
      if (!isConcreteRefPath(`refs/${namespace}/${relative}`)) continue;
      try {
        if (isValidRefContent(readFileSync(full, 'utf8'))) return true;
      } catch {
        /* unreadable ref — keep looking */
      }
    }
  }
  return false;
}

/** Is there a well-formed `<oid> refs/<namespace>/…` line in `packed-refs`? */
function hasPackedRefUnder(gitDir: string, namespace: string): boolean {
  let text: string;
  try {
    text = readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
  } catch {
    return false;
  }
  const prefix = `refs/${namespace}/`;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    // `#` is the header, `^` is a peeled-tag continuation line.
    if (!line || line.startsWith('#') || line.startsWith('^')) continue;
    const [oid, name] = line.split(/\s+/);
    if (!name || !name.startsWith(prefix)) continue;
    // Rejects the bare namespace (`refs/heads/`) along with every other
    // malformed shape, so a truncated line is not counted as a branch.
    if (!isConcreteRefPath(name)) continue;
    if (OBJECT_ID_RE.test(oid ?? '')) return true;
  }
  return false;
}

/**
 * Does `gitDir` contain at least one *local* branch?
 *
 * Checks loose refs first, then `packed-refs` — a repo whose branches have been
 * packed has an empty (or missing) `refs/heads` directory, so the loose check
 * alone would report false for a perfectly healthy clone.
 */
function hasLocalBranch(gitDir: string): boolean {
  return hasLooseRefUnder(gitDir, 'heads') || hasPackedRefUnder(gitDir, 'heads');
}

/** Does `gitDir` contain at least one remote-tracking ref? */
function hasRemoteTrackingRef(gitDir: string): boolean {
  return hasLooseRefUnder(gitDir, 'remotes') || hasPackedRefUnder(gitDir, 'remotes');
}

/**
 * Has anything been written into the object store?
 *
 * This is what separates the two shapes that both present as "HEAD but no
 * refs". `git clone` populates objects (pack transport) or hardlinks them
 * (local clone) *before* it writes refs, so:
 *
 *  - empty object store  → nothing was ever transferred → the upstream really
 *    is empty and this clone finished (verified against real git: a clone of
 *    an empty bare repo has no index, no refs, and an empty `objects/`).
 *  - populated object store, still no refs → the clone died between fetching
 *    objects and `write_remote_refs`. Sweep it.
 *
 * `objects/info` is skipped: it holds `commit-graph` / `alternates` metadata
 * rather than objects, and its presence says nothing about transfer.
 */
function objectStoreIsEmpty(gitDir: string): boolean {
  const objectsDir = path.join(gitDir, 'objects');
  let entries;
  try {
    entries = readdirSync(objectsDir, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (entry.name === 'info') continue;
    if (!entry.isDirectory()) return false;
    let inner: string[];
    try {
      inner = readdirSync(path.join(objectsDir, entry.name));
    } catch {
      continue;
    }
    // `objects/pack` holds .pack/.idx; `objects/<xx>` fanout dirs hold loose
    // objects. A non-empty entry in either means objects arrived.
    if (inner.length > 0) return false;
  }
  return true;
}

/**
 * Record that provisioning of `cloneDir` completed.
 *
 * Written once the workspace is genuinely reusable — cloned, positioned on its
 * session branch, checked out, hooks wired — **not** when `git clone` returned.
 * The marker is authoritative for {@link cloneLooksComplete}, so claiming it
 * earlier would let a workspace whose branch creation or positioning failed be
 * adopted on the next call as though it were fully provisioned, skipping
 * clone recovery.
 *
 * Dependency install sits outside the marker on purpose: it is idempotent and
 * re-run on every reuse, so its failure must not condemn an otherwise sound
 * workspace.
 */
function markCloneComplete(cloneDir: string): void {
  const gitDir = resolveGitDir(cloneDir);
  if (!gitDir) return;
  try {
    writeFileSync(path.join(gitDir, CLONE_COMPLETE_MARKER), `${new Date().toISOString()}\n`);
  } catch (err: unknown) {
    // Best-effort: without the marker we simply fall back to the structural
    // heuristics below, exactly as we do for pre-marker clones.
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Could not write clone-complete marker in ${cloneDir}:`, message);
  }
}

/**
 * Did `checkout` — the last phase of `git clone` — actually run?
 *
 * `cmd_clone` writes the branch in `update_head` and only then checks out, so a
 * clone killed in that window has a perfectly good `refs/heads/<branch>`, no
 * index, and an empty working tree. The index is the invariant that separates
 * the two: git always writes one when it checks out.
 *
 * Existence is the whole test, deliberately. It is *necessary* but never
 * *sufficient* — the only caller pairs it with a local-branch check — and a
 * corrupt or truncated index still proves checkout ran, which is the single
 * question being asked here.
 */
function checkoutLooksDone(gitDir: string): boolean {
  return existsSync(path.join(gitDir, 'index'));
}

/** Every object id named by a loose or packed ref under `refs/<namespace>`. */
function collectRefOids(gitDir: string, namespace: string): Set<string> {
  const oids = new Set<string>();
  const base = path.join(gitDir, 'refs', namespace);
  const stack = [base];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        // Symrefs (`refs/remotes/origin/HEAD`) name a ref, not an object.
        const text = readFileSync(full, 'utf8').trim();
        if (OBJECT_ID_RE.test(text)) oids.add(text);
      } catch {
        /* unreadable ref */
      }
    }
  }
  try {
    const prefix = `refs/${namespace}/`;
    for (const raw of readFileSync(path.join(gitDir, 'packed-refs'), 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const [oid, name] = line.split(/\s+/);
      if (name?.startsWith(prefix) && OBJECT_ID_RE.test(oid ?? '')) oids.add(oid as string);
    }
  } catch {
    /* no packed-refs */
  }
  return oids;
}

/**
 * Is there a local branch whose tip is not also a remote-tracking tip?
 *
 * `git clone` writes `refs/heads/<branch>` pointing exactly at the fetched
 * remote tip, so a clone that died before checkout has a branch that merely
 * duplicates the remote. Only a branch that has *moved* represents commits a
 * re-clone could not reproduce.
 *
 * Tip equality rather than reachability is the right test for this question: it
 * is exactly what distinguishes "clone created this" from "someone committed
 * here", and it errs toward treating a branch as real work when in doubt.
 */
function hasUnpushedLocalBranch(commonDir: string): boolean {
  const localTips = collectRefOids(commonDir, 'heads');
  if (localTips.size === 0) return false;
  const remoteTips = collectRefOids(commonDir, 'remotes');
  for (const tip of localTips) {
    if (!remoteTips.has(tip)) return true;
  }
  return false;
}

/**
 * Does the working tree contain any regular file outside `.git`?
 *
 * A clone that never checked out leaves nothing behind, so any file here was
 * put there by a person or a build and must not be deleted. Returns on the
 * first hit, so the common case costs one `readdir`.
 */
function workingTreeHasFiles(cloneDir: string): boolean {
  const stack = [cloneDir];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (dir === cloneDir && entry.name === '.git') continue;
      if (entry.isFile()) return true;
      // Symlinks are not followed: agent-hub itself creates `node_modules`
      // symlinks during dependency setup, and those are not user work.
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return false;
}

/** Is HEAD detached — a raw object id rather than `ref: refs/…`? */
function headIsDetached(gitDir: string): boolean {
  try {
    return OBJECT_ID_RE.test(readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim());
  } catch {
    return false;
  }
}

/**
 * Did `update_head` run — i.e. does HEAD point at something real?
 *
 * `git clone` settles HEAD one of two ways: it creates `refs/heads/<branch>`
 * and points HEAD at it, or — for `--branch <tag>` and other non-branch
 * checkouts — it writes the object id straight into HEAD. Only checking for a
 * local branch misses the second, which is a completely healthy clone shape:
 *
 *     git clone --branch v1.0 …  →  0 local branches, remote refs, detached HEAD
 *
 * A clone that died before `update_head` has neither: HEAD is still the
 * symbolic placeholder written by `init_db`, pointing at a branch that was
 * never created.
 */
function headIsSettled(gitDir: string, commonDir: string): boolean {
  return hasLocalBranch(commonDir) || headIsDetached(gitDir);
}

/**
 * Does this repository hold local state that only a working session produces —
 * something a re-clone would destroy?
 *
 * Three signals, any of which means "not disposable":
 *  - a `.git/index`, which carries staged content;
 *  - a local branch, which carries commits;
 *  - a detached HEAD, which names a commit directly and so implies a real
 *    checkout rather than a half-built clone.
 *
 * Unlike {@link cloneLooksComplete}, this asks whether anything would be *lost*,
 * not whether `git clone` finished. That is why bare existence of the index is
 * the right test here: a corrupt or truncated index still means someone staged
 * something, and the cost of being wrong is refusing to delete rather than
 * deleting someone's work.
 */
function hasLocalState(gitDir: string, commonDir: string, cloneDir: string): boolean {
  if (headIsDetached(gitDir)) return true;
  if (existsSync(path.join(gitDir, 'index'))) return true;
  // A branch is only evidence of work if it has moved off the remote. `update_head`
  // creates `refs/heads/<branch>` pointing exactly at the fetched tip, so a clone
  // that died before checkout carries a branch that duplicates the remote and
  // holds nothing a re-clone would not reproduce.
  if (hasUnpushedLocalBranch(commonDir)) return true;
  return workingTreeHasFiles(cloneDir);
}

/**
 * Is `cloneDir` a *finished* clone, as opposed to the carcass of one that died
 * partway through?
 *
 * The presence of `.git` alone is not proof: `git clone` creates it about 5ms
 * into a clone that takes ~885ms warm and >10s cold on a large repo. Treating
 * that as "clone already done" is what let a second concurrent
 * `ensureSessionWorkspace` call fetch into a live clone and kill it, and what
 * then made the resulting half-built `.git` un-sweepable by
 * `removeZombieCloneDir`.
 *
 * Both callers treat `false` as "delete and re-clone", so a false negative
 * destroys a workspace. The ladder below is ordered accordingly:
 *
 *  1. `.git` must resolve to a real git dir holding both `HEAD` and an
 *     `objects/` directory (this also validates the `gitdir:` pointer for
 *     linked worktrees). `init_db` writes both, so anything missing them is
 *     not a usable repository.
 *  2. The structural invariants of a finished clone: HEAD settled *and*
 *     checkout done. Checked first, and on every call, so a workspace damaged
 *     after provisioning cannot hide behind a stale marker.
 *  3. Remote-tracking refs without those invariants — the partial-clone
 *     signature.
 *  4. Our own completion marker. It corroborates the ambiguous shapes below
 *     rather than overriding the checks above.
 *  5. Local state that only a working session produces — a staged index or a
 *     detached HEAD. A clone of an *empty* upstream legitimately has no branch
 *     and no commits, so once an agent stages work in one it would otherwise
 *     fall through to step 6 and be classified incomplete.
 *  6. No refs and no local state at all is ambiguous, so it is resolved on the
 *     object store: empty means nothing was ever transferred and the upstream
 *     is genuinely empty (a finished clone), while populated means the clone
 *     died between fetching objects and writing refs.
 *
 * Note the ordering of 4 and 5: the remote-tracking check runs first, so a
 * partially fetched clone can never be rescued by a stray index.
 *
 * Step 3 models `cmd_clone`'s last two phases directly rather than proxying
 * them. `update_head` settles HEAD — creating `refs/heads/<branch>`, or writing
 * a raw object id for `--branch <tag>` and other non-branch checkouts — and
 * only then does `checkout` write the index and working tree. Requiring both
 * catches an interruption in that window, which leaves HEAD settled but no
 * files, and reusing *that* hands an agent an empty repository.
 *
 * Testing for a local branch alone would be wrong in the other direction:
 * `git clone --branch v1.0` legitimately produces 0 local branches, remote
 * refs, an index and a detached HEAD. That shape must not fall through to
 * step 4 and be called poisoned.
 *
 * `.git/index` is the checkout invariant, tested by mere existence. That is the
 * right granularity: presence is *necessary* (checkout always writes one) but
 * never *sufficient* here, since step 3 demands the branch too, and a corrupt
 * index still means checkout ran. Deeper parsing would add risk without
 * changing any answer.
 */
function cloneLooksComplete(cloneDir: string): boolean {
  const gitDir = resolveGitDir(cloneDir);
  if (!gitDir) return false;
  if (!existsSync(path.join(gitDir, 'HEAD'))) return false;
  // HEAD and the index are per-worktree; objects and refs live in the common
  // dir, which differs from `gitDir` only for linked worktrees.
  const commonDir = resolveCommonDir(gitDir);
  try {
    if (!statSync(path.join(commonDir, 'objects')).isDirectory()) return false;
  } catch {
    return false;
  }
  // Structure is checked BEFORE the marker: the marker records that
  // provisioning once succeeded, which is not the same as the workspace still
  // being sound. Reuse-time operations (fetch, base-branch rebase, branch
  // positioning) mutate the clone and can fail, and a marker consulted first
  // would mask that forever.
  if (headIsSettled(gitDir, commonDir) && checkoutLooksDone(gitDir)) return true;
  if (hasRemoteTrackingRef(commonDir)) return false;
  if (existsSync(path.join(gitDir, CLONE_COMPLETE_MARKER))) return true;
  if (hasLocalState(gitDir, commonDir, cloneDir)) return true;
  return objectStoreIsEmpty(commonDir);
}

/**
 * Whether opening a session should surface the "Preparing session workspace"
 * progress step.
 *
 * The open-time `POST /workspace/ensure` runs on EVERY session activation and
 * calls `provisionSessionWorkspace`, which is an idempotent clone-or-reuse. For
 * an already-cloned session the reuse is a fast no-op, but the progress step
 * used to fire unconditionally — so browsing through the sidebar flashed
 * "Preparing session workspace" on session after session (the reported "so many
 * preparing session workspaces"). Only emit the step when provisioning will do
 * real work: the seed clone is missing, or present but incomplete (interrupted
 * clone, or the dir was reaped while the `worktree_path` row survived a Hub
 * restart). An empty/absent path also means work is pending.
 */
export function sessionWorkspaceNeedsProvisionProgress(
  worktreePath: string | null | undefined,
): boolean {
  if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0) return true;
  return !cloneLooksComplete(worktreePath);
}

/**
 * If `cloneDir` exists but does not hold a *finished* git clone, remove it so
 * `git clone` can succeed. This recovers from zombie directories left behind
 * by interrupted clones (OOM, disk-full, SIGKILL mid-clone, or a `BUG()` abort
 * that skipped git's own junk-dir cleanup) — without this, every subsequent
 * clone attempt fails because `git clone` refuses a non-empty target
 * directory, permanently trapping the session/process.
 *
 * This is a recursive delete, so it does **not** rely on
 * {@link cloneLooksComplete} alone. That predicate answers "can we reuse this
 * clone?", which is a different question from "is it safe to destroy this
 * directory?" — and conflating them is how a legitimate workspace gets removed.
 * Two independent vetoes block the sweep even when the clone itself looks
 * unfinished:
 *  - a `.git` entry that exists but does not resolve (unreadable, malformed,
 *    or a linked-worktree pointer whose host repo is gone) — there is no git
 *    dir to inspect, and the working tree beside it may hold uncommitted work;
 *  - {@link hasLocalState}: a staged index, a local branch, or a detached HEAD.
 *
 * When the veto fires the directory is left in place, so the subsequent
 * `git clone` fails with "destination path already exists" and the session
 * falls back to the project checkout with a diagnosable error. That is a much
 * better outcome than silently deleting someone's work.
 *
 * Returns true if a zombie directory was removed.
 */
function removeZombieCloneDir(cloneDir: string): boolean {
  if (!existsSync(cloneDir)) return false;
  if (cloneLooksComplete(cloneDir)) return false;
  if (workspaceOwner(cloneDir) === 'other') return false;

  // `lstatSync`, not `existsSync`: a dangling `.git` *symlink* still means
  // someone had a repository here, and `existsSync` follows the link and would
  // report it missing.
  let gitEntryPresent = true;
  try {
    lstatSync(path.join(cloneDir, '.git'));
  } catch {
    gitEntryPresent = false;
  }

  const gitDir = resolveGitDir(cloneDir);

  // A `.git` we cannot make sense of — unreadable, malformed, or a linked
  // worktree pointer whose host repo has been moved or deleted — is NOT
  // licence to recursively delete. The working tree next to it can still hold
  // uncommitted files, and `hasLocalState` cannot vouch for them because there
  // is no git dir to inspect. Bail out and let a human look.
  if (gitEntryPresent && !gitDir) {
    console.warn(
      `[Workspace] Refusing to sweep ${cloneDir}: a .git entry exists but does not resolve ` +
        `(unreadable, malformed, or a dangling worktree pointer). It may still hold ` +
        `uncommitted files. Inspect it by hand.`,
    );
    return false;
  }

  if (gitDir && hasLocalState(gitDir, resolveCommonDir(gitDir), cloneDir)) {
    console.warn(
      `[Workspace] Refusing to sweep ${cloneDir}: the clone looks unfinished but holds ` +
        `local state (detached HEAD, staged index, a branch ahead of its remote, or ` +
        `files in the working tree). Inspect it by hand.`,
    );
    return false;
  }

  try {
    rmSync(cloneDir, { recursive: true, force: true });
    console.warn(
      `[Workspace] Removed zombie clone dir (${gitDir ? 'half-built .git — clone never settled HEAD or checked out' : 'no .git inside'}): ${cloneDir}`,
    );
    return true;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Workspace] Failed to remove zombie clone dir ${cloneDir}:`, message);
    return false;
  }
}

async function getDefaultBranch(cwd: string): Promise<string> {
  try {
    const ref = await runGit(['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd });
    return ref.replace('refs/remotes/origin/', '');
  } catch (err: unknown) {
    // Only git's own answer may lead to a guess, not git failing to run.
    if (isHostExhaustion(err)) throw err;
    try {
      await runGit(['rev-parse', '--verify', 'main'], { cwd });
      return 'main';
    } catch (mainErr: unknown) {
      if (isHostExhaustion(mainErr)) throw mainErr;
      return 'master';
    }
  }
}

/**
 * Does `git ls-remote --heads origin <branch>` output advertise an *exact*
 * `refs/heads/<branch>` ref? `ls-remote <pattern>` tail-matches, so a bare
 * name like `foo` would also match `refs/heads/bar/foo`; we require the full
 * ref to avoid provisioning a resolve session on the wrong branch.
 */
export function lsRemoteHasExactHead(lsRemoteOutput: string, branch: string): boolean {
  const suffix = `\trefs/heads/${branch}`;
  return lsRemoteOutput.split('\n').some((line) => line.endsWith(suffix));
}

/** Remote branch tip to sync a process/session clone to (kanban `pr_base_branch` or repo default). */
async function resolveSyncBranch(
  projectCwd: string,
  override: string | null | undefined,
): Promise<string> {
  const trimmed = override?.trim();
  if (trimmed) return trimmed;
  return getDefaultBranch(projectCwd);
}

/**
 * Cumulative `--deepen` steps used to reach a feature/epic base branch's
 * merge-base with the default branch on an otherwise shallow (network-cloned)
 * worktree. Bounded on purpose: a branch cut from the default diverges by a
 * small number of commits, so the first step almost always resolves the
 * merge-base. The cap keeps a pathological history from unshallowing the whole
 * repo — the per-session disk blow-up we explicitly avoid (a blanket
 * `--unshallow` across ~hundreds of session worktrees would cost tens of GB).
 */
const MERGE_BASE_DEEPEN_STEPS = [128, 512, 2048] as const;

async function isShallowClone(cwd: string): Promise<boolean> {
  try {
    return (await runGit(['rev-parse', '--is-shallow-repository'], { cwd })) === 'true';
  } catch {
    return false;
  }
}

async function mergeBaseResolves(cwd: string, refA: string, refB: string): Promise<boolean> {
  try {
    const mb = await runGit(['merge-base', refA, refB], { cwd });
    return mb.length > 0;
  } catch {
    return false;
  }
}

/**
 * Ensure a shallow session clone has enough history for
 * `git merge-base origin/<base> origin/<default>` to resolve.
 *
 * Why: `git clone --depth 1` (honored for network / `file://` origins) grafts
 * history at depth 1, so a feature/epic base branch and the default branch
 * share NO reachable common ancestor. Every merge-base-dependent operation —
 * the pre-push / Finalize rebase, `maybeTransplantDefaultBasedBranch`, the
 * `rev-list --count` drift math — then returns garbage (the notorious "N
 * thousand commits ahead of / unsafe base branch"). We deepen the two refs
 * involved — and ONLY those two — until their merge-base is reachable, capped
 * so a runaway history can never unshallow the entire repo.
 *
 * No-op when the repo is already complete (local-path clones ignore --depth,
 * so forge/hosted worktrees are full and share objects with the bare repo via
 * hardlinks) or when base === default (straight-line history works shallow).
 */
async function deepenBaseForMergeBase(
  cloneDir: string,
  authArgs: string[],
  baseBranch: string,
  defaultBranch: string,
): Promise<void> {
  if (!baseBranch || !defaultBranch || baseBranch === defaultBranch) return;
  if (!(await isShallowClone(cloneDir))) return;
  const baseRef = `origin/${baseBranch}`;
  const defRef = `origin/${defaultBranch}`;
  for (const step of MERGE_BASE_DEEPEN_STEPS) {
    if (await mergeBaseResolves(cloneDir, baseRef, defRef)) return;
    try {
      await fetchWithRetry(
        [
          ...authArgs,
          'fetch',
          `--deepen=${step}`,
          'origin',
          `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
          `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`,
        ],
        { cwd: cloneDir, timeoutMs: FETCH_TIMEOUT_MS },
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Workspace] deepen (+${step}) for merge-base(${baseBranch}, ${defaultBranch}) failed: ${message}`,
      );
      break;
    }
    if (!(await isShallowClone(cloneDir))) break; // fully unshallowed → done
  }
  if (!(await mergeBaseResolves(cloneDir, baseRef, defRef))) {
    console.warn(
      `[Workspace] merge-base(${baseBranch}, ${defaultBranch}) still unresolved after bounded deepen; feature-branch rebase math may be approximate`,
    );
  }
}

/**
 * True/false when origin definitively has / lacks `refs/heads/<branch>`.
 * Throws on a probe error (network/auth) so a transient failure never causes
 * us to mis-create a branch.
 */
async function originHasBranch(
  cloneDir: string,
  authArgs: string[],
  branch: string,
): Promise<boolean> {
  const refs = await runGit([...authArgs, 'ls-remote', '--heads', 'origin', branch], {
    cwd: cloneDir,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  return lsRemoteHasExactHead(refs, branch);
}

/**
 * Create a missing feature/epic integration branch on origin, cut from the
 * current tip of the default branch, so epic-linked sessions have a base to
 * branch off and merge into. Previously a missing base hard-failed the
 * session; now the platform provisions it "close to master" exactly as the
 * epic workflow intends.
 *
 * Idempotent under races: the create pushes the resolved default sha to the
 * new ref. If a concurrent session already created the branch at the same tip,
 * the push is a no-op ("up to date"); if it created it with real work, the
 * push is rejected as non-fast-forward and we adopt the existing ref instead
 * of clobbering it.
 */
async function ensureFeatureBaseBranchOnOrigin(
  cloneDir: string,
  authArgs: string[],
  baseBranch: string,
  defaultBranch: string,
): Promise<'existed' | 'created' | 'adopted-after-race'> {
  if (await originHasBranch(cloneDir, authArgs, baseBranch)) return 'existed';
  await fetchWithRetry(
    [...authArgs, 'fetch', 'origin', `+${defaultBranch}:refs/remotes/origin/${defaultBranch}`],
    { cwd: cloneDir, timeoutMs: FETCH_TIMEOUT_MS },
  );
  const tip = await runGit(['rev-parse', `origin/${defaultBranch}`], { cwd: cloneDir });
  try {
    await runGit([...authArgs, 'push', 'origin', `${tip}:refs/heads/${baseBranch}`], {
      cwd: cloneDir,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    console.log(
      `[Workspace] Created epic integration branch origin/${baseBranch} from origin/${defaultBranch}@${tip.slice(0, 7)}`,
    );
    return 'created';
  } catch (err: unknown) {
    // Lost the race (or a protected-branch hook rejected the create). If the
    // branch now exists, adopt it; otherwise re-throw so the caller surfaces
    // the failure via `fail` exactly as the old missing-base path did.
    if (await originHasBranch(cloneDir, authArgs, baseBranch)) return 'adopted-after-race';
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function detectInstallCommand(dir: string): string | null {
  if (existsSync(path.join(dir, 'bun.lockb')) || existsSync(path.join(dir, 'bun.lock')))
    return 'bun install --frozen-lockfile';
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile';
  if (existsSync(path.join(dir, 'yarn.lock'))) return 'yarn install --frozen-lockfile';
  if (existsSync(path.join(dir, 'package-lock.json'))) return 'npm ci --include=dev';
  if (existsSync(path.join(dir, 'package.json'))) return 'npm install --include=dev';
  return null;
}

/**
 * For session workspaces, prefer `npm run install:all` when the repo defines it
 * (monorepos like Agent Hub need server/client/mobile installs, not root-only).
 */
function resolveSessionInstallCommand(
  cloneDir: string,
  explicit: string | null | undefined,
): string | null {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  try {
    const pkgPath = path.join(cloneDir, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.['install:all']?.trim()) {
        return 'npm run install:all';
      }
    }
  } catch {
    /* ignore invalid package.json */
  }
  return detectInstallCommand(cloneDir);
}

/**
 * True when a JS workspace still needs `npm install` for Husky pre-commit (eslint)
 * or when there is no node_modules at all.
 */
function needsDependencyInstall(cloneDir: string): boolean {
  if (!existsSync(path.join(cloneDir, 'package.json'))) return false;
  if (!existsSync(path.join(cloneDir, 'node_modules'))) return true;
  if (!existsSync(path.join(cloneDir, '.husky'))) return false;
  const eslintBin = path.join(cloneDir, 'node_modules', '.bin', 'eslint');
  return !existsSync(eslintBin);
}

const JS_LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];
/**
 * Project-level package-manager configuration. It changes what an install
 * produces as much as the manifest does (`.npmrc` `omit=optional`,
 * `.yarnrc.yml` `nodeLinker`, pnpm hooks), so it is an install input too.
 */
const JS_INSTALL_CONFIG_FILES = [
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'bunfig.toml',
  '.pnpmfile.cjs',
  'pnpm-workspace.yaml',
];
/**
 * Install inputs: a change to any of these can mean node_modules is out of
 * date. Every freshness check, fingerprint and mid-install snapshot reads
 * this one list.
 */
const JS_INSTALL_INPUTS = ['package.json', ...JS_INSTALL_CONFIG_FILES, ...JS_LOCKFILES];
/**
 * Files the package managers write into the node_modules they populate. They
 * are the only record of what an install actually covered: a root-only
 * command never touches a sub-package's stamp.
 */
const JS_INSTALL_STAMPS = [
  '.package-lock.json',
  '.modules.yaml',
  '.yarn-integrity',
  '.yarn-state.yml',
];
/**
 * An install writes the lockfile and its node_modules stamp within moments of
 * each other, in an order that varies by package manager (npm can create or
 * rewrite package-lock.json just after its hidden lockfile). Don't read that
 * as drift.
 */
const INSTALL_STAMP_SLACK_MS = 5_000;
const PACKAGE_DIR_SKIP = ['node_modules', '.git', 'dist', 'build', '.worktrees'];

function mtimeMsOrNull(p: string): number | null {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

/** Directory levels the fallback walk descends when git can't list packages. */
const PACKAGE_WALK_MAX_DEPTH = 4;

function walkPackageDirs(dir: string, depth: number, out: string[]): void {
  if (existsSync(path.join(dir, 'package.json'))) out.push(dir);
  if (depth >= PACKAGE_WALK_MAX_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (PACKAGE_DIR_SKIP.includes(entry.name)) continue;
    walkPackageDirs(path.join(dir, entry.name), depth + 1, out);
  }
}

/**
 * Every package directory in the clone (root first), at any depth: the dirs
 * of every `package.json` git would consider part of the tree (tracked, or
 * untracked and not ignored), so workspaces like `packages/client` and a
 * member not yet staged are covered while ignored/vendored trees are not.
 * Falls back to a bounded walk when git can't answer.
 */
async function discoverPackageDirs(cloneDir: string): Promise<string[]> {
  const dirs = new Set<string>([cloneDir]);
  try {
    // Tracked plus untracked-but-not-ignored: a workspace member created and
    // not yet staged is still installed, while ignored trees stay out.
    const out = await runGit(
      [
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        'package.json',
        ':(glob)**/package.json',
      ],
      { cwd: cloneDir },
    );
    for (const rel of out.split('\0')) {
      if (!rel || rel.split('/').includes('node_modules')) continue;
      dirs.add(path.join(cloneDir, path.dirname(rel)));
    }
  } catch {
    const walked: string[] = [];
    walkPackageDirs(cloneDir, 0, walked);
    for (const dir of walked) dirs.add(dir);
  }
  // Canonical order (root, then by relative path): git lists tracked files
  // before untracked ones, so staging a file must not reorder anything
  // derived from this list.
  return [...dirs].sort((a, b) =>
    a === cloneDir
      ? -1
      : b === cloneDir
        ? 1
        : path.relative(cloneDir, a) < path.relative(cloneDir, b)
          ? -1
          : 1,
  );
}

/**
 * Written into a package dir's node_modules by the Hub after an install it
 * ran rewrote that dir's package-manager stamp: a hash of the package.json
 * and lockfile that install consumed. Deleting node_modules deletes it.
 */
export const INSTALLED_INPUTS_RECORD = '.agent-hub-installed-inputs';

/** Workspace globs a package dir declares (npm/yarn `workspaces`, pnpm-workspace.yaml). */
function workspacePatterns(dir: string): string[] {
  const patterns: string[] = [];
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      workspaces?: unknown;
    };
    const ws = pkg.workspaces;
    const list = Array.isArray(ws)
      ? ws
      : ws && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages)
        ? (ws as { packages: unknown[] }).packages
        : [];
    for (const p of list) if (typeof p === 'string') patterns.push(p);
  } catch {
    // no manifest or not JSON: no npm/yarn workspaces
  }
  try {
    const doc = parseYaml(readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')) as {
      packages?: unknown;
    } | null;
    if (Array.isArray(doc?.packages)) {
      for (const p of doc.packages) if (typeof p === 'string') patterns.push(p);
    }
  } catch {
    // no pnpm workspace
  }
  return patterns;
}

/**
 * Match a workspace glob the way package managers do (`**` also matches zero
 * directories, so `packages/**\/*` includes `packages/client`), via Node's
 * glob matcher. `./` prefixes and trailing slashes are cosmetic in
 * workspace lists.
 */
function matchesWorkspaceGlob(rel: string, glob: string): boolean {
  const pattern = glob.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return pattern.length > 0 && path.posix.matchesGlob(rel, pattern);
}

/**
 * Package dirs installed as workspace members of `dir`. Package managers
 * hoist members' dependencies into `dir/node_modules`, so a member usually
 * has no node_modules of its own: its manifest is an input of `dir`'s
 * install, not of a separate one.
 */
function workspaceMemberDirs(dir: string, packageDirs: string[]): string[] {
  const patterns = workspacePatterns(dir);
  if (patterns.length === 0) return [];
  const include = patterns.filter((p) => !p.startsWith('!'));
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  return packageDirs.filter((candidate) => {
    if (candidate === dir) return false;
    const rel = path.relative(dir, candidate).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return false;
    return (
      include.some((g) => matchesWorkspaceGlob(rel, g)) &&
      !exclude.some((g) => matchesWorkspaceGlob(rel, g))
    );
  });
}

/**
 * Every file whose contents decide what `dir/node_modules` should hold, as
 * `[key, absolutePath]`: the dir's own package.json, workspace file and
 * lockfiles, plus the package.json of each workspace member it installs.
 */
function installInputFiles(dir: string, packageDirs: string[]): Array<[string, string]> {
  const files: Array<[string, string]> = JS_INSTALL_INPUTS.map((f) => [f, path.join(dir, f)]);
  for (const member of workspaceMemberDirs(dir, packageDirs)) {
    const rel = path.relative(dir, member).split(path.sep).join('/');
    files.push([`${rel}/package.json`, path.join(member, 'package.json')]);
  }
  return files;
}

/**
 * Hash of what one package dir was (or would be) installed from: the install
 * command plus the dir's input files, workspace members included. The
 * command is an input like any file: `npm ci --omit=dev` and
 * `npm ci --include=dev` produce different node_modules from the same
 * lockfile.
 */
function dirInputsHash(dir: string, packageDirs: string[], installCmd: string): string {
  const hash = createHash('sha256');
  hash.update(`command\0${installCmd}\0`);
  // Sorted by key so the hash depends only on which files exist and what
  // they hold, never on the order they were discovered in.
  const files = installInputFiles(dir, packageDirs).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [key, file] of files) {
    let buf: Buffer;
    try {
      buf = readFileSync(file);
    } catch {
      continue;
    }
    hash.update(`${key}\0${buf.length}\0`);
    hash.update(buf);
  }
  return hash.digest('hex');
}

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** Completion stamps each package manager writes into node_modules it populates. */
const INSTALL_STAMPS_BY_MANAGER: Record<PackageManager, readonly string[]> = {
  npm: ['.package-lock.json'],
  pnpm: ['.modules.yaml'],
  yarn: ['.yarn-integrity', '.yarn-state.yml'],
  bun: [],
};

/** Subcommands that make each manager install into node_modules itself. */
const INSTALL_VERBS: Record<PackageManager, ReadonlySet<string | undefined>> = {
  npm: new Set(['ci', 'install', 'i', 'clean-install', 'install-clean', 'it', 'install-test']),
  pnpm: new Set(['install', 'i']),
  // Bare `yarn` installs.
  yarn: new Set([undefined, 'install']),
  bun: new Set(['install', 'i']),
};

/**
 * The package manager that installs, when the command itself establishes
 * it: some segment invokes a manager's own install verb (`npm ci`,
 * `pnpm install`, bare `yarn`, `bun install`). A checkout can carry several
 * lockfiles and only the installer that actually runs leaves its stamp, so
 * guessing wrong makes a good install look broken on every open.
 *
 * Anything that only launches other code is null (unknown): `npm run
 * install:all` may run pnpm, `npx`/`yarn <script>`/`make deps` could run
 * anything, and a command installing with more than one manager has no
 * single answer. Unknown installers accept any known stamp as completion
 * evidence and are never called broken on stamps alone.
 */
export function packageManagerForCommand(installCmd: string): PackageManager | null {
  const found = new Set<PackageManager>();
  for (const segment of installCmd.split(/&&|\|\||[;|()\n]/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    // Leading `VAR=value` assignments are environment, not the program.
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) tokens.shift();
    const program = tokens[0] ? path.posix.basename(tokens[0]) : undefined;
    if (program !== 'npm' && program !== 'pnpm' && program !== 'yarn' && program !== 'bun') {
      continue;
    }
    const subcommand = tokens.slice(1).find((t) => !t.startsWith('-'));
    if (INSTALL_VERBS[program].has(subcommand)) found.add(program);
  }
  return found.size === 1 ? [...found][0]! : null;
}

/**
 * The stamps that prove an install by this command completed: that
 * manager's own, or any known stamp when the command names no manager.
 */
function completionStamps(installCmd: string): readonly string[] {
  const manager = packageManagerForCommand(installCmd);
  return manager ? INSTALL_STAMPS_BY_MANAGER[manager] : JS_INSTALL_STAMPS;
}

function installStampMs(dir: string, stamps: readonly string[]): number | null {
  const present = stamps
    .map((f) => mtimeMsOrNull(path.join(dir, 'node_modules', f)))
    .filter((m): m is number => m !== null);
  return present.length > 0 ? Math.max(...present) : null;
}

/**
 * Identity of a package dir's completion stamps: inode, nanosecond mtime and
 * size of each one present, or null when none is. Any rewrite (npm replaces
 * its hidden lockfile) changes at least one of these; a stamp nobody touched
 * keeps all of them.
 */
function stampIdentity(dir: string, stamps: readonly string[]): string | null {
  const parts: string[] = [];
  for (const f of stamps) {
    try {
      const st = statSync(path.join(dir, 'node_modules', f), { bigint: true });
      parts.push(`${f}:${st.ino}:${st.mtimeNs}:${st.size}`);
    } catch {
      // not written by this manager
    }
  }
  return parts.length > 0 ? parts.join('|') : null;
}

/**
 * Evidence an install wrote into a dir's node_modules: its stamp identity,
 * or for installers without stamps the identity (inode, nanosecond mtime) of
 * the node_modules directory itself, which changes whenever entries are
 * added, removed or replaced. Null when there is no node_modules.
 */
function installEvidence(dir: string, stamps: readonly string[]): string | null {
  const stamp = stampIdentity(dir, stamps);
  if (stamp !== null) return stamp;
  try {
    const st = statSync(path.join(dir, 'node_modules'), { bigint: true });
    return `node_modules:${st.ino}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

function snapshotInstallEvidence(
  dirs: string[],
  stamps: readonly string[],
): Map<string, string | null> {
  return new Map(dirs.map((dir) => [dir, installEvidence(dir, stamps)]));
}

/** Stamp identity of each package dir, captured right before an install runs. */
function snapshotStampIdentities(
  dirs: string[],
  stamps: readonly string[],
): Map<string, string | null> {
  return new Map(dirs.map((dir) => [dir, stampIdentity(dir, stamps)]));
}

/**
 * After a successful Hub install with no mid-install edits: record what each
 * package dir was installed from, but only dirs with proof this install
 * wrote their stamp: a stamp is present now and its identity differs from
 * the snapshot taken right before the command ran. A dir with no snapshot,
 * or whose stamp is unchanged, is left uncertified (no record, or its older
 * record), so a sub-package the command never touched can't be marked
 * current however close in time its last install was.
 */
function recordInstalledInputs(
  dirs: string[],
  stampsBefore: Map<string, string | null>,
  installCmd: string,
): void {
  const stamps = completionStamps(installCmd);
  for (const dir of dirs) {
    if (!stampsBefore.has(dir)) continue;
    const now = stampIdentity(dir, stamps);
    if (now === null || now === stampsBefore.get(dir)) continue;
    try {
      writeFileSync(
        path.join(dir, 'node_modules', INSTALLED_INPUTS_RECORD),
        `${dirInputsHash(dir, dirs, installCmd)}\n`,
        'utf8',
      );
    } catch {
      // unwritable node_modules just falls back to the mtime check
    }
  }
}

/**
 * True when `dir/node_modules` holds packages that match the dir's current
 * package.json and lockfile under this install command.
 *
 * Dirs the Hub installed are compared against {@link INSTALLED_INPUTS_RECORD}
 * by {@link dirInputsHash}: exact, however soon after the install an edit
 * lands, and a changed command counts as drift. Other dirs (stamp-less
 * installers, a preview `buildCommand`, an agent's own `npm i`) are stale
 * when the command or their inputs differ from the last clean Hub install
 * ({@link LAST_INSTALL}); past that they fall back to mtimes: an input newer
 * than the package manager's stamp is drift, with a small allowance because
 * npm writes package-lock.json just after its hidden lockfile.
 */
function nodeModulesCurrent(
  cloneDir: string,
  dir: string,
  packageDirs: string[],
  installCmd: string,
  lastInstall: LastInstall | null,
): boolean {
  const stamps = completionStamps(installCmd);
  const nm = path.join(dir, 'node_modules');
  let entries: string[];
  try {
    entries = readdirSync(nm);
  } catch {
    return false;
  }
  if (entries.length === 0) return false;
  let recorded: string | null = null;
  try {
    recorded = readFileSync(path.join(nm, INSTALLED_INPUTS_RECORD), 'utf8').trim();
  } catch {
    // not installed by the Hub
  }
  if (recorded !== null) return recorded === dirInputsHash(dir, packageDirs, installCmd);
  if (lastInstall) {
    if (lastInstall.command !== installCmd) return false;
    const atLastInstall = lastInstall.inputs[path.relative(cloneDir, dir)];
    if (
      atLastInstall !== undefined &&
      atLastInstall !== dirInputsHash(dir, packageDirs, installCmd)
    ) {
      return false;
    }
  }
  const inputMtimes = installInputFiles(dir, packageDirs)
    .map(([, file]) => mtimeMsOrNull(file))
    .filter((m): m is number => m !== null);
  if (inputMtimes.length === 0) return true;
  const installedAt = installStampMs(dir, stamps) ?? mtimeMsOrNull(nm);
  return installedAt !== null && Math.max(...inputMtimes) <= installedAt + INSTALL_STAMP_SLACK_MS;
}

/**
 * True when the root has no usable install at all: node_modules missing or
 * empty, or no completion stamp from the installer this command runs (an
 * interrupted or half-deleted install). Only a fresh install can fix these,
 * whatever ran before. Other lockfiles in the checkout are irrelevant: npm
 * never writes Yarn's stamp. Managers without a stamp (bun) and commands
 * that name no manager can't be judged this way and are not called broken
 * on stamps alone.
 */
function rootDependenciesBroken(cloneDir: string, installCmd: string): boolean {
  const nm = path.join(cloneDir, 'node_modules');
  let entries: string[];
  try {
    entries = readdirSync(nm);
  } catch {
    return true;
  }
  if (entries.length === 0) return true;
  const manager = packageManagerForCommand(installCmd);
  if (!manager) return false;
  const stamps = INSTALL_STAMPS_BY_MANAGER[manager];
  return stamps.length > 0 && !stamps.some((f) => existsSync(path.join(nm, f)));
}

type DirDrift = { dir: string; reason: 'broken' | 'stale' };

type DependencyState =
  | { kind: 'current' }
  /** No root package.json: not a JS tree this module can judge; always install. */
  | { kind: 'unmanaged' }
  /** These dirs need installing: broken (nothing usable) or stale (out of date). */
  | { kind: 'drift'; dirs: DirDrift[] };

/**
 * Root: broken per {@link rootDependenciesBroken}, stale when installed but
 * out of date or missing Husky's eslint. Every other package dir with its own
 * node_modules is broken when that node_modules is empty and stale when out
 * of date. (No stamp check for them: installers write stamps only at the
 * root.) A dir whose node_modules is missing is broken only if the last
 * clean Hub install left it populated ({@link INSTALLED_DIRS}); otherwise it
 * is a package the install never covers and is left alone, since monorepo
 * install scripts often skip some on purpose. Workspace members installed
 * into their workspace root's node_modules are covered by that root, whose
 * inputs include their manifests ({@link installInputFiles}).
 */
function dependencyState(
  cloneDir: string,
  packageDirs: string[],
  installCmd: string,
): DependencyState {
  if (!existsSync(path.join(cloneDir, 'package.json'))) return { kind: 'unmanaged' };
  const lastInstall = readLastInstall(cloneDir);
  const installedDirs = readInstalledDirs(cloneDir);
  const dirs: DirDrift[] = [];
  if (rootDependenciesBroken(cloneDir, installCmd)) {
    dirs.push({ dir: cloneDir, reason: 'broken' });
  } else if (
    needsDependencyInstall(cloneDir) ||
    !nodeModulesCurrent(cloneDir, cloneDir, packageDirs, installCmd, lastInstall)
  ) {
    dirs.push({ dir: cloneDir, reason: 'stale' });
  }
  for (const dir of packageDirs) {
    if (dir === cloneDir) continue;
    let entries: string[];
    try {
      entries = readdirSync(path.join(dir, 'node_modules'));
    } catch {
      // Gone: broken if the last clean install had populated it, otherwise
      // a package the install never covers.
      if (installedDirs.has(path.relative(cloneDir, dir))) dirs.push({ dir, reason: 'broken' });
      continue;
    }
    if (entries.length === 0) dirs.push({ dir, reason: 'broken' });
    else if (!nodeModulesCurrent(cloneDir, dir, packageDirs, installCmd, lastInstall)) {
      dirs.push({ dir, reason: 'stale' });
    }
  }
  return dirs.length > 0 ? { kind: 'drift', dirs } : { kind: 'current' };
}

/** Canonical description of what a state says needs installing. */
function stateSignature(cloneDir: string, state: DependencyState): string {
  if (state.kind !== 'drift') return state.kind;
  return state.dirs
    .map(({ dir, reason }) => `${path.relative(cloneDir, dir) || '.'}:${reason}`)
    .sort()
    .join('|');
}

/**
 * Content hash of every install input, keyed by clone-relative path. Content,
 * not mtime: a timestamp can't tell an edit that landed mid-install from the
 * installer's own write, and a rewrite with identical bytes is not a change.
 */
function installInputContents(cloneDir: string, packageDirs: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const dir of packageDirs) {
    for (const f of JS_INSTALL_INPUTS) {
      let buf: Buffer;
      try {
        buf = readFileSync(path.join(dir, f));
      } catch {
        continue;
      }
      out.set(
        path.join(path.relative(cloneDir, dir), f),
        createHash('sha256').update(buf).digest('hex'),
      );
    }
  }
  return out;
}

function contentsSignature(contents: Map<string, string>): string {
  return [...contents]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, h]) => `${k}:${h}`)
    .join('|');
}

/**
 * Whether an install input changed while an install ran, so the install may
 * have read the old contents. A lockfile that did not exist before is the
 * installer's own output and doesn't count. A pre-existing lockfile the
 * installer rewrote does count: the follow-up install then finds it
 * consistent and leaves it byte-identical, so this converges after one extra
 * run. Frozen installs (`npm ci`, `--frozen-lockfile`) never write it.
 */
function inputsChangedDuringInstall(
  before: Map<string, string>,
  after: Map<string, string>,
): boolean {
  for (const key of before.keys()) if (!after.has(key)) return true;
  for (const [key, hash] of after) {
    const prior = before.get(key);
    if (prior === hash) continue;
    if (prior === undefined && JS_LOCKFILES.includes(path.basename(key))) continue;
    return true;
  }
  return false;
}

/**
 * Per-clone lock for everything that writes node_modules: provisioning from
 * the project checkout and every install, background or awaited. The entry
 * is set synchronously on acquire, so there is no gap between "nobody is
 * installing" and "I am": two `npm ci`s over one tree delete each other's
 * packages, and provisioning into a tree `npm ci` just emptied corrupts it.
 */
const dependencyLocks = new Map<string, Promise<void>>();
/** A background setup that arrived while the lock was held; runs once it frees up. */
const pendingBackgroundSetup = new Map<string, () => void>();
/**
 * Set while a clone's dependencies must be reinstalled no matter what the
 * freshness checks say: an install failed, or its inputs kept changing
 * under it. Lives in the git dir, so it survives a Hub restart and an
 * `npm ci` that wipes node_modules (and the records in it), and never shows
 * up in `git status`. Cleared only by an install that succeeds with inputs
 * unchanged from start to finish.
 */
const INSTALL_RETRY_MARKER = 'agent-hub-dependency-install-retry';

/**
 * Where the Hub keeps per-clone install state: the git dir, so it survives
 * Hub restarts and `npm ci` wiping node_modules and never shows in
 * `git status` (a dotfile in the clone when there is no git dir).
 */
function installStatePath(cloneDir: string, name: string): string {
  const gitDir = resolveGitDir(cloneDir);
  return gitDir ? path.join(gitDir, name) : path.join(cloneDir, `.${name}`);
}

function installRetryMarkerPath(cloneDir: string): string {
  return installStatePath(cloneDir, INSTALL_RETRY_MARKER);
}

/**
 * The last Hub install that succeeded with stable inputs, for any installer:
 * its command and each package dir's {@link dirInputsHash} at that moment.
 * Per-dir records exist only where the installer leaves a stamp proving it
 * wrote that dir; for the rest (bun, commands naming no manager, installs
 * made outside the Hub) this is the content evidence that an input or the
 * command changed since, which mtimes can't give when the edit lands right
 * after the install. It can only make a dir stale, never certify one: a dir
 * already stale at that install still matches its hash and falls through to
 * its own evidence.
 */
const LAST_INSTALL = 'agent-hub-last-install.json';

interface LastInstall {
  command: string;
  /** Clone-relative dir -> dirInputsHash at the last clean install. */
  inputs: Record<string, string>;
}

/**
 * Package dirs (clone-relative) that had a node_modules right after the last
 * clean Hub install. It is the only evidence that tells a child whose
 * node_modules was deleted since (broken, must reinstall) from an
 * independent package the install never populates (leave alone).
 */
const INSTALLED_DIRS = 'agent-hub-installed-dirs';

function readInstalledDirs(cloneDir: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(installStatePath(cloneDir, INSTALLED_DIRS), 'utf8'),
    );
    return new Set(Array.isArray(parsed) ? parsed.filter((d) => typeof d === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeInstalledDirs(cloneDir: string, packageDirs: string[]): void {
  const installed = packageDirs
    .filter((dir) => existsSync(path.join(dir, 'node_modules')))
    .map((dir) => path.relative(cloneDir, dir))
    .sort();
  try {
    writeFileSync(
      installStatePath(cloneDir, INSTALLED_DIRS),
      `${JSON.stringify(installed)}\n`,
      'utf8',
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Could not record installed package dirs in ${cloneDir}:`, message);
  }
}

function readLastInstall(cloneDir: string): LastInstall | null {
  try {
    const parsed = JSON.parse(
      readFileSync(installStatePath(cloneDir, LAST_INSTALL), 'utf8'),
    ) as Partial<LastInstall>;
    if (typeof parsed.command !== 'string' || !parsed.inputs || typeof parsed.inputs !== 'object') {
      return null;
    }
    return { command: parsed.command, inputs: parsed.inputs };
  } catch {
    return null;
  }
}

/**
 * Update the last-install snapshot after a clean install. A dir's hash is
 * replaced only when there is evidence this install wrote its node_modules
 * ({@link installEvidence} changed). An untouched dir keeps its previous
 * hash, so drift already known for it survives until something actually
 * installs it; with no previous hash it gets none (no content signal).
 */
function writeLastInstall(
  cloneDir: string,
  installCmd: string,
  packageDirs: string[],
  evidenceBefore: Map<string, string | null>,
): void {
  const stamps = completionStamps(installCmd);
  const previous = readLastInstall(cloneDir);
  const inputs: Record<string, string> = {};
  for (const dir of packageDirs) {
    const rel = path.relative(cloneDir, dir);
    const now = installEvidence(dir, stamps);
    const touched = evidenceBefore.has(dir) && now !== null && now !== evidenceBefore.get(dir);
    if (touched) inputs[rel] = dirInputsHash(dir, packageDirs, installCmd);
    else if (previous?.inputs[rel] !== undefined) inputs[rel] = previous.inputs[rel];
  }
  try {
    writeFileSync(
      installStatePath(cloneDir, LAST_INSTALL),
      `${JSON.stringify({ command: installCmd, inputs })}\n`,
      'utf8',
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Could not record last install in ${cloneDir}:`, message);
  }
}

function installRetryRequired(cloneDir: string): boolean {
  return existsSync(installRetryMarkerPath(cloneDir));
}

function setInstallRetryRequired(cloneDir: string, required: boolean): void {
  const marker = installRetryMarkerPath(cloneDir);
  try {
    if (required) writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8');
    else rmSync(marker, { force: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Could not update install retry marker in ${cloneDir}:`, message);
  }
}

/**
 * Identity of an install situation for the no-repeat memo: the command, the
 * input contents, and what the dependency state says still needs installing.
 */
function installAttemptKey(
  installCmd: string,
  contents: Map<string, string>,
  stateSig: string,
): string {
  return `${installCmd}\0${contentsSignature(contents)}\0${stateSig}`;
}

/**
 * Input contents after the last successful background install per clone.
 * Keyed by {@link installAttemptKey}, including the state observed right
 * after that success. When the clone is in exactly that situation again,
 * rerunning can't change the outcome, e.g. a sub-package the command doesn't
 * install. A different command, input or state, or a pending retry, runs.
 */
const lastSuccessfulInstallInputs = new Map<string, string>();
/** Follow-up installs allowed for inputs that keep changing mid-install. */
const MAX_INSTALL_FOLLOW_UPS = 2;

function withDependencyLock<T>(cloneDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = dependencyLocks.get(cloneDir) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  dependencyLocks.set(cloneDir, tail);
  void tail.then(() => {
    if (dependencyLocks.get(cloneDir) !== tail) return;
    dependencyLocks.delete(cloneDir);
    const pending = pendingBackgroundSetup.get(cloneDir);
    if (pending) {
      pendingBackgroundSetup.delete(cloneDir);
      pending();
    }
  });
  return run;
}

/** Resolves once no dependency work is queued or running for this clone. */
async function waitForDependencyLock(cloneDir: string): Promise<void> {
  for (;;) {
    const held = dependencyLocks.get(cloneDir);
    if (!held) return;
    await held;
    // Let the release handler (and any pending setup it starts) run.
    await Promise.resolve();
  }
}

function runBackgroundInstallCommand(
  installCmd: string,
  cloneDir: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    exec(installCmd, { cwd: cloneDir, timeout: timeoutMs, env: installChildEnv }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
}

interface InstallOutcome {
  /** The command exited 0. */
  ok: boolean;
  /** No install input (in any package dir, as rediscovered afterwards) changed while it ran. */
  stable: boolean;
  error?: unknown;
}

/**
 * The one install protocol every Hub install follows, background or awaited.
 * Caller holds the dependency lock.
 *
 * 1. Mark retry-required first, so a Hub exit mid-install (after the package
 *    manager wrote its stamp but before the command returned) still forces a
 *    reinstall on the next open.
 * 2. Discover package dirs and snapshot their inputs, run the command, then
 *    discover and snapshot again: a workspace member created mid-install
 *    shows up as a changed input rather than being missed by both snapshots.
 * 3. Only success with unchanged inputs records what was installed (for dirs
 *    whose stamp identity this run changed) and clears the retry marker.
 */
async function installOnce(
  cloneDir: string,
  installCmd: string,
  run: () => Promise<void>,
): Promise<InstallOutcome> {
  setInstallRetryRequired(cloneDir, true);
  lastSuccessfulInstallInputs.delete(cloneDir);
  const stamps = completionStamps(installCmd);
  const beforeDirs = await discoverPackageDirs(cloneDir);
  const before = installInputContents(cloneDir, beforeDirs);
  const stampsBefore = snapshotStampIdentities(beforeDirs, stamps);
  const evidenceBefore = snapshotInstallEvidence(beforeDirs, stamps);
  let ok = true;
  let error: unknown;
  try {
    await run();
    console.log(`[Workspace] Install completed in ${cloneDir}`);
  } catch (err: unknown) {
    ok = false;
    error = err;
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Workspace] Install failed in clone ${cloneDir}:`, message);
  }
  const afterDirs = await discoverPackageDirs(cloneDir);
  const after = installInputContents(cloneDir, afterDirs);
  const stable = !inputsChangedDuringInstall(before, after);
  if (ok && stable) {
    recordInstalledInputs(afterDirs, stampsBefore, installCmd);
    writeLastInstall(cloneDir, installCmd, afterDirs, evidenceBefore);
    writeInstalledDirs(cloneDir, afterDirs);
    setInstallRetryRequired(cloneDir, false);
    // What was still left to install right after a clean success: the same
    // situation later means rerunning can't help; any difference (a dir
    // emptied or deleted since, a changed input or command) means it can.
    const settled = dependencyState(cloneDir, afterDirs, installCmd);
    lastSuccessfulInstallInputs.set(
      cloneDir,
      installAttemptKey(installCmd, after, stateSignature(cloneDir, settled)),
    );
  }
  return { ok, stable, error };
}

/**
 * Background install on session open; runs under the dependency lock.
 *
 * Every chat turn re-opens the session worktree. `npm ci` deletes
 * node_modules before reinstalling, so re-running it on each turn pulls the
 * dependencies out from under a running preview dev server and its next
 * rebuild fails to resolve packages. So: skip while current, don't repeat a
 * successful install for identical inputs unless the deps are broken, and
 * reinstall right away when an input changed while the install ran.
 */
async function backgroundInstallLocked(
  cloneDir: string,
  installCmd: string,
  timeoutMs: number,
): Promise<void> {
  const packageDirs = await discoverPackageDirs(cloneDir);
  const retry = installRetryRequired(cloneDir);
  const state = dependencyState(cloneDir, packageDirs, installCmd);
  if (state.kind === 'current' && !retry) {
    clearDependencyInstallFailureMarker(cloneDir);
    return;
  }
  if (
    state.kind === 'drift' &&
    !retry &&
    lastSuccessfulInstallInputs.get(cloneDir) ===
      installAttemptKey(
        installCmd,
        installInputContents(cloneDir, packageDirs),
        stateSignature(cloneDir, state),
      )
  ) {
    console.warn(
      `[Workspace] "${installCmd}" already succeeded here and left ` +
        `${state.dirs.map((d) => `${path.relative(cloneDir, d.dir) || '.'} ${d.reason}`).join(', ')} ` +
        `in ${cloneDir}; not rerunning until the command, an input or that state changes`,
    );
    return;
  }
  for (let run = 0; run <= MAX_INSTALL_FOLLOW_UPS; run++) {
    console.log(`[Workspace] Running "${installCmd}" in clone ${cloneDir} (background)`);
    const outcome = await installOnce(cloneDir, installCmd, () =>
      runBackgroundInstallCommand(installCmd, cloneDir, timeoutMs),
    );
    if (outcome.stable) return;
    console.log(`[Workspace] Install inputs changed during install in ${cloneDir}; reinstalling`);
  }
  console.warn(
    `[Workspace] Install inputs kept changing in ${cloneDir}; next session open retries`,
  );
}

/**
 * Locate THIS server's own compiled `node-pty` module dir so session-worktree
 * installs that can't build node-pty (host without a C toolchain) can heal it by
 * copying a guaranteed ABI-matched prebuilt (see
 * `scripts/ensure-native-modules.mjs`). Resolving through the server's own module
 * graph makes the donor correct on ANY deployment topology — Docker
 * (`/app/server/node_modules/node-pty`), PM2 / bare host
 * (`~/projects/agent-hub/server/node_modules/node-pty`), etc. — instead of relying
 * on the healer's hardcoded `/app` fallback. Returns null when this server itself
 * has no node-pty (nothing to donate; the healer then degrades the Terminal).
 *
 * `requireResolve` is injectable so resolution works without a real node-pty
 * on disk.
 */
export function resolveHostNodePtyDonor(
  requireResolve: (id: string) => string = createRequire(import.meta.url).resolve,
): string | null {
  try {
    // node-pty/package.json is always present when the module is installed; its
    // dir is the module root the healer copies from.
    return path.dirname(requireResolve('node-pty/package.json'));
  } catch {
    return null;
  }
}

/**
 * Precedence for the session-install `AGENT_HUB_NODE_PTY_DONOR`:
 *   1. An operator-provided value on the Hub process env always wins.
 *   2. Otherwise default to this server's own node-pty (`hostDonor`).
 *   3. If neither exists, contribute nothing (the healer degrades the Terminal).
 * Returns the env patch to merge into the install env — `{}` in cases 1 and 3
 * (case 1 already carries the value through the `process.env` spread).
 */
export function nodePtyDonorEnvOverride(
  env: NodeJS.ProcessEnv,
  hostDonor: string | null,
): NodeJS.ProcessEnv {
  if (env.AGENT_HUB_NODE_PTY_DONOR || !hostDonor) return {};
  return { AGENT_HUB_NODE_PTY_DONOR: hostDonor };
}

/**
 * This server's own node-pty, used as the default donor for the session-install
 * env (see {@link nodePtyDonorEnvOverride}).
 */
const hostNodePtyDonor = resolveHostNodePtyDonor();

const installChildEnv: NodeJS.ProcessEnv = {
  // Scrub leaked PYTHONHOME/PYTHONPATH/VIRTUAL_ENV and pin the system Python so
  // node-gyp can compile native addons during a cold host-worktree `npm ci`.
  // Session startup skips its own hooks on host, but this install can run before
  // any sanitized chat/HostSessionEnv spawn exists, so it must sanitize too.
  ...sanitizeSpawnPythonEnv(childEnvFromHub(process.env)),
  // Provisioning and some hosts run the server with NODE_ENV=production, which
  // would otherwise make npm omit devDependencies despite --include=dev in some paths.
  NODE_ENV: 'development',
  // PEP 668: Debian/Ubuntu mark the system Python as "externally managed", so any
  // project install command that runs `pip install ...` outside a venv fails with
  // `error: externally-managed-environment`. Session clones are ephemeral / scoped,
  // which is the case pip's PEP 668 doc carves out as safe to opt out of. The env
  // var is inert for venv-based install commands, so it costs nothing when users
  // create a venv themselves. Operators who want PEP 668 enforcement back can set
  // `PIP_REQUIRE_VIRTUALENV=1` in their host environment — pip honours that over
  // PIP_BREAK_SYSTEM_PACKAGES.
  PIP_BREAK_SYSTEM_PACKAGES: '1',
  // node-pty is an OPTIONAL dependency the Terminal needs; it has no linux-x64
  // prebuild, so session worktrees on a toolchain-less host can't build it. The
  // `postinstall` healer copies a compatible prebuilt from a donor — point it at
  // this server's own node-pty (resolved above) unless the operator already set
  // AGENT_HUB_NODE_PTY_DONOR, which survives the process.env spread and wins.
  ...nodePtyDonorEnvOverride(process.env, hostNodePtyDonor),
};

/**
 * macOS and minimal Linux images often ship `python3` but not a `pip` shim.
 * Project install commands conventionally use `pip install …`; rewrite to
 * `python3 -m pip install …` so the same strings work in dev and in Docker
 * (where we symlink `pip → pip3`).
 */
export function normalizeInstallCommandForHost(cmd: string): string {
  return cmd.replace(/\bpip(\s+install\b)/g, 'python3 -m pip$1');
}

interface NodeModulesEntry {
  relative: string;
  absolute: string;
}

interface SetupDependenciesOptions {
  /** When true, block until install finishes (deferred session publish path). */
  awaitInstall: boolean;
  /** When true, use {@link resolveSessionInstallCommand} (install:all for monorepos). */
  preferInstallAllScript: boolean;
}

/**
 * Vitest sets AGENT_HUB_TEST_MODE=1 (server/vitest.config.ts). Session clones
 * created during tests must not block on `npm install`: shallow fixtures rarely
 * ship lockfiles, and awaiting monorepo `install:all` against the checkout blows
 * hook timeouts.
 *
 * Production also uses non-blocking install here so session startup is not
 * stalled by a cold `install:all`. {@link ensureSessionWorktreeDependenciesInstalled}
 * awaits install immediately before `changes_ready` / `git commit` so Husky
 * pre-commit hooks still run when the user publishes.
 */
function sessionWorkspaceDependencyInstallOpts(): Pick<
  SetupDependenciesOptions,
  'awaitInstall' | 'preferInstallAllScript'
> {
  if (process.env.AGENT_HUB_TEST_MODE === '1') {
    return { awaitInstall: false, preferInstallAllScript: false };
  }
  return { awaitInstall: false, preferInstallAllScript: true };
}

/**
 * Block until the session worktree has node_modules (and eslint when `.husky`
 * exists) so Husky / project pre-commit can run. Skipped entirely under
 * `AGENT_HUB_TEST_MODE=1` (see {@link sessionWorkspaceDependencyInstallOpts}).
 */
export async function ensureSessionWorktreeDependenciesInstalled(
  projectCwd: string,
  sessionCloneDir: string,
  installCommand: string | null | undefined,
): Promise<void> {
  if (process.env.AGENT_HUB_TEST_MODE === '1') {
    return;
  }
  await setupDependencies(projectCwd, sessionCloneDir, installCommand ?? null, {
    awaitInstall: true,
    preferInstallAllScript: true,
  });
}

/**
 * Give a new checkout the source folder's node_modules (linked, else
 * installed) without blocking, the same way session clones are set up.
 * Desktop-run session worktrees use this; skipped under test mode.
 */
export async function provisionCheckoutDependencies(
  sourceDir: string,
  checkoutDir: string,
  installCommand: string | null = null,
): Promise<void> {
  if (process.env.AGENT_HUB_TEST_MODE === '1') return;
  await setupDependencies(
    sourceDir,
    checkoutDir,
    installCommand,
    sessionWorkspaceDependencyInstallOpts(),
  );
}

function resolveInstallCommand(
  cloneDir: string,
  installCommand: string | null,
  preferInstallAllScript: boolean,
): string | null {
  if (preferInstallAllScript) {
    return resolveSessionInstallCommand(cloneDir, installCommand);
  }
  return installCommand || detectInstallCommand(cloneDir);
}

/**
 * Link node_modules from the project cwd when present, otherwise run the package manager.
 * Session clones pass `awaitInstall: false` at setup time; see
 * {@link ensureSessionWorktreeDependenciesInstalled} for the awaited path before commit.
 */
/** Bound the reflink copy so a pathological tree can't stall session provisioning. */
const NODE_MODULES_REFLINK_TIMEOUT_MS = 60_000;

/**
 * Max concurrent directories walked by {@link hardlinkCopyDir}. A real
 * `node_modules` has tens of thousands of files, so an unbounded fan-out would
 * queue that many concurrent fs ops with no backpressure (EMFILE / memory
 * spikes). A small fixed pool caps in-flight file descriptors while keeping the
 * walk off the event loop — mirrors {@link WORKSPACE_CLEANUP_CONCURRENCY}.
 */
const NODE_MODULES_HARDLINK_CONCURRENCY = 8;

type NodeModulesProvisionMode = 'reflink' | 'hardlink' | 'copy' | 'symlink';

/** Best-effort remove a partial target left by a failed tier so the next one starts clean. */
async function clearPartialProvisionTarget(target: string): Promise<void> {
  try {
    await rmAsync(target, { recursive: true, force: true });
  } catch {
    // best effort — the next tier's own create will surface a real error
  }
}

/**
 * Recursively hardlink-copy a directory tree: real directories, symlinks
 * recreated as symlinks (never followed), regular files hardlinked (`link`).
 *
 * Fully async (fs/promises) so the O(files) syscall storm across a large
 * `node_modules` runs off the shared event loop — blocking that traversal inline
 * is the prod I/O-wait pattern this module must avoid. The walk is a fixed pool
 * of {@link NODE_MODULES_HARDLINK_CONCURRENCY} workers draining a growing
 * directory queue (the bounded worker-pool shape used for workspace cleanup),
 * so in-flight fs ops stay capped instead of fanning out unboundedly.
 *
 * Hardlinking isolates **deletion**: removing the copy unlinks its own dir
 * entries and decrements file link counts, so the donor's separate tree and its
 * inodes survive — exactly what a project-run `npm ci` (delete-then-reinstall)
 * needs, on any same-device filesystem including ext4/overlayfs where reflink is
 * unavailable. Caveat: files share inodes, so an **in-place** modification of an
 * existing file (`npm rebuild`, `patch-package`) would still reach the donor;
 * `npm ci`/`npm install` replace files by unlink+create, not in-place edit, so
 * that path is safe. Throws `EXDEV` when source and target are on different
 * devices — the caller falls through to a real byte copy.
 */
async function hardlinkCopyDir(source: string, target: string): Promise<void> {
  // Queue of directory pairs still to walk; workers push subdirs as they read
  // them. `active` counts dirs currently being processed so a worker that finds
  // the queue empty only exits once no peer could still enqueue more.
  const queue: Array<{ from: string; to: string }> = [{ from: source, to: target }];
  let active = 0;
  let firstError: unknown = null;

  const processDir = async (job: { from: string; to: string }): Promise<void> => {
    await mkdirAsync(job.to, { recursive: true });
    const entries = await readdirAsync(job.from, { withFileTypes: true });
    for (const entry of entries) {
      const from = path.join(job.from, entry.name);
      const to = path.join(job.to, entry.name);
      if (entry.isDirectory()) {
        queue.push({ from, to });
      } else if (entry.isSymbolicLink()) {
        await symlinkAsync(await readlinkAsync(from), to);
      } else {
        await linkAsync(from, to);
      }
    }
  };

  const worker = async (): Promise<void> => {
    // `shift()` + `active++` run with no `await` between them, so no peer can
    // interleave and observe a job in flight yet uncounted.
    for (;;) {
      const job = queue.shift();
      if (job === undefined) {
        if (active === 0) return;
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      active++;
      try {
        await processDir(job);
      } catch (err) {
        if (firstError === null) firstError = err;
        queue.length = 0; // stop producing; let in-flight workers drain
      } finally {
        active--;
      }
    }
  };

  await Promise.all(Array.from({ length: NODE_MODULES_HARDLINK_CONCURRENCY }, () => worker()));
  if (firstError !== null) throw firstError;
}

/**
 * Provision one `node_modules` dir in a fresh session worktree from the shared
 * project checkout, returning how it was materialized.
 *
 * A junction symlink is near-free but lets a project build that runs a package
 * manager in the linked dir (e.g. a `build_app` script that runs `npm ci` in
 * `frontend/`) recurse THROUGH the link and delete/mutate packages in the shared
 * donor tree — npm's parallel remover then races to `ENOTEMPTY` on a random
 * nested dir, and, worse, the corruption lands on the inode every other
 * worktree's symlink also points at, so later fresh sessions fail too.
 *
 * Tiered strategy, each tier giving the session its own dir tree a project
 * `npm ci` can wipe without touching the donor:
 *   1. **reflink** — `cp --reflink=always` (GNU coreutils / Linux CoW: xfs
 *      formatted `reflink=1`, btrfs). Isolates deletion AND in-place edits at
 *      ~zero data cost. `--reflink=always` fails fast instead of degrading to a
 *      slow full copy. macOS/BSD `cp` has no `--reflink` (APFS clones need
 *      `cp -c`); those hosts fall through to the hardlink tier.
 *   2. **hardlink** — recursive async `link` copy. Isolates deletion on any
 *      same-device filesystem (ext4/overlayfs — Docker and the DinD Finalize
 *      runners), where reflink is unavailable. In-place-edit caveat per
 *      {@link hardlinkCopyDir}.
 *   3. **copy** — real recursive byte copy. Full isolation when source/target
 *      are cross-device (`EXDEV` from the hardlink tier).
 *   4. **symlink**: a junction, i.e. the shared-donor corruption hazard above.
 *      Last resort only (all copies failed, or a symlinked donor that can't be
 *      cloned without dereferencing). Logged at error level naming the hazard so
 *      it is greppable rather than silent.
 *
 * Fully async: every tier runs off the shared event loop (promisified `execFile`
 * for reflink, fs/promises walk for hardlink/copy) so concurrent session setup
 * never stalls HTTP/WS handling — the O(files) sync-syscall pattern this replaces
 * is a known prod I/O-wait cause.
 */
async function provisionNodeModules(
  absoluteSource: string,
  target: string,
): Promise<NodeModulesProvisionMode> {
  // A symlinked donor can't be copied without dereferencing (which would clone a
  // link back into the donor); keep the legacy junction there. Log it below.
  let sourceIsDir = false;
  try {
    sourceIsDir = (await lstatAsync(absoluteSource)).isDirectory();
  } catch {
    sourceIsDir = false;
  }

  if (sourceIsDir) {
    // Tier 1: reflink (CoW).
    try {
      await execFileP('cp', ['--reflink=always', '-a', absoluteSource, target], {
        timeout: NODE_MODULES_REFLINK_TIMEOUT_MS,
      });
      return 'reflink';
    } catch (err) {
      // Reflink-unsupported is the common expected case (ext4/overlayfs), so this
      // stays at debug level — but the message keeps a genuine misconfiguration
      // (cp missing, EPERM) triageable instead of fully silent.
      const code = (err as NodeJS.ErrnoException)?.code;
      console.debug(
        `[Workspace] reflink copy unavailable for ${target} (${code ?? 'error'}); ` +
          `trying hardlink`,
      );
      await clearPartialProvisionTarget(target);
    }

    // Tier 2: hardlink-copy (same-device deletion isolation, incl. ext4/overlayfs).
    try {
      await hardlinkCopyDir(absoluteSource, target);
      return 'hardlink';
    } catch (err) {
      await clearPartialProvisionTarget(target);
      // Only a cross-device donor (EXDEV) should reach the byte-copy tier; any
      // other hardlink failure is unexpected and worth a breadcrumb.
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EXDEV') {
        console.warn(
          `[Workspace] hardlink-copy of node_modules failed for ${target} ` +
            `(${code ?? 'unknown'}); trying a full copy`,
        );
      }
    }

    // Tier 3: real byte copy (cross-device donor).
    try {
      await cpAsync(absoluteSource, target, { recursive: true });
      return 'copy';
    } catch (err) {
      await clearPartialProvisionTarget(target);
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Workspace] full copy of node_modules failed for ${target}: ${message}`);
    }
  }

  // Tier 4: last resort, the donor-corrupting junction. Never silent.
  console.error(
    `[Workspace] node_modules provisioning fell back to a junction symlink for ${target} ` +
      `-> ${absoluteSource}. This is a shared-donor corruption hazard: a project-run 'npm ci' in ` +
      `this dir can delete or mutate the SHARED donor tree, breaking other sessions. ` +
      `(reflink/hardlink/copy all failed, or the donor is itself a symlink.)`,
  );
  await symlinkAsync(absoluteSource, target, 'junction');
  return 'symlink';
}

async function setupDependencies(
  sourceDir: string,
  cloneDir: string,
  installCommand: string | null,
  options: SetupDependenciesOptions,
): Promise<void> {
  if (options.awaitInstall) {
    await withDependencyLock(cloneDir, () =>
      provisionAndInstallLocked(sourceDir, cloneDir, installCommand, options, () => undefined),
    );
    return;
  }
  // A background setup while the lock is held is coalesced into one run after
  // it frees up: the holder is already writing node_modules, so this open
  // must neither wait minutes for it nor start a second install.
  if (dependencyLocks.has(cloneDir)) {
    pendingBackgroundSetup.set(cloneDir, () => {
      void setupDependencies(sourceDir, cloneDir, installCommand, options).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[Workspace] Deferred dependency setup failed in ${cloneDir}:`, message);
      });
    });
    return;
  }
  // Callers get node_modules provisioned before returning; the install
  // itself keeps running (and holding the lock) in the background.
  let provisioned!: () => void;
  const ready = new Promise<void>((resolve) => {
    provisioned = resolve;
  });
  void withDependencyLock(cloneDir, () =>
    provisionAndInstallLocked(sourceDir, cloneDir, installCommand, options, provisioned),
  )
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Workspace] Background dependency setup failed in ${cloneDir}:`, message);
    })
    .finally(provisioned);
  await ready;
}

/**
 * Link node_modules from the project checkout when present, then install.
 * Caller holds the dependency lock. `onProvisioned` fires once node_modules
 * provisioning is done, before any install starts.
 */
async function provisionAndInstallLocked(
  sourceDir: string,
  cloneDir: string,
  installCommand: string | null,
  options: SetupDependenciesOptions,
  onProvisioned: () => void,
): Promise<void> {
  const nodeModulesDirs: NodeModulesEntry[] = [];

  const rootNM = path.join(sourceDir, 'node_modules');
  if (existsSync(rootNM)) {
    nodeModulesDirs.push({ relative: 'node_modules', absolute: rootNM });
  }

  try {
    const entries = readdirSync(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (['node_modules', '.git', 'dist', 'build', '.worktrees'].includes(entry.name)) continue;
      const subNM = path.join(sourceDir, entry.name, 'node_modules');
      if (existsSync(subNM)) {
        nodeModulesDirs.push({
          relative: path.join(entry.name, 'node_modules'),
          absolute: subNM,
        });
      }
    }
  } catch {
    // Ignore — subdirectory scan is best-effort
  }

  if (nodeModulesDirs.length > 0) {
    let linked = 0;
    const byMode: Record<NodeModulesProvisionMode, number> = {
      reflink: 0,
      hardlink: 0,
      copy: 0,
      symlink: 0,
    };
    for (const { relative, absolute } of nodeModulesDirs) {
      const target = path.join(cloneDir, relative);
      if (existsSync(target)) continue;

      const parentDir = path.dirname(target);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true });
      }

      try {
        const mode = await provisionNodeModules(absolute, target);
        linked++;
        byMode[mode]++;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[Workspace] Failed to provision ${relative}:`, message);
      }
    }
    if (linked > 0) {
      console.log(
        `[Workspace] Provisioned ${linked} node_modules from source project ` +
          `(reflink: ${byMode.reflink}, hardlink: ${byMode.hardlink}, ` +
          `copy: ${byMode.copy}, symlink: ${byMode.symlink})`,
      );
    }
    if (linked > 0 && !needsDependencyInstall(cloneDir)) {
      clearDependencyInstallFailureMarker(cloneDir);
      return;
    }
    if (linked > 0 && needsDependencyInstall(cloneDir)) {
      console.warn(
        `[Workspace] Symlinked node_modules from source are incomplete for this clone (${cloneDir}) — running install`,
      );
    }
  }

  onProvisioned();
  const resolved = resolveInstallCommand(cloneDir, installCommand, options.preferInstallAllScript);
  if (!resolved) {
    return;
  }
  const installCmd = normalizeInstallCommandForHost(resolved);

  const timeoutMs = options.awaitInstall
    ? SESSION_INSTALL_TIMEOUT_MS
    : BACKGROUND_INSTALL_TIMEOUT_MS;

  if (options.awaitInstall) {
    if (!needsDependencyInstall(cloneDir)) {
      clearDependencyInstallFailureMarker(cloneDir);
      return;
    }
    const prior = readDependencyInstallFailureMarker(cloneDir);
    if (prior) {
      throw new SessionDependencyInstallError(
        `[Workspace] Session dependency install previously failed (${cloneDir}): ${prior}`,
      );
    }
    console.log(`[Workspace] Running "${installCmd}" in ${cloneDir} (awaiting completion)`);
    const outcome = await installOnce(cloneDir, installCmd, async () => {
      await execP(installCmd, {
        cwd: cloneDir,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        env: installChildEnv,
      });
    });
    if (!outcome.ok) {
      const message =
        outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      // The marker makes every later open fail fast, so it is only for installs
      // that would fail again.
      if (!noteHostExhaustion(outcome.error)) {
        writeDependencyInstallFailureMarker(cloneDir, message);
      }
      throw new SessionDependencyInstallError(
        `[Workspace] Dependency install failed in ${cloneDir}: ${message}`,
      );
    }
    clearDependencyInstallFailureMarker(cloneDir);
    return;
  }

  await backgroundInstallLocked(cloneDir, installCmd, timeoutMs);
}

async function copyFallback(projectCwd: string, destDir: string): Promise<string> {
  try {
    await mkdirAsync(destDir, { recursive: true });
    // Async byte copy so this O(files) walk stays off the shared event loop
    // (same reason as provisionNodeModules — a large source tree copied inline
    // is a known prod I/O-wait cause).
    await cpAsync(projectCwd, destDir, {
      recursive: true,
      filter: (src: string) => {
        const base = path.basename(src);
        return !['node_modules', '.git', '.worktrees', 'dist', 'build'].includes(base);
      },
    });
    console.log(`[Workspace] Created copy fallback: ${destDir}`);
    return destDir;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Workspace] Copy fallback failed:`, message);
    return projectCwd;
  }
}

/**
 * Token resolver injected for tests — production calls
 * {@link defaultResolveInstallationToken} which talks to GitHub.
 *
 * Returns the bare installation token string (no `x-access-token:` prefix)
 * or `null` when no GitHub App installation is configured / matched. The
 * caller is responsible for redacting this value before logging or
 * broadcasting; see `redactToken` in `clone-url-auth.ts`.
 */
export type InstallationTokenResolver = (repoUrl: string) => Promise<string | null>;

async function defaultResolveInstallationToken(_repoUrl: string): Promise<string | null> {
  // The reviewer GitHub App was removed; there is no installation token to
  // mint. Clones fall back to the per-user GitHub credential below.
  return null;
}

/**
 * Ensure `projectCwd` exists and is a git repo by auto-cloning from
 * `repoUrl` when missing or non-git. No-op when the path already holds a
 * git repo, or when `repoUrl` is unset.
 *
 * On clone success, the parent of `projectCwd` is created with `mkdir -p`
 * and the repo is fetched at full depth so subsequent worktree creation
 * has the history it needs. Failures are surfaced as a clean error
 * carrying the unauthenticated `repoUrl` and project id — the auth-injected
 * URL and token are redacted from the message before throwing so they
 * never reach the WebSocket log or stderr.
 *
 * @returns `true` when a clone happened; `false` when nothing was done
 * (path already a git repo, or repoUrl unset). The boolean is mostly for
 * tests; production callers can ignore it.
 */
export async function ensureProjectRepoCloned(
  projectCwd: string,
  repoUrl: string | null | undefined,
  options: {
    projectId?: string;
    resolveToken?: InstallationTokenResolver;
    /**
     * When set, and the GitHub App installation token resolver returns
     * `null`, the user's per-user GitHub credential (OAuth user-to-server
     * token preferred, skill-credentials PAT as fallback) is used so
     * private repos still clone for self-hosters without the GitHub App
     * installed. Auth is injected via a per-invocation `-c
     * http.<host>.extraheader=…` arg (the GH Actions pattern), so the
     * token never lands in the resulting repo's on-disk `.git/config`.
     * Installation token wins when both exist — preserves bot attribution.
     */
    requestingUserId?: string | null;
    /**
     * Test seam — defaults to `resolveUserGithubToken` with the current
     * server config's OAuth credentials. Returns a Promise so the OAuth
     * refresh path can run. Override in tests to short-circuit token
     * resolution without touching the orgs DB or the OAuth refresh
     * endpoint.
     */
    resolveUserToken?: (userId: string) => Promise<string | null>;
  } = {},
): Promise<boolean> {
  if (!repoUrl) return false;

  // Fast-path — already a healthy git repo, nothing to do.
  if (existsSync(projectCwd) && (await probeGitRepo(projectCwd))) {
    return false;
  }

  const parsed = classifyCloneUrl(repoUrl);
  if (parsed.kind !== 'github-https') {
    // PATCH validator already rejects SSH / non-github URLs, so this is
    // belt-and-braces: surface a clean error if a project somehow holds a
    // bad URL (e.g. legacy row, manual JSON edit) instead of letting `git
    // clone` blow up with a cryptic message.
    throw new Error(
      `Auto-clone failed for project ${options.projectId ?? '<unknown>'}: repoUrl ${repoUrl} is not a supported GitHub HTTPS URL.`,
    );
  }

  const resolveToken = options.resolveToken ?? defaultResolveInstallationToken;
  let token: string | null = null;
  try {
    token = await resolveToken(repoUrl);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    // Token mint failures are non-fatal here — fall through with the
    // unauthenticated URL so public repos still clone. If the repo is
    // private, git itself will surface a clear auth failure below and we
    // re-throw with the un-tokenized URL.
    console.warn(
      `[Workspace] Failed to mint installation token for ${repoUrl}: ${message} — falling back to unauthenticated clone`,
    );
  }

  // Per-user token fallback. Only consulted when the App installation
  // token is unavailable: the bot identity is preferred when present so
  // PR attribution / API rate buckets stay with the App. The user's
  // credential — OAuth user-to-server token first, skill-credentials PAT
  // second (see `resolveUserGithubToken`) — is injected via `-c
  // http.…extraheader=…` and never embedded into the clone URL, so it
  // cannot land in the on-disk `.git/config` of the resulting repo.
  let userToken: string | null = null;
  if (!token && options.requestingUserId) {
    const resolveToken =
      options.resolveUserToken ??
      ((uid: string) =>
        resolveUserGithubToken(uid, { oauthCredentials: resolveOAuthAppCredentials(config) }));
    userToken = await resolveToken(options.requestingUserId);
  }

  const cloneUrl = token ? buildAuthenticatedUrl(parsed, token) : repoUrl;
  const authArgs = userToken ? gitAuthArgsForGithubPat(userToken) : [];

  assertMayChangeFolder(projectCwd);
  // Existing zombie (path exists but not a git repo) → wipe before clone.
  if (existsSync(projectCwd)) {
    try {
      rmSync(projectCwd, { recursive: true, force: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Auto-clone failed for project ${options.projectId ?? '<unknown>'} (${repoUrl}): could not remove non-git directory at ${projectCwd}: ${message}`,
      );
    }
  }

  const parentDir = path.dirname(projectCwd);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }

  try {
    await cloneWithRetry(
      [...authArgs, 'clone', '--quiet', cloneUrl, projectCwd],
      { timeoutMs: CLONE_TIMEOUT_MS },
      projectCwd,
    );
  } catch (err: unknown) {
    // Strip both auth secrets from the error message before re-throwing
    // so the caller / log pipeline never sees the installation token or
    // the user token. `redactToken` is a no-op when its second argument
    // is falsy, so the chain is safe even when only one of the two is set.
    const raw = err instanceof Error ? err.message : String(err);
    const safeOnce = redactToken(raw, token);
    const safeTwice = redactToken(safeOnce, userToken);
    // Shape-based redaction catches base64-encoded `x-access-token:<TOKEN>`
    // values inside `-c http.<host>.extraheader=Authorization: basic …`
    // argv echoes, which the value-based passes above cannot reach.
    const safe = redactGitSecrets(safeTwice);
    throw new Error(
      `Auto-clone failed for project ${options.projectId ?? '<unknown>'} (${repoUrl}): ${safe}`,
    );
  }

  console.log(
    `[Workspace] Auto-cloned project ${options.projectId ?? '<unknown>'} from ${repoUrl} → ${projectCwd}${userToken && !token ? ' (user token)' : ''}`,
  );
  return true;
}

/**
 * Self-heal counterpart of {@link ensureProjectRepoCloned} for projects
 * hosted on Agent Hub (`gitHost: 'agenthub'`): clone `projectCwd` from the
 * Hub's bare repo (a local path — no auth, no GitHub). The resulting
 * clone's `origin` is the bare path, which is exactly the post-opt-in
 * origin contract, so session worktrees branched off this cwd push to
 * the Hub with no further rewriting.
 */
export async function ensureProjectCwdFromHostedRepo(
  projectCwd: string,
  hostedBarePath: string,
  options: { projectId?: string } = {},
): Promise<boolean> {
  if (existsSync(projectCwd) && (await probeGitRepo(projectCwd))) {
    return false;
  }
  if (!existsSync(hostedBarePath)) {
    throw new Error(
      `Auto-clone failed for project ${options.projectId ?? '<unknown>'}: hosted repo missing at ${hostedBarePath}`,
    );
  }

  assertMayChangeFolder(projectCwd);
  // Existing zombie (path exists but not a git repo) → wipe before clone.
  if (existsSync(projectCwd)) {
    rmSync(projectCwd, { recursive: true, force: true });
  }
  const parentDir = path.dirname(projectCwd);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }

  await cloneWithRetry(
    ['clone', '--quiet', hostedBarePath, projectCwd],
    { timeoutMs: CLONE_TIMEOUT_MS },
    projectCwd,
  );
  console.log(
    `[Workspace] Auto-cloned project ${options.projectId ?? '<unknown>'} from hosted repo ${hostedBarePath} → ${projectCwd}`,
  );
  return true;
}

export type ProjectCloneUpdateStatus = 'updated' | 'noop' | 'skipped' | 'error';

export interface ProjectCloneUpdateResult {
  status: ProjectCloneUpdateStatus;
  /** Short machine-ish reason for `skipped`/`error` (safe to log). */
  reason?: string;
  branch?: string;
  beforeSha?: string;
  afterSha?: string;
}

/**
 * Force an existing project working clone to match its remote, preserving
 * untracked files.
 *
 * WHY: {@link ensureProjectRepoCloned} only clones when the directory is
 * missing — its fast path returns immediately for a healthy repo. Nothing ever
 * updated an existing clone, so a long-lived project checkout (the `cwd` an
 * agent reads + branches worktrees from) could sit pinned for weeks while the
 * server itself moved on. This is the refresh-on-use fix: both the session
 * worktree path and the process-worktree path (heartbeat / cron / finalize)
 * call this when they use the clone, so it's current exactly when it's read.
 *
 * POLICY (chosen for this feature): `git fetch origin` then
 * `git reset --hard origin/<current-branch>`. This is a FORCE update — tracked
 * local edits/commits in the project clone are discarded so the tree always
 * matches the remote. Untracked files are left alone (no `git clean`) so
 * per-clone scratch files (e.g. a `MEMORY.md` an agent dropped) survive. A
 * detached HEAD, or a branch with no `origin/<branch>` counterpart, is skipped
 * rather than guessed at.
 *
 * `authArgs` is the pre-resolved git auth prefix (the `-c http.…extraheader=…`
 * pair from {@link gitAuthArgsForGithubPat}); the token is never written to the
 * clone's `.git/config`. Pass `[]` for public repos / no credential.
 *
 * Never throws — every failure is returned as `{ status: 'error', reason }`
 * with auth secrets redacted, so a best-effort refresh never blocks the caller.
 */
export async function updateProjectCloneToOrigin(
  projectCwd: string,
  authArgs: string[],
  opts: { projectId?: string; fetchTimeoutMs?: number } = {},
): Promise<ProjectCloneUpdateResult> {
  if (!existsSync(projectCwd) || !(await isGitRepo(projectCwd))) {
    return { status: 'skipped', reason: 'not-a-git-repo' };
  }
  if (!mayChangeRecordedFolder(projectCwd)) {
    return { status: 'skipped', reason: 'folder-of-the-live-hub' };
  }

  let branch: string;
  try {
    branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectCwd });
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    return { status: 'error', reason: redactGitSecrets(raw) };
  }
  // A detached HEAD has no branch to track; don't fabricate a reset target.
  if (!branch || branch === 'HEAD') {
    return { status: 'skipped', reason: 'detached-head' };
  }

  try {
    const before = await runGit(['rev-parse', 'HEAD'], { cwd: projectCwd });
    await runGit([...authArgs, 'fetch', 'origin', '--prune'], {
      cwd: projectCwd,
      timeoutMs: opts.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
    });
    // Confirm the remote actually has this branch before resetting; a
    // local-only branch (no `origin/<branch>`) would make reset fail — skip.
    try {
      await runGit(['rev-parse', '--verify', '--quiet', `origin/${branch}`], { cwd: projectCwd });
    } catch {
      return {
        status: 'skipped',
        reason: `no-remote-branch:origin/${branch}`,
        branch,
        beforeSha: before,
      };
    }
    const target = await runGit(['rev-parse', `origin/${branch}`], { cwd: projectCwd });
    if (target === before) {
      return { status: 'noop', branch, beforeSha: before, afterSha: before };
    }
    // FORCE: discard tracked local changes/commits; untracked files preserved
    // (no `git clean`). Resetting the *currently checked-out* branch in its own
    // clone is safe w.r.t. linked worktrees — git only blocks *checking out* a
    // branch that's checked out elsewhere, not resetting the current one.
    await runGit(['reset', '--hard', `origin/${branch}`], { cwd: projectCwd });
    const after = await runGit(['rev-parse', 'HEAD'], { cwd: projectCwd });
    return { status: 'updated', branch, beforeSha: before, afterSha: after };
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    return { status: 'error', reason: redactGitSecrets(raw), branch };
  }
}

/**
 * Get (or create) the dedicated workspace clone for a heartbeat/cron process.
 *
 * Serialised per `processKey` — see {@link withKeyedLock} for why overlapping
 * calls against one clone directory are unsafe.
 */
export function getOrCreateProcessWorktree(
  ...args: Parameters<typeof getOrCreateProcessWorktreeUnlocked>
): Promise<string> {
  return withKeyedLock(`process:${args[1]}`, () =>
    runProvisioning(() => getOrCreateProcessWorktreeUnlocked(...args)),
  );
}

/**
 * Callers must go through {@link getOrCreateProcessWorktree} so the per-key
 * lock is held — this body is not safe to run concurrently against itself.
 */
async function getOrCreateProcessWorktreeUnlocked(
  projectCwd: string,
  processKey: string,
  installCommand?: string | null,
  /** Optional `origin/<branch>` tip to reset/sync to (e.g. kanban `pr_base_branch`). */
  syncBaseBranch?: string | null,
  /** Optional auto-clone source for self-healing project workspaces (Project.repoUrl). */
  repoUrl?: string | null,
  /** Project id for error attribution; opaque to the worktree code. */
  projectId?: string,
  /**
   * `Project.githubRepo` (e.g. `Speakman-ai/agent-hub`). Drives the same
   * repo-aware Owner token resolution used by session clones so heartbeat
   * and cron process worktrees authenticate private GitHub HTTPS remotes.
   */
  githubRepo?: string | null,
  /**
   * Bare repo path for Agent Hub-hosted projects (`gitHost: 'agenthub'`).
   * When set, self-heal clones from this local path instead of GitHub —
   * the Hub repo is canonical and `repoUrl` is only the mirror target.
   */
  hostedBarePath?: string | null,
): Promise<string> {
  const { userToken, authArgs, tokenOwnerId } = await resolveProcessWorktreeAuth(githubRepo);

  // Self-heal: if the project has a `repoUrl` and the cwd is missing or
  // not a git repo, auto-clone before falling through to the legacy
  // existsSync fallback. Public-repo / no-token cases are tolerated.
  if (hostedBarePath || repoUrl) {
    try {
      if (hostedBarePath) {
        await ensureProjectCwdFromHostedRepo(projectCwd, hostedBarePath, { projectId });
        // Heal a pre-hosting cwd whose origin still points at GitHub —
        // process worktrees inherit this remote when cloned.
        await ensureOriginPointsAtHostedRepo(projectCwd, hostedBarePath);
      } else {
        await ensureProjectRepoCloned(projectCwd, repoUrl, {
          projectId,
          requestingUserId: tokenOwnerId,
        });
      }
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : String(err);
      const message = redactGitSecrets(redactToken(raw, userToken));
      throwIfHostExhausted(message);
      if (!userToken && isGitAuthCloneFailure(message)) {
        console.info(
          `[Workspace] Skipping project auto-clone for ${projectId ?? '<unknown>'}: no GitHub credential (connect Settings → Account → Connections or set GH_TOKEN)`,
        );
      } else {
        console.error(`[Workspace] ${message}`);
      }
      // Fall through — the existing isGitRepo check below will return
      // projectCwd as-is (legacy non-git fallback) so the session can
      // still spawn against an empty workspace if that's all we have.
    }

    // Refresh-on-use: force the project clone current with its remote before a
    // heartbeat / cron / finalize process-worktree branches off it, so these
    // background readers never see a stale checkout (the gap that left the
    // project clone pinned while the server moved on). Reuses the owner creds
    // resolved above; best-effort — never blocks the process worktree.
    const refreshed = await updateProjectCloneToOrigin(projectCwd, authArgs, { projectId });
    if (refreshed.status === 'updated') {
      console.log(
        `[Workspace] Process-worktree refresh: ${projectId ?? projectCwd} ${refreshed.branch} ` +
          `${refreshed.beforeSha?.slice(0, 8)} → ${refreshed.afterSha?.slice(0, 8)}`,
      );
    } else if (refreshed.status === 'error') {
      console.warn(
        `[Workspace] Process-worktree refresh failed for ${projectId ?? projectCwd}: ${refreshed.reason}`,
      );
    }
  }

  if (!existsSync(projectCwd)) {
    const fallback = config.defaultCwd || homedir();
    console.warn(
      `[Workspace] cwd does not exist: "${projectCwd}" — falling back to "${fallback}" for ${processKey}`,
    );
    projectCwd = fallback;
  }

  if (!(await isGitRepo(projectCwd))) {
    return projectCwd;
  }

  ensureWorkspaceDir(projectCwd);
  const safeName = processKey.replace(/[^a-zA-Z0-9_-]/g, '-');
  const cloneDir = claimProcessClone(projectCwd, safeName);

  if (cloneLooksComplete(cloneDir)) {
    if (hostedBarePath) {
      // Process worktrees created before hosting was enabled still point
      // at GitHub — repoint so heartbeat/cron pushes land on the Hub.
      await ensureOriginPointsAtHostedRepo(cloneDir, hostedBarePath);
    }
    try {
      await fetchWithRetry([...authArgs, 'fetch', 'origin', '--quiet'], {
        cwd: cloneDir,
        timeoutMs: FETCH_TIMEOUT_MS,
      });
      const syncBranch = await resolveSyncBranch(projectCwd, syncBaseBranch);
      await fetchWithRetry(
        [
          ...authArgs,
          'fetch',
          'origin',
          `+${syncBranch}:refs/remotes/origin/${syncBranch}`,
          '--depth',
          '1',
        ],
        {
          cwd: cloneDir,
          timeoutMs: FETCH_TIMEOUT_MS,
        },
      );
      await runGit(['reset', '--hard', `origin/${syncBranch}`], { cwd: cloneDir });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[Workspace] Sync failed for "${safeName}", reusing as-is:`, message);
    }
    await enableHuskyHooks(cloneDir);
    await ensureAgentHubGitExclude(cloneDir);
    await setupDependencies(projectCwd, cloneDir, installCommand ?? null, {
      awaitInstall: false,
      preferInstallAllScript: false,
    });
    return cloneDir;
  }

  // If a prior clone left a zombie directory (exists but no .git), remove it
  // before attempting to clone — otherwise `git clone` will fail with
  // "destination path already exists and is not an empty directory" forever.
  removeZombieCloneDir(cloneDir);

  let unfinishedClone = false;
  try {
    // The hosted repo itself, not what the project's checkout calls origin: in a
    // second Hub that can be the live Hub's.
    const remoteUrl = hostedBarePath || (await getRemoteUrl(projectCwd));
    if (remoteUrl) {
      let canonRemoteUrl = remoteUrl;
      try {
        const u = new URL(remoteUrl);
        if (u.password || (u.username && u.username !== 'git')) {
          u.username = '';
          u.password = '';
          canonRemoteUrl = u.toString();
        }
      } catch {
        /* SCP / non-hierarchical URLs — leave as-is */
      }
      const parsedRemote = classifyCloneUrl(canonRemoteUrl);
      const cloneSourceUrl =
        parsedRemote.kind === 'github-https' && parsedRemote.owner && parsedRemote.repo
          ? `https://github.com/${parsedRemote.owner}/${parsedRemote.repo}.git`
          : canonRemoteUrl;
      const cloneAuthArgs = parsedRemote.kind === 'github-https' ? authArgs : [];

      await cloneWithRetry(
        [...cloneAuthArgs, 'clone', '--depth', '1', '--quiet', cloneSourceUrl, cloneDir],
        { cwd: projectCwd, timeoutMs: CLONE_TIMEOUT_MS },
        cloneDir,
      );
    } else {
      await cloneWithRetry(
        ['clone', '--depth', '1', '--quiet', projectCwd, cloneDir],
        { timeoutMs: CLONE_TIMEOUT_MS },
        cloneDir,
      );
    }
    unfinishedClone = true;
    await copyGitUserConfig(projectCwd, cloneDir);
    const syncBranch = await resolveSyncBranch(projectCwd, syncBaseBranch);
    try {
      await fetchWithRetry(
        [
          ...authArgs,
          'fetch',
          'origin',
          `+${syncBranch}:refs/remotes/origin/${syncBranch}`,
          '--depth',
          '1',
        ],
        {
          cwd: cloneDir,
          timeoutMs: FETCH_TIMEOUT_MS,
        },
      );
      await runGit(['reset', '--hard', `origin/${syncBranch}`], { cwd: cloneDir });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Workspace] Could not sync new process clone to origin/${syncBranch}, using clone default:`,
        message,
      );
    }
    await enableHuskyHooks(cloneDir);
    await ensureAgentHubGitExclude(cloneDir);
    // Git-level provisioning is done: cloned, user config copied, synced to the
    // base tip, hooks wired. Dependency install is deliberately outside the
    // marker — it is idempotent and re-run on every reuse, so a failure there
    // must not condemn the workspace.
    throwIfHostExhausted(`setup of ${cloneDir} was interrupted`);
    markCloneComplete(cloneDir);
    unfinishedClone = false;
    await setupDependencies(projectCwd, cloneDir, installCommand ?? null, {
      awaitInstall: false,
      preferInstallAllScript: false,
    });
    console.log(`[Workspace] Created clone: ${cloneDir}${userToken ? ' (user token)' : ''}`);
    return cloneDir;
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const normalized = normalizeGitCloneAuthError(raw, authArgs.length > 0);
    const message = redactGitSecrets(redactToken(normalized, userToken));
    if (!userToken && isGitAuthCloneFailure(message)) {
      console.info(
        `[Workspace] Skipping process clone "${safeName}": no GitHub credential (${message.split('\n')[0]})`,
      );
    } else {
      console.error(`[Workspace] Failed to create clone "${safeName}":`, message);
    }
    if (hostExhausted()) {
      if (unfinishedClone) cleanupPartialClone(cloneDir);
      throw err instanceof HostExhaustedError ? err : new HostExhaustedError(message);
    }
    return await copyFallback(projectCwd, cloneDir);
  }
}

type PersistFn = (workspacePath: string, branchName: string, sessionId: string) => void;
type OnFailureFn = (
  sessionId: string,
  errorMessage: string,
  /** Set when the session goes on in this existing worktree instead of the shared checkout. */
  keptWorktree?: string,
) => void;

/**
 * Structured info reported when a reused session worktree's `pr_base_branch`
 * has advanced on origin since the worktree was first positioned. Emitted via
 * the optional `onBaseBranchAdvanced` callback to `ensureSessionWorkspace` so
 * callers can post a card comment and inject a "rebase first" notice into the
 * agent's next-turn system prompt.
 *
 * `rebased: true` means we auto-rebased a clean working tree on top of the
 * new origin tip and the agent can continue against the up-to-date base.
 * `rebased: false` means the working tree was either dirty (uncommitted
 * changes — we did not touch it) or the rebase produced conflicts and was
 * aborted; in both cases the agent must rebase manually before continuing.
 */
export interface BaseBranchAdvancedInfo {
  /** Session whose worktree drifted. */
  sessionId: string;
  /** Branch name (the `pr_base_branch` we were tracking). */
  baseBranch: string;
  /** Merge-base of session HEAD with origin/<baseBranch> before any action. */
  mergeBaseSha: string;
  /** Tip of origin/<baseBranch> at detection time. */
  newTipSha: string;
  /** Number of commits the base advanced (output of `git rev-list --count`). */
  commitsAdvanced: number;
  /** Was the working tree clean when drift was detected? */
  cleanWorkingTree: boolean;
  /** Did we successfully auto-rebase onto the new tip? */
  rebased: boolean;
  /** Did an auto-rebase attempt fail with conflicts (and was aborted)? */
  conflict: boolean;
}

export type OnBaseBranchAdvancedFn = (info: BaseBranchAdvancedInfo) => void;

/** Git runner for the shared rebase code, so its failures are recorded here too. */
const runReplayGit: NonNullable<RebaseOntoBaseOptions['runGit']> = async (
  args,
  { cwd, env, timeoutMs },
) => {
  try {
    return await execGit(args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err: unknown) {
    noteHostExhaustion(err);
    throw err;
  }
};

/**
 * Detect whether the session's `pr_base_branch` on origin has advanced past
 * the worktree's current merge-base. When it has, attempt a two-tier auto-fix:
 *
 *   1. Clean working tree → run `git rebase origin/<base>` auto-pilot. If it
 *      succeeds the agent continues silently on the new tip. If it conflicts,
 *      `git rebase --abort` restores the prior tree and the caller is told to
 *      surface the conflict (card comment + system-prompt note).
 *   2. Dirty working tree (uncommitted changes) → do NOT rebase. We have no
 *      safe way to stash agent-in-progress edits. Caller is told to surface
 *      the drift so the agent can decide.
 *
 * Returns `null` when there's no drift (the common case) so the hot reuse
 * path stays cheap. Returns a populated {@link BaseBranchAdvancedInfo} when
 * either branch of the two-tier response above fires.
 *
 * All git invocations route through `runGit` so they share the fail-fast env
 * (`GIT_TERMINAL_PROMPT=0`) and short timeout — a wedged remote will not
 * stall the reuse path.
 */
async function detectAndHandleBaseBranchDrift(
  cloneDir: string,
  sessionId: string,
  baseBranch: string,
): Promise<BaseBranchAdvancedInfo | null> {
  let mergeBaseSha: string;
  let newTipSha: string;
  try {
    [mergeBaseSha, newTipSha] = await Promise.all([
      runGit(['merge-base', 'HEAD', `origin/${baseBranch}`], { cwd: cloneDir }),
      runGit(['rev-parse', `origin/${baseBranch}`], { cwd: cloneDir }),
    ]);
  } catch (err: unknown) {
    // origin/<base> may not exist (deleted, renamed, never fetched). Bail
    // quietly — the reuse path tolerated this before drift detection, and we
    // shouldn't make a missing ref harder than it already is.
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[Workspace] Drift check skipped for session ${sessionId.slice(0, 8)} (origin/${baseBranch}): ${message}`,
    );
    return null;
  }

  if (mergeBaseSha === newTipSha) {
    return null; // no drift — the common case
  }

  let commitsAdvanced = 0;
  try {
    const count = await runGit(['rev-list', '--count', `${mergeBaseSha}..${newTipSha}`], {
      cwd: cloneDir,
    });
    commitsAdvanced = Number.parseInt(count, 10) || 0;
  } catch {
    /* best-effort — count is informational only */
  }

  // Cleanliness check — `git status --porcelain` prints one line per modified
  // / staged / untracked entry. Empty stdout means a clean tree (including
  // no untracked files, which we treat as dirty too because a rebase that
  // would touch them is dangerous).
  let cleanWorkingTree = false;
  try {
    const porcelain = await runGit(['status', '--porcelain'], { cwd: cloneDir });
    cleanWorkingTree = porcelain.length === 0;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[Workspace] git status failed for session ${sessionId.slice(0, 8)}, assuming dirty: ${message}`,
    );
    cleanWorkingTree = false;
  }

  if (!cleanWorkingTree) {
    console.log(
      `[Workspace] Base branch advanced for session ${sessionId.slice(0, 8)} (origin/${baseBranch} ${commitsAdvanced} ahead) — working tree dirty, skipping auto-rebase`,
    );
    return {
      sessionId,
      baseBranch,
      mergeBaseSha,
      newTipSha,
      commitsAdvanced,
      cleanWorkingTree: false,
      rebased: false,
      conflict: false,
    };
  }

  // Clean tree → try auto-rebase. Route through the SHARED `rebaseOntoBase`
  // helper (the same one the pre-push Finalize path uses) rather than a
  // hand-rolled `git rebase origin/<base>`. This is critical for
  // **targeted feature branches** (cards whose `pr_base_branch` is a
  // feature/umbrella branch rather than the repo default): when the session
  // HEAD carries commits that live on `origin/<default>` but NOT on the
  // feature base, a naive `git rebase origin/<featureBase>` replays those
  // default-branch commits onto the feature base — dragging unrelated work
  // into the diff and, when they touch the same files the feature base
  // changed, producing spurious conflicts that abort the rebase and force
  // the agent to "resolve conflicts" every single turn. `rebaseOntoBase`
  // detects that shape and *transplants* only the true session commits onto
  // `origin/<base>` (see `maybeTransplantDefaultBasedBranch`), so the two
  // rebase code paths can never disagree on the exact git semantics.
  //
  // On conflict `rebaseOntoBase` checks the original branch out again before
  // returning.
  const outcome = await rebaseOntoBase({
    cwd: cloneDir,
    baseBranch,
    env: gitEnv(),
    runGit: runReplayGit,
  });
  // The helper reads a rebase that could not run as a conflict.
  if (hostExhausted()) {
    throw new HostExhaustedError(`rebase of ${cloneDir} was interrupted`);
  }

  if (outcome.kind === 'rebased' || outcome.kind === 'noop') {
    console.log(
      `[Workspace] Auto-rebased session ${sessionId.slice(0, 8)} onto origin/${baseBranch} (${commitsAdvanced} commits, outcome=${outcome.kind})`,
    );
    return {
      sessionId,
      baseBranch,
      mergeBaseSha,
      newTipSha,
      commitsAdvanced,
      cleanWorkingTree: true,
      rebased: true,
      conflict: false,
    };
  }

  // `conflict` — the helper already aborted the rebase; surface so the caller
  // can post a "rebase first" notice. `skipped` (transient fetch/drift-check
  // failure or an unsafe base ref) is NOT a conflict: leave the tree as-is and
  // let the agent decide, exactly as a manual rebase would.
  const isConflict = outcome.kind === 'conflict';
  console.warn(
    `[Workspace] Auto-rebase for session ${sessionId.slice(0, 8)} on origin/${baseBranch} did not complete (outcome=${outcome.kind}${
      isConflict ? '' : `: ${outcome.reason}`
    })`,
  );
  return {
    sessionId,
    baseBranch,
    mergeBaseSha,
    newTipSha,
    commitsAdvanced,
    cleanWorkingTree: true,
    rebased: false,
    conflict: isConflict,
  };
}

interface RefreshSessionCloneRemotesOpts {
  cloneDir: string;
  projectCwd: string;
  sessionId: string;
  safeName: string;
  authArgs: string[];
  userToken: string | null;
  prBaseBranch?: string | null;
  onBaseBranchAdvanced?: OnBaseBranchAdvancedFn;
}

/**
 * Refresh remote-tracking refs for an existing session clone. Updates
 * `origin/<default>` and, when configured, `origin/<pr_base_branch>` without
 * resetting the checked-out feature branch (in-progress work must survive).
 * Logs when the sync branch tip moves so operators can audit freshness.
 *
 * The clone stays usable when this fails, so it returns the first error
 * (redacted, null when all went well) for the caller to report.
 */
async function refreshSessionCloneRemotes(
  opts: RefreshSessionCloneRemotesOpts,
): Promise<string | null> {
  const {
    cloneDir,
    projectCwd,
    sessionId,
    safeName,
    authArgs,
    userToken,
    prBaseBranch,
    onBaseBranchAdvanced,
  } = opts;

  await restoreInterruptedReplay(cloneDir, { env: gitEnv(), runGit: runReplayGit });

  const syncBranch = await resolveSyncBranch(projectCwd, prBaseBranch);
  let priorTip: string | null = null;
  try {
    priorTip = await runGit(['rev-parse', `origin/${syncBranch}`], { cwd: cloneDir });
  } catch {
    /* first fetch — no remote-tracking ref yet */
  }

  let failure: string | null = null;
  const noteFailure = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err);
    const message = redactGitSecrets(redactToken(raw, userToken));
    failure ??= message;
    return message;
  };

  let fetchSucceeded = false;
  try {
    await fetchWithRetry([...authArgs, 'fetch', 'origin', '--quiet'], {
      cwd: cloneDir,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    fetchSucceeded = true;
  } catch (err: unknown) {
    const message = noteFailure(err);
    console.warn(`[Workspace] Fetch failed for session "${safeName}", reusing as-is:`, message);
  }

  let baseRefRefreshed = false;
  try {
    await fetchWithRetry(
      [...authArgs, 'fetch', 'origin', `+${syncBranch}:refs/remotes/origin/${syncBranch}`],
      { cwd: cloneDir, timeoutMs: FETCH_TIMEOUT_MS },
    );
    baseRefRefreshed = true;
    const newTip = await runGit(['rev-parse', `origin/${syncBranch}`], { cwd: cloneDir });
    if (priorTip && priorTip !== newTip) {
      console.log(
        `[Workspace] Refreshed origin/${syncBranch} for session ${safeName}: ${priorTip.slice(0, 7)} → ${newTip.slice(0, 7)}`,
      );
    } else if (!priorTip) {
      console.log(
        `[Workspace] Fetched origin/${syncBranch} for session ${safeName} at ${newTip.slice(0, 7)}`,
      );
    }
  } catch (err: unknown) {
    const message = noteFailure(err);
    console.warn(
      `[Workspace] Could not refresh origin/${syncBranch} for session "${safeName}":`,
      message,
    );
  }

  // From here on the session's branch may be rebased.
  throwIfHostExhausted(`refresh of ${cloneDir} was interrupted`);

  const trimmedBase = prBaseBranch?.trim();
  if (fetchSucceeded && baseRefRefreshed && trimmedBase) {
    // Ensure the reused (possibly shallow, network-cloned) worktree can still
    // compute `merge-base(origin/<base>, origin/<default>)` before the drift
    // auto-rebase runs — otherwise the feature-branch rebase math is garbage.
    // Cheap no-op once the clone is deep or when base === default.
    try {
      const defaultBranch = await getDefaultBranch(projectCwd);
      await deepenBaseForMergeBase(cloneDir, authArgs, trimmedBase, defaultBranch);
    } catch (err: unknown) {
      const message = noteFailure(err);
      console.warn(
        `[Workspace] deepen-on-reuse for origin/${trimmedBase} (session "${safeName}") failed:`,
        message,
      );
    }
  }

  if (fetchSucceeded && baseRefRefreshed && trimmedBase && onBaseBranchAdvanced) {
    try {
      const drift = await detectAndHandleBaseBranchDrift(cloneDir, sessionId, trimmedBase);
      if (drift && !hostExhausted()) {
        try {
          onBaseBranchAdvanced(drift);
        } catch (cbErr: unknown) {
          const message = cbErr instanceof Error ? cbErr.message : String(cbErr);
          console.warn(
            `[Workspace] onBaseBranchAdvanced callback threw for session "${safeName}":`,
            message,
          );
        }
      }
    } catch (err: unknown) {
      const message = noteFailure(err);
      console.warn(
        `[Workspace] Drift detection failed for session "${safeName}", continuing:`,
        message,
      );
    }
  }
  throwIfHostExhausted(`refresh of ${cloneDir} was interrupted`);
  return failure;
}

/** Outcome of {@link positionCloneOnExistingBranch}. */
type PositionCloneResult =
  | { kind: 'positioned'; tip: string }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

/**
 * Probe origin for `<branch>` and, when the ref is present, fetch it and check
 * the fresh clone out onto it (`checkout -B <branch> origin/<branch>`). Shared
 * by the resolve-PR path and the user Branch-picker path in
 * {@link ensureSessionWorkspace}.
 *
 * Fetch depth is chosen so the positioned branch keeps a reachable merge-base
 * with its base branch — the Finalize / pre-push rebase depends on it:
 *   - **Full clone** (Agent Hub-hosted / local origin, `--depth` ignored): fetch
 *     at FULL depth. A `--depth 1` fetch here would RE-SHALLOW an otherwise
 *     complete repo at the head ref, so `merge-base(head, base)` vanishes and
 *     the Finalize rebase aborts (`rebase_aborted`) — the resolve-PR bug this
 *     guards against.
 *   - **Shallow clone** (GitHub origin, `git clone --depth 1`): fetch the tip
 *     shallowly (fast), then deepen head+default via {@link deepenBaseForMergeBase}
 *     until their merge-base is reachable. `defaultBranch` must be supplied for
 *     this to run; without it the shallow tip is left as-is.
 *
 * Returns a discriminated result instead of throwing so callers can apply their
 * own missing-ref policy: a resolve-PR session falls back to a fresh session
 * branch when the head ref is gone (fork PR / deleted branch), whereas a
 * user-chosen branch treats a missing ref as an error (never silently open a
 * new branch / duplicate PR). Any git output in `error` is redacted.
 */
async function positionCloneOnExistingBranch(opts: {
  cloneDir: string;
  branch: string;
  authArgs: string[];
  userToken: string | null | undefined;
  /**
   * Repo default branch. On a shallow clone the positioned branch is deepened
   * against it so `merge-base(branch, default)` resolves for the Finalize
   * rebase. Omit only when the caller cannot cheaply resolve it — the shallow
   * tip is then left un-deepened (pre-fix behavior).
   */
  defaultBranch?: string | null;
}): Promise<PositionCloneResult> {
  const { cloneDir, branch, authArgs, userToken, defaultBranch } = opts;
  let headRefExists: boolean;
  try {
    const refs = await runGit([...authArgs, 'ls-remote', '--heads', 'origin', branch], {
      cwd: cloneDir,
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    headRefExists = lsRemoteHasExactHead(refs, branch);
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const normalized = normalizeGitCloneAuthError(raw, authArgs.length > 0);
    return { kind: 'error', message: redactGitSecrets(redactToken(normalized, userToken)) };
  }
  if (!headRefExists) return { kind: 'missing' };
  try {
    // Only shallow-fetch when the repo is already shallow. On a full clone a
    // `--depth 1` fetch would graft the head at depth 1 and strand it with no
    // shared history against the base branch.
    const shallow = await isShallowClone(cloneDir);
    const refspec = `+${branch}:refs/remotes/origin/${branch}`;
    await fetchWithRetry(
      shallow
        ? [...authArgs, 'fetch', 'origin', refspec, '--depth', '1']
        : [...authArgs, 'fetch', 'origin', refspec],
      { cwd: cloneDir, timeoutMs: FETCH_TIMEOUT_MS },
    );
    await runGit(['checkout', '-B', branch, `origin/${branch}`], { cwd: cloneDir });
    // Restore just enough history that the positioned branch shares a merge-base
    // with the default branch, so the Finalize rebase onto the base succeeds.
    // No-op on full clones (already resolved) or when branch === default.
    if (shallow && defaultBranch) {
      await deepenBaseForMergeBase(cloneDir, authArgs, branch, defaultBranch);
    }
    const tip = await runGit(['rev-parse', `origin/${branch}`], { cwd: cloneDir });
    return { kind: 'positioned', tip };
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const normalized = normalizeGitCloneAuthError(raw, authArgs.length > 0);
    return { kind: 'error', message: redactGitSecrets(redactToken(normalized, userToken)) };
  }
}

export type SessionWorkspaceBranchSwitchResult =
  | { kind: 'switched'; worktreePath: string; branch: string }
  | { kind: 'default'; message: string }
  | { kind: 'missing'; message: string }
  | { kind: 'error'; message: string };

/**
 * Move a session worktree with no uncommitted changes onto an existing local
 * branch, or an existing remote branch (fetched and tracked). Callers must guard against active turns and dirty worktrees before
 * invoking this helper; the Git operation itself remains centralized here so
 * hosted-repo remotes and per-user credentials follow the normal workspace
 * path.
 */
export async function switchSessionWorkspaceBranch(
  ...args: Parameters<typeof switchSessionWorkspaceBranchUnchecked>
): Promise<SessionWorkspaceBranchSwitchResult> {
  try {
    return await hostExhaustionScope.run({ exhausted: false }, () =>
      switchSessionWorkspaceBranchUnchecked(...args),
    );
  } catch (err: unknown) {
    return {
      kind: 'error',
      message: redactGitSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

async function switchSessionWorkspaceBranchUnchecked(
  session: SessionRow,
  branch: string,
  githubRepo?: string | null,
  hostedBarePath?: string | null,
): Promise<SessionWorkspaceBranchSwitchResult> {
  const worktreePath = session.worktree_path;
  if (!worktreePath) {
    return { kind: 'error', message: 'Session worktree is not provisioned' };
  }

  if (hostedBarePath) {
    await ensureOriginPointsAtHostedRepo(worktreePath, hostedBarePath);
  }

  const defaultBranch = await getDefaultBranch(worktreePath);
  if (branch === defaultBranch) {
    return {
      kind: 'default',
      message: `Cannot switch a session worktree onto the repository default branch '${defaultBranch}'`,
    };
  }

  // A local branch (the session's own earlier branch, or one the agent made)
  // is checked out as it is: resetting it to origin would drop its unpushed
  // commits, and it may not exist on origin at all.
  const hasLocal = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: worktreePath,
  }).then(
    () => true,
    (err: unknown) => {
      // Exit 1 is git's "no such ref". Reading any other failure that way
      // would reset the local branch to origin.
      if ((err as { code?: unknown }).code === 1) return false;
      throw err;
    },
  );
  throwIfHostExhausted(`could not inspect ${worktreePath}`);
  if (hasLocal) {
    try {
      await runGit(['checkout', branch], { cwd: worktreePath });
      return { kind: 'switched', worktreePath, branch };
    } catch (err: unknown) {
      return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
    }
  }

  const tokenOwnerId = await resolveWorktreeTokenOwnerId(
    session.owner_user_id ?? null,
    githubRepo ?? null,
  );
  const userToken = await resolveUserGithubToken(tokenOwnerId, {
    oauthCredentials: resolveOAuthAppCredentials(config),
  });
  const authArgs = userToken ? gitAuthArgsForGithubPat(userToken) : [];
  const positioned = await positionCloneOnExistingBranch({
    cloneDir: worktreePath,
    branch,
    authArgs,
    userToken,
    defaultBranch,
  });

  if (positioned.kind === 'positioned') {
    return { kind: 'switched', worktreePath, branch };
  }
  if (positioned.kind === 'missing') {
    return { kind: 'missing', message: `Branch '${branch}' no longer exists on origin` };
  }
  return positioned;
}

/**
 * Get (or create) the dedicated worktree clone for a chat session.
 *
 * Serialised per session id — see {@link withKeyedLock}. Every spawn path
 * (chat, autonomous, reviewer, webhook, resume) funnels through here, and more
 * than one of them can fire for a single session at once; without the lock the
 * second call would fetch into the clone the first is still creating.
 *
 * Also the one place that ends a failed call. The body throws, or records a
 * problem it can work around, and this redacts, reports and picks the outcome:
 *  - the session has a usable worktree: keep it, whatever went wrong;
 *  - the host was exhausted: only this call fails;
 *  - otherwise the session moves to the shared checkout, for good.
 */
export function ensureSessionWorkspace(
  ...args: Parameters<typeof ensureSessionWorkspaceUnlocked>
): Promise<string> {
  const [session, projectCwd, agentId, persistFn] = args;
  const report = (message: string, keptWorktree?: string): void => {
    const safe = redactGitSecrets(message);
    if (keptWorktree) args[5]?.(session.id, safe, keptWorktree);
    else args[5]?.(session.id, safe);
  };
  return withKeyedLock(`session:${session.id}`, async () => {
    // Looked up before provisioning: a clone this call makes is not yet the session's.
    const ownDir = sessionWorkspaceDir(projectCwd, session.id);
    const discovered =
      cloneLooksComplete(ownDir) && workspaceOwner(ownDir) === 'own' ? ownDir : null;
    const problems: string[] = [];
    const inner = [...args] as typeof args;
    inner[5] = (_id, message) => {
      problems.push(message);
    };
    try {
      const dir = await runProvisioning(() => ensureSessionWorkspaceUnlocked(...inner));
      for (const problem of problems) report(problem, dir);
      return dir;
    } catch (err: unknown) {
      const message = redactGitSecrets(err instanceof Error ? err.message : String(err));
      const recorded = recordedClonePath(session);
      const existing = recorded && cloneLooksComplete(recorded) ? recorded : discovered;
      if (existing) {
        // Only a named setup failure leaves the worktree fit to work in.
        if (err instanceof WorkspaceSetupError) {
          if (existing !== recorded) {
            persistFn(existing, sessionBranchName(session, agentId), session.id);
          }
          for (const problem of [...problems, message]) report(problem, existing);
          return existing;
        }
        report(message, existing);
        throw redactedError(err, message);
      }
      report(message);
      if (classifyWorktreeFailure(message).transient) throw redactedError(err, message);
      return projectCwd;
    }
  });
}

/** Provisioning stopped for a stated reason. {@link ensureSessionWorkspace} picks the fallback. */
class WorkspaceSetupError extends Error {
  override readonly name = 'WorkspaceSetupError';
}

function redactedError(err: unknown, message: string): unknown {
  return err instanceof Error && err.message === message ? err : new Error(message);
}

/** A second Hub's copied database records the live Hub's clones; it makes its own. */
function recordedClonePath(session: SessionRow): string | null {
  const recorded = session.worktree_path;
  if (!recorded) return null;
  return !secondaryHubReason() || isPathInside(recorded, WORKSPACES_ROOT) ? recorded : null;
}

function sessionWorkspaceDir(projectCwd: string, sessionId: string): string {
  return cloneDirFor(projectCwd, `session-${sessionId.slice(0, 8)}`);
}

function sessionBranchName(session: SessionRow, agentId: string): string {
  return (
    session.worktree_branch?.trim() || `agent-hub/${agentId}/session-${session.id.slice(0, 8)}`
  );
}

/**
 * Provision or reuse the per-session git clone under `~/.agent-hub/workspaces/`.
 *
 * All chat/autonomous/reviewer/webhook spawn paths converge on `ensureWorktree`
 * in `index.ts`, which calls this function. Remote refs are refreshed on every
 * call when the clone already exists (persisted `worktree_path`, on-disk reuse,
 * or resume). Fresh clones sync to `origin/<default>` or `origin/<pr_base_branch>`
 * before cutting `agent-hub/<agentId>/session-<id>`.
 *
 * Callers must go through {@link ensureSessionWorkspace} so the per-session
 * lock is held — this body is not safe to run concurrently against itself.
 */
async function ensureSessionWorkspaceUnlocked(
  session: SessionRow,
  projectCwd: string,
  agentId: string,
  persistFn: PersistFn,
  installCommand?: string | null,
  reportFailure?: OnFailureFn,
  /** When set (e.g. kanban `pr_base_branch`), the session branch is created from `origin/<branch>` instead of the repo default after shallow clone. */
  prBaseBranch?: string | null,
  /** Optional auto-clone source for self-healing project workspaces (Project.repoUrl). */
  repoUrl?: string | null,
  /** Project id for error attribution; opaque to the worktree code. */
  projectId?: string,
  /**
   * Fires on the **reuse** path when origin/<prBaseBranch> has advanced past
   * the session worktree's merge-base. Either a clean auto-rebase happened
   * (`rebased: true`) or the caller is responsible for surfacing the drift
   * (card comment + system-prompt note). Never fires for fresh-clone or
   * no-drift cases. See {@link BaseBranchAdvancedInfo}.
   */
  onBaseBranchAdvanced?: OnBaseBranchAdvancedFn,
  /**
   * `Project.githubRepo` (e.g. `Speakman-ai/agent-hub`). When set, drives
   * the repo-aware Owner-token resolution used for system-spawned
   * sessions (reviewer, autonomous probes) whose `owner_user_id` is NULL
   * — so we pick an Owner whose stored OAuth/PAT actually has access to
   * the repo, not just "the user with the earliest `created_at`". See
   * `resolveOwnerWithRepoAccess` in `repo-aware-token.ts`.
   */
  githubRepo?: string | null,
  /**
   * Bare repo path for Agent Hub-hosted projects (`gitHost: 'agenthub'`).
   * When set, self-heal clones from this local path instead of GitHub —
   * the Hub repo is canonical and `repoUrl` is only the mirror target.
   */
  hostedBarePath?: string | null,
): Promise<string> {
  if (Number(session.use_worktree) !== 1) {
    return projectCwd;
  }

  const fail = (message: string): never => {
    throwIfHostExhausted(message);
    throw new WorkspaceSetupError(message);
  };

  // Per-session GitHub token resolution. Pulled once at the top (before
  // any branch) so every git network call below — the reuse-path fetches
  // (origin/--quiet, origin/<base>), the auto-clone of the project, and
  // the fresh shallow clone of the session worktree — all use the same
  // credential. Deferring to after remote classification is not possible
  // because the reuse-path fetches run before we ever read the remote URL.
  //
  // Resolution order (see `resolveUserGithubToken`):
  //   1. OAuth user-to-server token (canonical, refreshable)
  //   2. Skill-credentials PAT (override / fallback)
  //   3. null — session owner missing or unauthenticated owner; downstream
  //      git calls fall back to unauthenticated access (public repos only)
  const sessionOwnerId = session.owner_user_id ?? null;
  const tokenOwnerId = await resolveWorktreeTokenOwnerId(sessionOwnerId, githubRepo ?? null);
  const userToken: string | null = await resolveUserGithubToken(tokenOwnerId, {
    oauthCredentials: resolveOAuthAppCredentials(config),
  });
  const authArgs: string[] = userToken ? gitAuthArgsForGithubPat(userToken) : [];

  // Self-heal: when a `repoUrl` is set and `projectCwd` is missing or not a
  // git repo, auto-clone the project before continuing. Errors here are
  // surfaced via `fail` (the same channel used by other worktree
  // failures), so a session that already has its worktree keeps it and any
  // other falls back to the project cwd. The session owner's PAT is
  // threaded through as a fallback so private-repo first-time clones
  // succeed for self-hosters without the GitHub App installed.
  if (hostedBarePath || repoUrl) {
    try {
      if (hostedBarePath) {
        await ensureProjectCwdFromHostedRepo(projectCwd, hostedBarePath, { projectId });
        // The cwd may predate hosting enablement (origin still GitHub) —
        // fresh session clones inherit this remote, so heal it first.
        await ensureOriginPointsAtHostedRepo(projectCwd, hostedBarePath);
      } else {
        await ensureProjectRepoCloned(projectCwd, repoUrl, {
          projectId,
          requestingUserId: sessionOwnerId,
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[Workspace] ${message}`);
      return fail(message);
    }

    // Session-start refresh: force the project clone current with its remote
    // before we branch this session's worktree off it, so a new session always
    // starts on the latest `main` instead of whatever the long-lived checkout
    // was last left at. Reuses `authArgs` resolved above (the repo-access owner
    // for system-spawned sessions). Best-effort — a fetch/reset failure must
    // not block the session, so we log and continue on the existing checkout.
    const refreshed = await updateProjectCloneToOrigin(projectCwd, authArgs, { projectId });
    if (refreshed.status === 'updated') {
      console.log(
        `[Workspace] Session-start refresh: project ${projectId ?? projectCwd} ${refreshed.branch} ` +
          `${refreshed.beforeSha?.slice(0, 8)} → ${refreshed.afterSha?.slice(0, 8)}`,
      );
    } else if (refreshed.status === 'error') {
      console.warn(
        `[Workspace] Session-start refresh failed for ${projectId ?? projectCwd}: ${refreshed.reason}`,
      );
    }
  }

  if (!(await isGitRepo(projectCwd))) {
    const message = `${projectCwd} is not a git repo`;
    console.warn(`[Workspace] Workspace requested but ${message} — falling back`);
    return fail(message);
  }

  const shortId = session.id.slice(0, 8);
  const safeName = `session-${shortId}`;
  // Resolve-PR sessions are pinned to the PR's head branch — provision the
  // worktree directly on it (see {@link SessionRow.resolve_pr_head_branch}) so
  // commits append to the existing PR and the session-end push updates it
  // instead of opening a new one. NULL for every other session.
  const resolvePrHeadBranch = session.resolve_pr_head_branch?.trim() || null;
  // General "work on an existing branch" choice from the session Branch picker.
  // Positions the worktree directly on the chosen branch (like resolve-PR) so
  // commits land there and Finalize pushes/updates its PR. NULL for the default
  // fresh-branch behavior. Ignored when resolve_pr_head_branch is set.
  const worktreeCheckoutBranch = session.worktree_checkout_branch?.trim() || null;

  // Persisted worktree_path (resume, kanban dispatch, webhook autofix, etc.).
  // Must refresh remotes on every ensure — previously this path returned early
  // without fetching, so origin/main stayed stale after merges landed.
  const recorded = recordedClonePath(session);
  const recordedClone = recorded && existsSync(recorded) ? recorded : null;
  if (recordedClone) {
    if (hostedBarePath) {
      // Worktrees created before the project enabled Agent Hub hosting
      // still push to GitHub — repoint them at the hosted bare repo.
      const originError = await ensureOriginPointsAtHostedRepo(recordedClone, hostedBarePath);
      if (originError) reportFailure?.(session.id, originError, recordedClone);
    }
    const refreshError = await refreshSessionCloneRemotes({
      cloneDir: recordedClone,
      projectCwd,
      sessionId: session.id,
      safeName,
      authArgs,
      userToken,
      prBaseBranch,
      onBaseBranchAdvanced,
    });
    if (refreshError) reportFailure?.(session.id, refreshError, recordedClone);
    try {
      await setupDependencies(projectCwd, recordedClone, installCommand ?? null, {
        ...sessionWorkspaceDependencyInstallOpts(),
      });
    } catch (err: unknown) {
      if (!(err instanceof SessionDependencyInstallError)) throw err;
      return fail(err.message);
    }
    return recordedClone;
  }

  ensureWorkspaceDir(projectCwd);
  const cloneDir = cloneDirFor(projectCwd, safeName);
  if (!claimCloneDir(cloneDir)) {
    return fail(`${cloneDir} exists, and this Hub has no record of making it`);
  }
  const branchName = sessionBranchName(session, agentId);

  if (cloneLooksComplete(cloneDir)) {
    const refreshError = await refreshSessionCloneRemotes({
      cloneDir,
      projectCwd,
      sessionId: session.id,
      safeName,
      authArgs,
      userToken,
      prBaseBranch,
      onBaseBranchAdvanced,
    });

    await enableHuskyHooks(cloneDir);
    await ensureAgentHubGitExclude(cloneDir);
    try {
      await setupDependencies(projectCwd, cloneDir, installCommand ?? null, {
        ...sessionWorkspaceDependencyInstallOpts(),
      });
    } catch (err: unknown) {
      if (!(err instanceof SessionDependencyInstallError)) throw err;
      return fail(err.message);
    }
    throwIfHostExhausted(`setup of ${cloneDir} was interrupted`);
    persistFn(cloneDir, branchName, session.id);
    if (refreshError) reportFailure?.(session.id, refreshError, cloneDir);
    return cloneDir;
  }

  // If a prior clone attempt left a zombie directory (cloneDir exists but
  // without a .git), `git clone` will fail with "destination path already
  // exists and is not an empty directory". Remove it first so this session
  // isn't permanently trapped by a transient earlier failure.
  removeZombieCloneDir(cloneDir);

  // Track any token embedded in the project remote URL (e.g. a legacy
  // `x-access-token:…@github.com` install clone) for double-pass error
  // redaction in the catch below. Declared outside the try so the catch
  // can reference it even when the error fires before we reach the strip.
  let embeddedToken: string | null = null;
  let unfinishedClone = false;

  try {
    if (hostedBarePath) {
      // Agent Hub-hosted (forge) projects: clone from the LOCAL bare repo.
      // Local-path clones ignore `--depth` (git hardlinks the full object
      // store), so the worktree gets COMPLETE history — correct merge-base
      // math for feature/epic bases — AND shares objects with the bare repo
      // for ~zero marginal disk. That is the object-sharing we want for
      // locally-hosted origins, and it sidesteps the shallow-clone "unsafe
      // base branch" failure entirely. Non-hosted (GitHub-origin) projects
      // fall through to the remote-URL path below (shallow clone + deepen).
      await cloneWithRetry(
        ['clone', '--quiet', hostedBarePath, cloneDir],
        { cwd: projectCwd, timeoutMs: CLONE_TIMEOUT_MS },
        cloneDir,
      );
      await ensureOriginPointsAtHostedRepo(cloneDir, hostedBarePath);
    } else {
      const remoteUrl = await getRemoteUrl(projectCwd);
      if (remoteUrl) {
        // Strip any userinfo from the URL before calling `classifyCloneUrl`.
        // The `classifyCloneUrl` regex matches only the bare github.com host;
        // a URL of the form `https://x-access-token:<TOKEN>@github.com/…`
        // does NOT match and falls to `kind: 'other'`, which would pass the
        // token-bearing URL verbatim to `git clone` and persist it in the
        // session clone's `.git/config`. Stripping via `new URL()` is safe
        // for any valid HTTP(S) URL and is a no-op for the already-clean case.
        let canonRemoteUrl = remoteUrl;
        try {
          const u = new URL(remoteUrl);
          if (u.password) {
            embeddedToken = u.password;
            u.username = '';
            u.password = '';
            canonRemoteUrl = u.toString();
          } else if (u.username && u.username !== 'git') {
            // Rare: token encoded as username-only (no password segment).
            embeddedToken = u.username;
            u.username = '';
            canonRemoteUrl = u.toString();
          }
        } catch {
          // Not a valid hierarchical URL (e.g. `git@github.com:…` SCP form).
          // Leave canonRemoteUrl as-is; classifyCloneUrl handles SCP correctly.
        }
        // Canonicalize the source URL so a token previously embedded in the
        // project repo's `remote.origin.url` (legacy installs that cloned
        // with `https://x-access-token:…@github.com/…`) does NOT end up in
        // the session clone's `.git/config`. For github-https we rebuild
        // the clean `https://github.com/<owner>/<repo>.git` form and pair
        // it with `authArgs` (per-invocation header injection) so the
        // resulting clone has no token persisted anywhere on disk.
        const parsedRemote = classifyCloneUrl(canonRemoteUrl);
        const cloneSourceUrl =
          parsedRemote.kind === 'github-https' && parsedRemote.owner && parsedRemote.repo
            ? `https://github.com/${parsedRemote.owner}/${parsedRemote.repo}.git`
            : canonRemoteUrl;
        // Only forward auth args for github.com remotes — other hosts
        // (bitbucket, internal mirrors) should pass through unauthenticated.
        const cloneAuthArgs = parsedRemote.kind === 'github-https' ? authArgs : [];
        await cloneWithRetry(
          [...cloneAuthArgs, 'clone', '--depth', '1', '--quiet', cloneSourceUrl, cloneDir],
          { cwd: projectCwd, timeoutMs: CLONE_TIMEOUT_MS },
          cloneDir,
        );
      } else {
        await cloneWithRetry(
          ['clone', '--depth', '1', '--quiet', projectCwd, cloneDir],
          { timeoutMs: CLONE_TIMEOUT_MS },
          cloneDir,
        );
      }
    }
    unfinishedClone = true;
    // The branch the session worktree ends up on. A resolve-PR session or a
    // user-chosen `worktree_checkout_branch` positions the worktree directly on
    // that existing branch (see below); everything else cuts the default
    // `agent-hub/<agent>/session-<id>` branch off the base.
    let effectiveBranch = branchName;
    let positionedOnExistingBranch = false;

    // Resolve-PR pins to the PR's head branch; a general session may carry a
    // user-chosen branch from the Branch picker. Resolve takes precedence.
    // `requireExactBranch` selects the missing-ref policy: a missing resolve
    // head is the fork-PR / deleted-branch case that safely falls back to a
    // fresh session branch, whereas a user-chosen branch that has vanished is
    // an explicit error (never silently open a new branch / duplicate PR).
    const requestedExistingBranch = resolvePrHeadBranch ?? worktreeCheckoutBranch;
    const requireExactBranch = !resolvePrHeadBranch && !!worktreeCheckoutBranch;

    if (requestedExistingBranch) {
      // Never position onto the repo default branch — Finalize would then push
      // to it (e.g. main). Fall through to the fresh session branch instead.
      // This guard makes "push to main" impossible regardless of what branch
      // was stored. Positioning onto a non-default feature/integration branch
      // is allowed (that's the point).
      const repoDefaultBranch = await getDefaultBranch(projectCwd);
      if (requestedExistingBranch === repoDefaultBranch) {
        console.warn(
          `[Workspace] Requested branch '${requestedExistingBranch}' is the repo default branch; using fresh session branch ${branchName} (${cloneDir})`,
        );
      } else {
        // Position the worktree on the existing branch so commits land there and
        // `git push` updates its PR (push-and-create-pr.ts finds it via
        // `gh pr list --head`). CRITICAL: a probe/fetch/checkout *error* must NOT
        // silently fall back — that would strand commits on a fresh branch and
        // let finalize open a DUPLICATE PR. Only a genuinely *missing* ref may
        // fall back, and only for resolve-PR sessions.
        const positioned = await positionCloneOnExistingBranch({
          cloneDir,
          branch: requestedExistingBranch,
          authArgs,
          userToken,
          defaultBranch: repoDefaultBranch,
        });
        if (positioned.kind === 'positioned') {
          effectiveBranch = requestedExistingBranch;
          positionedOnExistingBranch = true;
          console.log(
            `[Workspace] Session positioned on existing branch origin/${requestedExistingBranch} at ${positioned.tip.slice(0, 7)} (${cloneDir})`,
          );
        } else if (positioned.kind === 'missing') {
          if (requireExactBranch) {
            const message = `Chosen branch '${requestedExistingBranch}' no longer exists on origin`;
            console.error(`[Workspace] ${message} (${cloneDir}); not falling back to a new branch`);
            return fail(message);
          }
          // Reachable origin without the ref: fork PR (head lives on the fork) or
          // a deleted head branch. Fall back to the default session branch; the
          // resolve prompt's `gh pr checkout` lands fork-PR commits on the PR.
          console.warn(
            `[Workspace] PR head branch '${requestedExistingBranch}' not found on origin (fork PR / deleted branch) for ${cloneDir}; falling back to ${branchName}`,
          );
        } else {
          // The ref exists but probe/fetch/checkout failed (transient/auth/
          // refspec). Infra error, NOT a fork/deleted fallback — surface it so
          // finalize never opens a duplicate PR off the default session branch.
          console.error(
            `[Workspace] Failed to position session on existing branch '${requestedExistingBranch}' (${cloneDir}); not falling back to a new branch:`,
            positioned.message,
          );
          return fail(positioned.message);
        }
      }
    }

    if (!positionedOnExistingBranch) {
      const defaultBranch = await getDefaultBranch(projectCwd);
      const syncBranch = await resolveSyncBranch(projectCwd, prBaseBranch);
      const baseIsFeatureBranch = !!syncBranch && syncBranch !== defaultBranch;
      try {
        // NOTE: we deliberately do NOT run a broad `git fetch origin` here.
        // On a network origin `git clone --depth 1` brought only the default
        // branch tip, so a broad fetch would download every remote branch's
        // refs + objects — on a Hub-hosted repo that accumulates hundreds of
        // `agent-hub/<agent>/session-<id>` branches, that all-refs download is
        // the dominant cost of "Preparing session workspace" on a fresh clone.
        // Nothing below needs the full ref set: the targeted fetch just ahead
        // brings `origin/<syncBranch>` (the only ref we reset to), and the
        // feature-branch helpers (`ensureFeatureBaseBranchOnOrigin`,
        // `deepenBaseForMergeBase`) each do their own scoped fetches. Fetch
        // only what we use.
        //
        // Epic/feature integration branch that doesn't exist yet → create it
        // from the default branch so the session has a base to branch off and
        // merge into. Previously a missing base hard-failed provisioning.
        if (baseIsFeatureBranch) {
          await ensureFeatureBaseBranchOnOrigin(cloneDir, authArgs, syncBranch, defaultBranch);
        }
        await fetchWithRetry(
          [
            ...authArgs,
            'fetch',
            'origin',
            `+${syncBranch}:refs/remotes/origin/${syncBranch}`,
            '--depth',
            '1',
          ],
          {
            cwd: cloneDir,
            timeoutMs: FETCH_TIMEOUT_MS,
          },
        );
        await runGit(['reset', '--hard', `origin/${syncBranch}`], { cwd: cloneDir });
        // Deepen so `merge-base(origin/<base>, origin/<default>)` is reachable
        // for the Finalize / pre-push rebase + transplant math. No-op on
        // full/local (forge) clones or when base === default.
        if (baseIsFeatureBranch) {
          await deepenBaseForMergeBase(cloneDir, authArgs, syncBranch, defaultBranch);
        }
        const tip = await runGit(['rev-parse', `origin/${syncBranch}`], { cwd: cloneDir });
        console.log(
          `[Workspace] Fresh session clone synced to origin/${syncBranch} at ${tip.slice(0, 7)} before branching (${branchName})`,
        );
      } catch (err: unknown) {
        const raw = err instanceof Error ? err.message : String(err);
        const normalized = normalizeGitCloneAuthError(raw, authArgs.length > 0);
        const message = redactGitSecrets(redactToken(normalized, userToken));
        console.error(
          `[Workspace] Failed to position session clone on origin/${syncBranch}:`,
          message,
        );
        return fail(message);
      }

      await runGit(['checkout', '-b', branchName], { cwd: cloneDir });
    }

    await copyGitUserConfig(projectCwd, cloneDir);
    await enableHuskyHooks(cloneDir);
    await ensureAgentHubGitExclude(cloneDir);

    // Only now is the workspace genuinely reusable: cloned, positioned on
    // `effectiveBranch`, checked out, and hooks wired. Writing the marker at
    // clone time would have claimed completeness before branch creation and
    // positioning ran, so a failure in between left a workspace that the next
    // call adopted as authoritative — without the session branch it is
    // supposed to be on, and with clone-recovery skipped.
    //
    // Dependency install is deliberately left outside the marker. It is
    // idempotent and re-run on every reuse, and its failure returns
    // `projectCwd` without throwing; condemning the workspace for it would
    // strand the session, since the sweep is (correctly) vetoed once a session
    // branch exists.
    //
    // Best-effort helpers above swallow their own errors, so a step that never
    // ran (origin, default branch, hooks) only shows up here.
    throwIfHostExhausted(`setup of ${cloneDir} was interrupted`);
    markCloneComplete(cloneDir);
    unfinishedClone = false;

    try {
      await setupDependencies(projectCwd, cloneDir, installCommand ?? null, {
        ...sessionWorkspaceDependencyInstallOpts(),
      });
    } catch (err: unknown) {
      // The clone is finished and on its branch. Record it so the retry only
      // reruns the install, on the branch chosen above.
      if (hostExhausted()) persistFn(cloneDir, effectiveBranch, session.id);
      if (!(err instanceof SessionDependencyInstallError)) throw err;
      return fail(err.message);
    }
    persistFn(cloneDir, effectiveBranch, session.id);
    console.log(
      `[Workspace] Created session clone: ${cloneDir} (branch: ${effectiveBranch})${userToken ? ' (user token)' : ''}`,
    );
    return cloneDir;
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const normalized = normalizeGitCloneAuthError(raw, authArgs.length > 0);
    // Triple-pass redaction: strip the user token and any installation token
    // that was embedded in the project repo's remote.origin.url so neither
    // secret reaches the WebSocket log or the failure callback. The final
    // `redactGitSecrets` pass also catches the base64-encoded
    // `x-access-token:<TOKEN>` form that surfaces in `-c http.<host>
    // .extraheader=Authorization: basic …` argv echoes — that shape contains
    // none of the raw token's characters, so value-based redaction can't
    // reach it on its own.
    const once = redactToken(normalized, userToken);
    const twice = redactToken(once, embeddedToken);
    const message = redactGitSecrets(twice);
    // A clone left on the default branch would be adopted as finished by the
    // next call. This call created it, so it holds no one's work.
    noteHostExhaustion(err);
    if (hostExhausted() && unfinishedClone) cleanupPartialClone(cloneDir);
    if (err instanceof HostExhaustedError || err instanceof WorkspaceSetupError) throw err;
    console.error(`[Workspace] Failed to create session clone:`, message);
    return fail(message);
  }
}

/**
 * Remove a workspace directory and report whether anything was actually
 * unlinked. Returns `true` only when `rmSync` ran against an existing path
 * inside `WORKSPACES_ROOT` and didn't throw. Returns `false` for the three
 * no-op paths (empty input, missing directory, path outside the managed
 * root) and for `rmSync` failures, so callers like `session-purge.ts` can
 * count honest removals instead of attempts.
 */
export function removeWorkspace(workspacePath: string): boolean {
  if (!workspacePath || !existsSync(workspacePath)) return false;

  if (!workspacePath.startsWith(WORKSPACES_ROOT + path.sep)) {
    console.warn(`[Workspace] Refusing to remove path outside managed root: ${workspacePath}`);
    return false;
  }
  if (!mayRemove(workspacePath)) return false;

  try {
    rmSync(workspacePath, { recursive: true, force: true });
    forgetWorkspace(workspacePath);
    console.log(`[Workspace] Removed: ${workspacePath}`);
    return true;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Workspace] Failed to remove ${workspacePath}:`, message);
    return false;
  }
}

export interface CleanupStaleOpts {
  /**
   * Given an 8-char session-id prefix (the suffix of a `session-<prefix>`
   * directory name), return true if a live or within-recovery-window session
   * row exists. When true, the directory is preserved. When false (orphan or
   * past the 24-hour archive window), the directory is removed unconditionally.
   *
   * Optional — when omitted, every `session-*` directory is preserved (legacy
   * behaviour preserved for callers that don't have a DB handle to query).
   */
  isSessionRecoverable?: (idPrefix: string) => boolean;
  /** Override for unit testing — defaults to `Date.now()`. */
  now?: number;
}

/** What each folder last reported, so an hourly sweep does not repeat itself. */
const lastKept = new Map<string, string>();

function reportKept(wsDir: string, kept: string[]): void {
  const names = kept.sort().join(', ');
  if ((lastKept.get(wsDir) ?? '') === names) return;
  lastKept.set(wsDir, names);
  if (!names) return;
  console.warn(
    `[Workspace] Kept ${kept.length} leftover folder(s) in ${wsDir} that this Hub has no record of making; remove them by hand if nobody uses them: ${names}`,
  );
}

/**
 * Reclaim worktree clones inside `~/.agent-hub/workspaces/<projectSlug>/`.
 *
 * Two paths:
 * - **Non-session clones** (`cron-*`, `heartbeat-*`, ad-hoc process clones):
 *   removed when their mtime is older than `maxAgeMs` (default 24h). They
 *   regenerate cheaply on the next tick.
 * - **Session clones** (`session-<prefix>`): preserved only when
 *   `opts.isSessionRecoverable(prefix)` returns true (i.e. a live or within
 *   the 24-hour archive window row exists). Anything else — orphans on disk
 *   without a matching DB row, or rows already hard-deleted by the purge —
 *   is removed without consulting mtime, since the recovery window is the
 *   contract, not the file's last-touched time.
 *
 * Only folders this Hub made are removed (`workspace-ownership.ts`); the rest are
 * listed in the log once.
 *
 * Safety: every removed path is constructed inside `WORKSPACES_ROOT` via
 * `path.join`, so the implicit prefix check makes it impossible to escape.
 * The explicit `WORKSPACES_ROOT` guard remains in `removeWorkspace` for
 * direct callers.
 */
export async function cleanupStaleWorkspaces(
  projectCwd: string,
  maxAgeMs: number = 24 * 60 * 60 * 1000,
  opts: CleanupStaleOpts = {},
): Promise<void> {
  const isSessionRecoverable = opts.isSessionRecoverable;
  const now = opts.now ?? Date.now();

  // Phase 1 — decide what to remove. This is the only synchronous work, and it
  // is cheap: a `readdir`, then a `statSync`, an owner record and an indexed DB
  // prefix lookup per entry. The heavy `rm` I/O is deferred to phase 2 so it never
  // blocks the event loop (the prior synchronous `rmSync` walk over a multi-GB
  // orphan pile froze the loop for ~100s → node-cron missed-execution bursts → 504s).
  const toRemove: { path: string; label: string }[] = [];
  const consider = (fullPath: string, label: string, kept: string[]): void => {
    if (workspaceOwner(fullPath) === 'own') toRemove.push({ path: fullPath, label });
    else kept.push(path.basename(fullPath));
  };
  for (const wsDir of projectWorkspaceDirs(projectCwd)) {
    if (!existsSync(wsDir)) continue;
    const kept: string[] = [];
    try {
      for (const entry of readdirSync(wsDir)) {
        const fullPath = path.join(wsDir, entry);

        // Belt-and-braces: the join above already keeps us under WORKSPACES_ROOT,
        // but a hostile entry (e.g. ".." surfaced by a broken filesystem) would
        // be rejected here too. Cheap check — keep it.
        if (!fullPath.startsWith(WORKSPACES_ROOT)) {
          console.warn(`[Workspace] Skipping path outside managed root: ${fullPath}`);
          continue;
        }

        try {
          if (entry.startsWith('session-')) {
            // The suffix is `session.id.slice(0, 8)`. Without a recoverability
            // probe every session clone is preserved.
            const idPrefix = entry.slice('session-'.length);
            if (!isSessionRecoverable || isSessionRecoverable(idPrefix)) {
              // Clones from before owners were recorded get theirs here.
              if (workspaceOwner(fullPath) === 'own') claimWorkspace(fullPath);
              continue;
            }
            consider(fullPath, `orphan session clone: ${entry}`, kept);
            continue;
          }

          const stat = statSync(fullPath);
          if (now - stat.mtimeMs > maxAgeMs) consider(fullPath, `stale clone: ${entry}`, kept);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[Workspace] Cleanup scan failed for ${entry}:`, message);
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[Workspace] Cleanup scan failed:', message);
    }
    reportKept(wsDir, kept);
  }

  // Phase 2 — remove off the event loop, a few at a time. `forceRemoveWorkspaceTree`
  // spawns `rm` (and escalates to a privileged container for root-owned
  // leftovers), so the disk churn happens in child processes while the loop
  // stays responsive.
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < toRemove.length) {
      const item = toRemove[cursor++];
      const removed = await forceRemoveWorkspaceTree(item.path);
      if (removed) {
        console.log(`[Workspace] Cleaned up ${item.label}`);
      } else {
        console.warn(
          `[Workspace] Cleanup failed for ${path.basename(item.path)}: not fully removed`,
        );
      }
    }
  };
  const pool = Math.min(WORKSPACE_CLEANUP_CONCURRENCY, toRemove.length);
  await Promise.all(Array.from({ length: pool }, () => worker()));
}

/**
 * Test-only export: lets unit tests assert on the fail-fast git env without
 * spawning git. Not part of the public worktree contract — do not consume
 * from production code paths.
 *
 * @internal
 */
export const __test = {
  discoverPackageDirs,
  packageManagerForCommand,
  resetBackgroundInstallMemo: (): void => lastSuccessfulInstallInputs.clear(),
  waitForInFlightInstall: waitForDependencyLock,
  gitEnv,
  lsRemoteHasExactHead,
  SHORT_GIT_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  CLONE_TIMEOUT_MS,
  MAX_CLONE_ATTEMPTS,
  CLONE_RETRY_BASE_MS,
  cloneWithRetry,
  fetchWithRetry,
  isTransientCloneError,
  cleanupPartialClone,
  checkoutLooksDone,
  headIsDetached,
  headIsSettled,
  cloneLooksComplete,
  hasLocalBranch,
  collectRefOids,
  hasLocalState,
  hasUnpushedLocalBranch,
  workingTreeHasFiles,
  hasRemoteTrackingRef,
  isConcreteRefPath,
  isValidRefContent,
  isValidRefName,
  objectStoreIsEmpty,
  resolveCommonDir,
  markCloneComplete,
  resolveGitDir,
  removeZombieCloneDir,
  withKeyedLock,
  CLONE_COMPLETE_MARKER,
  defaultResolveInstallationToken,
  detectAndHandleBaseBranchDrift,
  deepenBaseForMergeBase,
  positionCloneOnExistingBranch,
  isShallowClone,
  mergeBaseResolves,
  originHasBranch,
  ensureFeatureBaseBranchOnOrigin,
  normalizeInstallCommandForHost,
  detectInstallCommand,
  resolveSessionInstallCommand,
  needsDependencyInstall,
  sessionWorkspaceDependencyInstallOpts,
  setupDependencies,
  provisionNodeModules,
  hardlinkCopyDir,
  installChildEnv,
};
