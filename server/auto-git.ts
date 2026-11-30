import crypto from 'crypto';
import path from 'path';
import { existsSync, statSync } from 'fs';
import { exec, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import type {
  Stmts,
  Project,
  Agent,
  KanbanCardRow,
  KanbanEpicRow,
  AppConfig,
  BroadcastFn,
  MessageRow,
  SessionRow,
} from './types.js';
import {
  sessionHasNoPublishableWork,
  shouldTriggerAutoShipAtSessionEnd,
} from './code-change-tracker.js';
import { resolveShouldAutoMerge } from './auto-merge.js';
import { mergeOrEnableGithubAutoMerge } from './github-auto-merge.js';
import { resolveSpawnPath } from './shell-path.js';
import { effectiveSessionPrBaseBranch } from './kanban-pr-base.js';
import { resolveDefaultBranch, resolveDefaultBranchIn } from './git-default-branch.js';
import { HostWorktreeIo, type SessionWorktreeIo } from './session-env/worktree-io.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { acquireFinalizeSource } from './finalize/session-source.js';
import {
  applyGithubSpawnCredentials,
  resolveOAuthAppCredentials,
  resolveReviewerGhConfigDir,
} from './spawn-github-credentials.js';
import { getSessionOwner } from './session-ownership.js';
import { resolveNativePrAuthorUserId } from './native-pr/author-user.js';
import { getActiveAccessToken } from './github-connections-store.js';
import { resolveProjectSkillsDir } from './project-skill-paths.js';
import {
  ensureSessionWorktreeDependenciesInstalled,
  ensureOriginPointsAtHostedRepo,
} from './worktree.js';
import { bareRepoPath, hostedRepoExists, isAgentHubHosted } from './native-pr/host.js';
import { buildNativePrUrl } from './native-pr/url.js';
import type { NativePrService } from './native-pr/service.js';
import type { PullRequestRow } from './types.js';
import { worktreeHasFinalizeCi } from './finalize/worktree-has-ci.js';
import {
  resolveSessionFinalizeAutomation,
  shouldAutoStartFinalize,
} from './finalize/automation.js';
import { collectPrCommits, collectPrDiffStat } from './finalize/branch-facts.js';
import {
  shouldAutoShipSessionAtEnd,
  clearSessionAutoShipOnComplete,
  clearChangesReadyAndNotifyPrCreated,
} from './session-ship.js';
import { rebaseOntoBase } from './pre-push-rebase.js';
import { handleGithubCardOnMerge } from './github-card-on-merge.js';
import { findUnansweredAskIds } from '../shared/utils/awaitingInput.js';
import { redactCardDescriptionForGit } from './pr-body-redaction.js';
import { generateLlmPrSummary } from './finalize/pr-summary-llm.js';
import { createCliTitleCompleter } from './title-completer.js';
import { isLowSignalTitle } from './session-title.js';
import { adoptShippedTitle } from './auto-title-sync.js';
import {
  hasCommitNudgeSinceLastUser,
  porcelainIsUntrackedOnly,
  shouldNudgeUncommittedCommit,
} from './local-commit-reminder.js';
import { isNonShippingSessionBehavior, sessionHostsSpawnedWorkers } from './session-mode.js';

/** Max full check passes (initial + post-heal retries). */
const DEFAULT_CHECK_HEAL_MAX_ROUNDS = 2;
const ABSOLUTE_MAX_CHECK_HEAL_ROUNDS = 5;
/** Brief pause after heal + staging before re-running checks (reduces flaky tool races). */
const CHECK_HEAL_BACKOFF_MS = 250;

/**
 * Machine-readable reason for `CheckCommandFailedError` — non-zero exit from a
 * project-configured pre-commit check command only.
 */
export const CHECK_COMMAND_NONZERO_EXIT_CODE = 'check_exit_nonzero' as const;

/** Thrown from `runShellCommandStreaming` when a check command exits with a non-zero numeric code. */
export class CheckCommandFailedError extends Error {
  readonly agentHubErrorCode: typeof CHECK_COMMAND_NONZERO_EXIT_CODE;
  readonly exitCode: number;
  readonly logKind: 'pre_commit';

  constructor(message: string, opts: { exitCode: number; logKind: 'pre_commit' }) {
    super(message);
    this.name = 'CheckCommandFailedError';
    this.agentHubErrorCode = CHECK_COMMAND_NONZERO_EXIT_CODE;
    this.exitCode = opts.exitCode;
    this.logKind = opts.logKind;
  }
}

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/**
 * Look up `config.dataDir` defensively for `autoGitChildEnv`'s `GH_CONFIG_DIR`
 * isolation. Returns `null` when deps are uninitialised (unit tests load this
 * module without calling `initAutoGit`) or when `getConfig` throws — in those
 * cases `autoGitChildEnv` simply omits `GH_CONFIG_DIR` and relies on the
 * env-scrub + empty-credential-helper alone to neutralise host gh auth.
 */
function safeResolveDataDir(): string | null {
  try {
    const dataDir = deps?.getConfig?.().dataDir;
    return typeof dataDir === 'string' && dataDir.length > 0 ? dataDir : null;
  } catch {
    return null;
  }
}

/**
 * Append a single `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` entry to the
 * env. Defensive numeric parse on `GIT_CONFIG_COUNT` so a malformed inherited
 * value doesn't clobber prior entries. Mirrors the private helper in
 * `spawn-github-credentials.ts`; duplicated here so the env-scrub path
 * doesn't have to cross a module boundary just for the bookkeeping.
 */
function appendGitConfigEntry(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const prevCountRaw = env.GIT_CONFIG_COUNT;
  const prevCount = (() => {
    if (typeof prevCountRaw !== 'string') return 0;
    const n = Number.parseInt(prevCountRaw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  })();
  const idx = prevCount;
  env.GIT_CONFIG_COUNT = String(prevCount + 1);
  env[`GIT_CONFIG_KEY_${idx}`] = key;
  env[`GIT_CONFIG_VALUE_${idx}`] = value;
}

/**
 * Child env for `git` / shell steps in this module. Uses the same PATH merge as
 * `buildSpawnEnv` (login shell + fallbacks) without importing `config.ts` — that
 * module has import-time side effects that break unit tests which mock `fs`.
 *
 * **Identity isolation is unconditional.** The host operator's `gh auth login`
 * on the Hub box is typically the GitHub-App installation identity
 * (`app/agent-hub-reviewer`). If `autoGitChildEnv` simply inherited
 * `process.env` whenever no per-session-owner OAuth token was reachable,
 * `git push` / `gh pr create` in `commitPushAndCreatePR` would silently
 * piggy-back on that identity — and PRs that should be authored by the human
 * session owner would instead be opened by the reviewer bot. Same root cause
 * as the spawn-side leak fixed by `applyReviewerSpawnIsolation` (PR #612);
 * the server-side auto-git path had never been given the equivalent
 * treatment.
 *
 * Effects (applied on EVERY call, with or without a supplied `githubToken`):
 *   - Scrub `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
 *     `GITHUB_ENTERPRISE_TOKEN`. `gh` reads `GH_TOKEN` at higher priority
 *     than `GH_CONFIG_DIR`, so leaving these in the env would let the host
 *     operator's identity satisfy `gh pr create` regardless of any other
 *     isolation we apply.
 *   - Append a process-scoped empty `credential.https://github.com.helper`
 *     entry via `GIT_CONFIG_*`. Per git's credential-helper merge rules an
 *     empty value clears the accumulated helper list from earlier config
 *     sources (system, global `~/.gitconfig`, local) so `git push` cannot
 *     satisfy its credential prompt via the host's `gh auth setup-git`
 *     chain.
 *   - Point `GH_CONFIG_DIR` at the Hub-managed reviewer-isolation directory
 *     (`config.dataDir/reviewer-gh-config`) so `gh` cannot fall back to the
 *     host operator's `~/.config/gh/hosts.yml`. Skipped only when
 *     `config.dataDir` is unavailable (uninitialised deps in tests).
 *
 * When a `githubToken` is supplied (normal path — session owner has a
 * connected GitHub account), the working credential helper is appended
 * after the empty entry and `GH_TOKEN` / `GITHUB_TOKEN` are re-set so
 * `gh` / `git push` authenticate as the human owner.
 *
 * When no `githubToken` is supplied the env carries no usable GitHub
 * credential at all — `git push` and `gh pr create` will fail loudly with
 * "could not read Username for 'https://github.com'".
 * `commitPushAndCreatePR` already routes those failures through
 * `persistAndBroadcastPrFailure`, so the human sees a clear UI message
 * rather than silently shipping a bot-PR.
 */
export function autoGitChildEnv(githubToken?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: resolveSpawnPath(process.env.PATH) };

  // Always scrub inherited GitHub token vars + GH_CONFIG_DIR. The Hub
  // process can itself be running inside a spawned agent's env (e.g. when a
  // session spawns a sub-process that calls back into the same module
  // under test), so just leaving an inherited GH_CONFIG_DIR in place would
  // re-introduce whatever auth the parent had.
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  delete env.GH_CONFIG_DIR;

  // Always install the empty credential helper BEFORE any working helper.
  appendGitConfigEntry(env, 'credential.https://github.com.helper', '');

  // Always reroute `GH_CONFIG_DIR` when possible. Best-effort: when deps
  // aren't initialised the env-scrub + empty-helper above are still
  // sufficient to neutralise host gh auth via `git push` (and `gh` will
  // fall back to its own default config dir, which on the prod box is
  // typically the host operator's `~/.config/gh` — we accept that
  // fallback because the alternative is breaking unit tests that load the
  // module without deps).
  const dataDir = safeResolveDataDir();
  if (dataDir) {
    env.GH_CONFIG_DIR = resolveReviewerGhConfigDir({ dataDir });
  }

  if (githubToken) {
    // Append the working helper after the empty entry and set GH_TOKEN /
    // GITHUB_TOKEN. After this `gh pr create` authenticates as the supplied
    // identity and only as that identity.
    applyGithubSpawnCredentials(env, githubToken);
  }

  return env;
}

/**
 * Resolve the GitHub token that auto-git should use for `git push` and
 * `gh pr create` on behalf of `sessionId`.
 *
 * Precedence:
 *   1. Session-owner per-user OAuth/PAT (via `getSessionOwner` →
 *      `getActiveAccessToken`).
 *   2. Org-owner fallback for legacy sessions whose `owner_user_id` row
 *      predates per-user ownership.
 *   3. `null` — fall back to whatever the Hub process inherits
 *      (`~/.gitconfig`, exported `GH_TOKEN`, etc.). Preserves
 *      pre-fix behavior when no per-user token is reachable.
 *
 * Best-effort: every error path returns `null` and logs at warn so the
 * push attempt still runs (and gets a clearer "Authentication failed"
 * error if there really are no usable creds).
 */
export async function resolveAutoGitGithubToken(
  sessionId: string,
  config: Pick<import('./types.js').AppConfig, 'personalOAuth'>,
): Promise<string | null> {
  try {
    const ownerId = getSessionOwner(sessionId);
    if (!ownerId) return null;
    const oauthCreds = resolveOAuthAppCredentials(config);
    return (await getActiveAccessToken(ownerId, oauthCreds)) ?? null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[auto-commit] Could not resolve session-owner GitHub token for ${sessionId}: ${msg}`,
    );
    return null;
  }
}

/**
 * Resolve the per-user GitHub token for a known user id (e.g. the user who
 * triggered a deploy). Unlike {@link resolveAutoGitGithubToken} this is keyed
 * directly on a user id rather than a session, for server-side operations that
 * already know which user initiated the work (deployments record `triggered_by`).
 *
 * Precedence / failure handling mirrors the session-scoped resolver:
 *   1. Per-user OAuth/PAT via `getActiveAccessToken` (auto-refreshes if stale).
 *   2. `null` when the id is empty, the user has no GitHub connection, or any
 *      step throws — so the caller can still attempt the operation and surface a
 *      clearer "Authentication failed" error if there really are no usable creds.
 */
export async function resolveUserGithubToken(
  userId: string | null | undefined,
  config: Pick<import('./types.js').AppConfig, 'personalOAuth'>,
): Promise<string | null> {
  try {
    if (!userId) return null;
    const oauthCreds = resolveOAuthAppCredentials(config);
    return (await getActiveAccessToken(userId, oauthCreds)) ?? null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[auto-git] Could not resolve GitHub token for user ${userId}: ${msg}`);
    return null;
  }
}

/**
 * Resolve a GitHub token for a server-side git operation that has NO session
 * scope (e.g. the autonomous loop's operator base-branch probe, which runs
 * before any per-card dispatch and therefore predates the session that will
 * later own the work).
 *
 * When `githubRepo` is provided, uses a repo-aware Owner lookup
 * (`resolveOwnerWithRepoAccess`) so the token actually has access to
 * the target repo. Returns `null` when no `githubRepo` is provided or no
 * Owner probes 2xx — there is no org-owner fallback; the caller must
 * hard-fail / surface the missing-token error rather than borrow an
 * arbitrary Owner's GitHub identity.
 *
 * Mirrors `resolveAutoGitGithubToken` in error handling — best-effort,
 * always returns `null` on failure so the caller can still attempt the
 * git operation and surface a clearer "Authentication failed" if
 * there really are no usable creds.
 *
 * Pair the returned token with `autoGitChildEnv(token)` for any `git` /
 * `gh` exec so the credential helper / `GH_TOKEN` are wired the same way the
 * auto-commit push path does it.
 */
export async function resolveOrgOwnerGithubToken(
  config: Pick<import('./types.js').AppConfig, 'personalOAuth'>,
  githubRepo?: string | null,
): Promise<string | null> {
  try {
    let ownerId: string | null = null;
    if (githubRepo && githubRepo.trim()) {
      try {
        const probe = await import('./repo-aware-token.js');
        ownerId = await probe.resolveOwnerWithRepoAccess(githubRepo);
      } catch {
        // Probe machinery failed (orgs.db not initialised in mid-boot,
        // network panic) — no repo-aware owner; fall through to null.
      }
    }
    if (!ownerId) return null;
    const oauthCreds = resolveOAuthAppCredentials(config);
    return (await getActiveAccessToken(ownerId, oauthCreds)) ?? null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[auto-git] Could not resolve org-owner GitHub token: ${msg}`);
    return null;
  }
}

/** Wall-clock cap per configured pre-commit shell command (lint/test can be slow). */
const PRECOMMIT_CMD_TIMEOUT_MS = 600_000;

/**
 * Max bytes of combined stdout+stderr per spawned child (matches the old
 * `exec({ maxBuffer: 10MiB })` ceiling for project pre-commit shell commands).
 * Applied to `git commit` / `git push` / `gh` streaming as well so runaway CLI
 * output cannot grow without bound or flood WebSocket clients.
 */
export const STREAM_OUTPUT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Cap for `git commit -m <msg>` passed as a single argv element. Kanban cards
 * (especially Codex / autonomous flows) can embed very long descriptions; an
 * oversized message exceeds OS argv limits (Windows is the strictest) and
 * fails with spawn errors instead of a clear git message.
 *
 * On Windows, `CreateProcessW` limits the full command line to 32,767
 * characters (see Microsoft Learn: command-line string max). Node's
 * `execFile` still packs argv into that string, so the `-m` body must leave
 * headroom for `git.exe` path, `commit`, `-m`, and quoting — not 50k.
 */
export const MAX_GIT_COMMIT_MESSAGE_CHARS = 27_000;

/**
 * Build the argv for the auto-commit pipeline's `git push`. Three shapes:
 *
 *   1. Rebase rewrote history AND we know the authoritative origin SHA
 *      (looked up via `ls-remote` in `pre-push-rebase.ts`):
 *      pin the lease to that SHA so the check is independent of the local
 *      `refs/remotes/origin/<branch>` cache. This is the fix for the
 *      `! [rejected] <branch> -> <branch> (stale info)` failure mode that
 *      bare `--force-with-lease` produced whenever any parallel worker
 *      (reviewer agent, second Hub session, human, autonomous worker) had
 *      pushed the same branch in between.
 *   2. Rebase rewrote history but `expectedRemoteSha` is null — either the
 *      branch is brand-new on origin OR the `ls-remote` lookup itself
 *      failed (network/auth). Use `--force-with-lease=<branch>:` (empty
 *      expect = remote must not have the ref). A bare `--force-with-lease`
 *      is unsafe: the local `refs/remotes/origin/<branch>` cache can be a
 *      phantom tip (e.g. Finalize staging seeded from `main`) even when
 *      origin has never had the branch, which rejects with `(stale info)`.
 *      If `ls-remote` failed but the remote ref actually exists, empty
 *      expect refuses closed — better than racing a wrong cache.
 *   3. Rebase did NOT rewrite history: plain push, no lease — server-side
 *      fast-forward enforcement catches concurrent pushes.
 *
 * TOCTOU window: between `ls-remote` (inside `rebaseOntoBase`) and the
 * `git push` below, another actor can race a push to origin/<branch>.
 * That window is milliseconds vs. the session lifetime, and git rejects
 * the lease with `(stale info)` on the loser — we just retry on the next
 * session pickup. Acceptable.
 *
 * Pulled out as a pure function so `auto-git.test.ts` can assert the argv
 * shape without standing up the full `commitPushAndCreatePR` mock harness.
 */
export function buildPushArgs(opts: {
  branch: string;
  rebaseRewroteHistory: boolean;
  expectedRemoteSha: string | null;
}): string[] {
  const { branch, rebaseRewroteHistory, expectedRemoteSha } = opts;
  if (!rebaseRewroteHistory) {
    return ['push', '-u', 'origin', branch];
  }
  const lease = expectedRemoteSha
    ? `--force-with-lease=${branch}:${expectedRemoteSha}`
    : `--force-with-lease=${branch}:`;
  return ['push', lease, '-u', 'origin', branch];
}

/** Strip NULs (invalid in git metadata) and hard-cap length for argv safety. */
export function truncateForGitCommitMessage(message: string): string {
  const noNul = message.replace(/\0/g, '');
  if (noNul.length <= MAX_GIT_COMMIT_MESSAGE_CHARS) return noNul;
  const suffix = '\n\n… (truncated by Agent Hub)';
  const budget = MAX_GIT_COMMIT_MESSAGE_CHARS - suffix.length;
  return noNul.slice(0, Math.max(0, budget)) + suffix;
}

function formatExecFileError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const msg = err.message;
  const stderr = (err as Error & { stderr?: Buffer }).stderr;
  if (stderr?.length) {
    const s = stderr.toString().trim();
    if (s && !msg.includes(s)) return `${msg}\n${s}`;
  }
  return msg;
}

function formatSpawnFailure(
  file: string,
  r: { code: number | null; stdout: string; stderr: string },
): string {
  const parts: string[] = [`${file} exited with code ${r.code}`];
  const e = r.stderr.trim();
  const o = r.stdout.trim();
  if (e) parts.push(e);
  if (o && !e.includes(o)) parts.push(o);
  return parts.join('\n');
}

export function getProjectPreCommitCommands(project: Project): string[] {
  const raw = (project as Record<string, unknown>).preCommitCommands;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is string => typeof c === 'string')
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * Optional shell commands (lint:fix, format, etc.) run after a **check** command
 * from {@link getProjectPreCommitCommands} exits non-zero. Only “safe” failures
 * trigger heal — see `isEligibleCheckFailureForAutoHeal`.
 */
export function getProjectCheckHealCommands(project: Project): string[] {
  const raw = (project as Record<string, unknown>).checkHealCommands;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is string => typeof c === 'string')
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * Max number of full check passes (first run + retries after heal). Clamped to
 * [1, ABSOLUTE_MAX_CHECK_HEAL_ROUNDS]. Ignored when `getProjectCheckHealCommands` is empty.
 */
export function getProjectCheckHealMaxRounds(project: Project): number {
  const raw = (project as Record<string, unknown>).checkHealMaxRounds;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.min(ABSOLUTE_MAX_CHECK_HEAL_ROUNDS, Math.max(1, Math.floor(raw)));
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return Math.min(ABSOLUTE_MAX_CHECK_HEAL_ROUNDS, Math.max(1, parseInt(raw.trim(), 10)));
  }
  return DEFAULT_CHECK_HEAL_MAX_ROUNDS;
}

/**
 * Whether a thrown error from {@link runShellCommandStreaming} for a check command
 * is in the **auto-healable** class: a normal non-zero exit. Never heal timeouts,
 * output caps, signal kills, spawn failures, or heal-step errors.
 *
 * Prefers `CheckCommandFailedError` / `CHECK_COMMAND_NONZERO_EXIT_CODE` from the throw
 * site; falls back to message shape for older errors or out-of-band callers.
 */
export function isEligibleCheckFailureForAutoHeal(err: Error): boolean {
  if (
    err instanceof CheckCommandFailedError &&
    err.agentHubErrorCode === CHECK_COMMAND_NONZERO_EXIT_CODE &&
    Number.isFinite(err.exitCode) &&
    err.exitCode !== 0
  ) {
    return true;
  }

  const m = err.message;
  if (!m) return false;
  if (m.includes('timed out after')) return false;
  if (m.includes('output exceeded')) return false;
  if (m.includes('Check heal command')) return false;
  const isCheckFailure = m.includes('Pre-commit command failed (');
  if (!isCheckFailure) return false;
  if (/failed \(null\):/.test(m)) return false;
  return true;
}

/**
 * Where a project's configured check / heal commands run.
 *
 * Pre-commit commands are formatters and linters: they need the project's
 * toolchain and they rewrite the tree they are checking. Both of those live
 * wherever the session's code lives, which under a microVM backend is inside
 * the guest and not on this filesystem. Naming the target explicitly keeps the
 * decision at the call site instead of burying a `cwd` that only happens to be
 * right for host-shared sessions.
 */
export interface CheckCommandTarget {
  /** Run one configured command, rejecting on non-zero exit. */
  runCommand(
    cmd: string,
    logKind: RunShellCommandLogKind,
    onChunk?: (chunk: string) => void,
  ): Promise<void>;
  /** `git add -A`, to pick up whatever a heal command just rewrote. */
  stageAll(): Promise<void>;
}

export function hostCheckCommandTarget(cwd: string): CheckCommandTarget {
  return {
    runCommand: (cmd, logKind, onChunk) =>
      runShellCommandStreaming(cmd, cwd, PRECOMMIT_CMD_TIMEOUT_MS, onChunk, { logKind }),
    stageAll: async () => {
      await execAsync('git add -A', { cwd });
    },
  };
}

/**
 * Run the commands inside the session's own environment.
 *
 * Output arrives per-command rather than streamed: the worktree channel is
 * request/response, so there is no incremental stdout to forward. The command
 * still reaches the log, just all at once when it finishes.
 */
export function truncateStreamOutput(output: string, maxBytes: number): string {
  const buf = Buffer.from(output, 'utf8');
  if (buf.length <= maxBytes) return output;
  return buf.subarray(0, maxBytes).toString('utf8');
}

export function guestCheckCommandTarget(io: SessionWorktreeIo): CheckCommandTarget {
  return {
    runCommand: async (cmd, logKind, onChunk) => {
      const result = await io.exec(cmd, { timeoutMs: PRECOMMIT_CMD_TIMEOUT_MS });
      const output = truncateStreamOutput(
        `${result.stdout}${result.stderr}`,
        STREAM_OUTPUT_MAX_BYTES,
      );
      if (output) onChunk?.(output);
      if (result.exitCode === 0) return;
      const code = result.exitCode;
      // `failed (null)` is load-bearing, not cosmetic: it is what
      // `isEligibleCheckFailureForAutoHeal` matches to rule a signal kill out
      // of auto-heal.
      const msg = `${shellCommandErrorPrefix(logKind)} failed (${code}): ${cmd}`.substring(0, 5000);
      // Only a non-zero check exit is auto-heal eligible: a heal command that
      // fails must not license another round, and a signal kill (null code) is
      // a timeout or a reap, not a fixable lint. Same split as the host runner.
      if (logKind === 'pre_commit' && typeof code === 'number') {
        throw new CheckCommandFailedError(msg, { exitCode: code, logKind });
      }
      throw new Error(msg);
    },
    stageAll: async () => {
      await io.git(['add', '-A']);
    },
  };
}

async function runProjectPreCommitCommands(
  project: Project,
  target: CheckCommandTarget,
  onChunk?: (chunk: string) => void,
): Promise<void> {
  const cmds = getProjectPreCommitCommands(project);
  if (!cmds.length) return;
  const heal = getProjectCheckHealCommands(project);
  const maxRounds = getProjectCheckHealMaxRounds(project);
  await runConfiguredShellChecksWithHeal({
    checkCommands: cmds,
    healCommands: heal,
    maxRounds,
    target,
    onChunk,
    logKind: 'pre_commit',
    stageAfterHeal: heal.length > 0,
    logLabel: '[auto-commit]',
    projectId: project.id,
  });
}

export type RunShellCommandLogKind = 'pre_commit' | 'check_heal';

export type RunShellCommandStreamingOptions = {
  maxOutputBytes?: number;
  logKind?: RunShellCommandLogKind;
};

function shellCommandErrorPrefix(kind: RunShellCommandLogKind): string {
  if (kind === 'check_heal') return 'Check heal command';
  return 'Pre-commit command';
}

/**
 * Runs `checkCommands` in order, optionally running `healCommands` + optional
 * `git add -A` between full passes when a failure is eligible for auto-heal.
 */
async function runConfiguredShellChecksWithHeal(opts: {
  checkCommands: string[];
  healCommands: string[];
  maxRounds: number;
  target: CheckCommandTarget;
  onChunk?: (chunk: string) => void;
  logKind: RunShellCommandLogKind;
  stageAfterHeal: boolean;
  logLabel: string;
  projectId: string;
}): Promise<void> {
  const {
    checkCommands,
    healCommands,
    maxRounds,
    target,
    onChunk,
    logKind,
    stageAfterHeal,
    logLabel,
    projectId,
  } = opts;

  const cappedRounds =
    healCommands.length === 0
      ? 1
      : Math.min(ABSOLUTE_MAX_CHECK_HEAL_ROUNDS, Math.max(1, maxRounds));

  for (let round = 1; round <= cappedRounds; round++) {
    try {
      onChunk?.(`\n## Check round ${round}/${cappedRounds}\n`);
      for (const cmd of checkCommands) {
        console.log(`${logLabel} (${projectId}) round ${round}/${cappedRounds}: ${cmd}`);
        onChunk?.(`\n$ ${cmd}\n`);
        await target.runCommand(cmd, logKind, onChunk);
      }
      return;
    } catch (e) {
      const lastErr = e instanceof Error ? e : new Error(String(e));
      const triesLeft = cappedRounds - round;
      const canHeal =
        triesLeft > 0 && healCommands.length > 0 && isEligibleCheckFailureForAutoHeal(lastErr);

      if (!canHeal) {
        let hint = '';
        if (!healCommands.length) {
          hint =
            '\n\n[auto-heal] No `checkHealCommands` configured — add lint/format fixers under Project Settings to retry automatically after fixable failures.';
        } else if (!isEligibleCheckFailureForAutoHeal(lastErr)) {
          hint =
            '\n\n[auto-heal] This failure is not auto-healed (only non-zero exits from check commands; timeouts, output caps, and signal kills are excluded).';
        } else if (triesLeft <= 0) {
          hint = `\n\n[auto-heal] Exhausted ${cappedRounds} check round(s). See the log above for each attempt.`;
        }
        throw new Error(lastErr.message + hint);
      }

      onChunk?.(
        `\n### Auto-heal (round ${round})\n\nCheck failed with a fixable exit code. Running ${healCommands.length} heal command(s)${stageAfterHeal ? ', then `git add -A`' : ''}, then retrying all checks.\n`,
      );

      for (const h of healCommands) {
        console.log(`${logLabel} heal (${projectId}): ${h}`);
        onChunk?.(`\n$ ${h}\n`);
        await target.runCommand(h, 'check_heal', onChunk);
      }

      if (stageAfterHeal) {
        try {
          onChunk?.(`\n$ git add -A\n`);
          await target.stageAll();
        } catch (addErr: unknown) {
          const msg = addErr instanceof Error ? addErr.message : String(addErr);
          console.warn(`${logLabel} git add -A after heal failed (non-fatal): ${msg}`);
          onChunk?.(`\n(warning: git add -A failed: ${msg})\n`);
        }
      }

      if (CHECK_HEAL_BACKOFF_MS > 0) {
        await new Promise<void>((r) => setTimeout(r, CHECK_HEAL_BACKOFF_MS));
      }
    }
  }
}

/**
 * Run a shell command with live stdout/stderr (used for project pre-commit
 * hooks configured on the Agent Hub project row).
 *
 * @param maxOutputBytesOrOpts — max bytes as a number (legacy), or an options
 *   object with `maxOutputBytes` and/or `logKind` for error-message wording.
 */
export async function runShellCommandStreaming(
  cmd: string,
  cwd: string,
  timeoutMs: number,
  onChunk?: (chunk: string) => void,
  maxOutputBytesOrOpts: number | RunShellCommandStreamingOptions = STREAM_OUTPUT_MAX_BYTES,
): Promise<void> {
  let maxOutputBytes = STREAM_OUTPUT_MAX_BYTES;
  let logKind: RunShellCommandLogKind = 'pre_commit';
  if (typeof maxOutputBytesOrOpts === 'number') {
    maxOutputBytes = maxOutputBytesOrOpts;
  } else if (maxOutputBytesOrOpts && typeof maxOutputBytesOrOpts === 'object') {
    if (maxOutputBytesOrOpts.maxOutputBytes != null)
      maxOutputBytes = maxOutputBytesOrOpts.maxOutputBytes;
    if (maxOutputBytesOrOpts.logKind) logKind = maxOutputBytesOrOpts.logKind;
  }
  const errPrefix = shellCommandErrorPrefix(logKind);
  const isWin = process.platform === 'win32';
  const spawnEnv = autoGitChildEnv();
  const child = isWin
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmd], {
        cwd,
        env: spawnEnv,
        windowsHide: true,
      })
    : spawn('/bin/sh', ['-c', cmd], { cwd, env: spawnEnv });

  let received = 0;
  let overBudget = false;
  const onData = (d: string | Buffer) => {
    if (overBudget) return;
    const s = typeof d === 'string' ? d : d.toString();
    const n = Buffer.byteLength(s, 'utf8');
    if (received + n > maxOutputBytes) {
      overBudget = true;
      child.kill('SIGTERM');
      return;
    }
    received += n;
    onChunk?.(s);
  };

  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${errPrefix} timed out after ${timeoutMs}ms: ${cmd}`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (overBudget) {
        reject(
          new Error(
            `${errPrefix} output exceeded ${maxOutputBytes} bytes: ${cmd}`.substring(0, 5000),
          ),
        );
        return;
      }
      if (code === 0) resolve();
      else {
        const msg = `${errPrefix} failed (${code ?? signal ?? 'unknown'}): ${cmd}`.substring(
          0,
          5000,
        );
        if (logKind === 'pre_commit' && typeof code === 'number' && code !== 0) {
          reject(
            new CheckCommandFailedError(msg, {
              exitCode: code,
              logKind: 'pre_commit',
            }),
          );
          return;
        }
        reject(new Error(msg));
      }
    });
  });
}

type SpawnChunkHandler = (chunk: string) => void;

async function spawnProcessStreaming(
  file: string,
  args: string[],
  opts: {
    cwd: string;
    timeoutMs: number;
    onChunk?: SpawnChunkHandler;
    maxOutputBytes?: number;
    /**
     * Per-session GitHub token (OAuth/PAT) to inject into the child env so
     * `git push` / `gh` authenticate as the session owner. When omitted/null,
     * inherits the Hub process's ambient git/gh auth (pre-fix behavior).
     */
    githubToken?: string | null;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const maxOut = opts.maxOutputBytes ?? STREAM_OUTPUT_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: autoGitChildEnv(opts.githubToken),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let received = 0;
    let overBudget = false;
    const push = (buf: Buffer, which: 'out' | 'err') => {
      if (overBudget) return;
      const s = buf.toString();
      const n = Buffer.byteLength(s, 'utf8');
      if (received + n > maxOut) {
        overBudget = true;
        child.kill('SIGTERM');
        return;
      }
      received += n;
      if (which === 'out') stdout += s;
      else stderr += s;
      opts.onChunk?.(s);
    };
    child.stdout?.on('data', (d: Buffer) => push(d, 'out'));
    child.stderr?.on('data', (d: Buffer) => push(d, 'err'));
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`timeout ${opts.timeoutMs}ms: ${file} ${args.join(' ')}`));
    }, opts.timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (overBudget) {
        reject(
          new Error(
            `${file} output exceeded ${maxOut} bytes (argv: ${args.join(' ').substring(0, 200)}…)`,
          ),
        );
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run `gh` without a shell so PR bodies can contain backticks, `$`, `{`, etc. */
async function runGh(
  args: string[],
  cwd: string,
  timeout?: number,
  /**
   * Per-session GitHub token to inject so `gh` authenticates as the session
   * owner. When omitted/null, `gh` falls back to its ambient login (host
   * `gh auth status` / inherited `GH_TOKEN`). See `autoGitChildEnv` JSDoc.
   */
  githubToken?: string | null,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('gh', args, { cwd, timeout, env: autoGitChildEnv(githubToken) });
}

/** Same argv safety as `runGh`, with optional live stdout/stderr for the UI. */
async function runGhStreamed(
  args: string[],
  cwd: string,
  timeoutMs: number,
  onChunk?: SpawnChunkHandler,
  githubToken?: string | null,
): Promise<{ stdout: string; stderr: string }> {
  if (!onChunk) {
    return runGh(args, cwd, timeoutMs, githubToken);
  }
  const r = await spawnProcessStreaming('gh', args, { cwd, timeoutMs, onChunk, githubToken });
  if (r.code !== 0) {
    const err = new Error(formatSpawnFailure('gh', r)) as Error & { stderr?: Buffer };
    err.stderr = Buffer.from(r.stderr || '');
    throw err;
  }
  return { stdout: r.stdout, stderr: r.stderr };
}

// Dependency Types

export type TriggerAutoSessionShipFn = (args: {
  sessionId: string;
  agentId: string;
  project: Project;
  agent: Agent;
  session: SessionRow;
}) => Promise<{ ok: true } | { ok: false; code?: string; error?: string }>;

export type TriggerUncommittedCommitNudgeFn = (args: {
  sessionId: string;
  agentId: string;
  project: Project;
  agent: Agent;
  session: SessionRow;
  branch: string;
  porcelain: string;
}) => Promise<{ ok: true } | { ok: false; code?: string; error?: string }>;

export interface AutoCommitAndPROptions {
  allowFinalizeAutoStart?: boolean;
}

interface AutoGitDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  getConfig: () => AppConfig;
  DEFAULT_SKILLS_DIR: string;
  triggerAutoSessionShip?: TriggerAutoSessionShipFn;
  triggerUncommittedCommitNudge?: TriggerUncommittedCommitNudgeFn;
  /**
   * Native PR service for Agent Hub-hosted projects (`gitHost:
   * 'agenthub'`) — `commitPushAndCreatePR` creates Hub PRs through this
   * instead of `gh pr create`. Optional for tests; required in
   * production once any project opts into hosting.
   */
  nativePr?: NativePrService;
}

let triggerAutoSessionShipImpl: TriggerAutoSessionShipFn | null = null;
let triggerUncommittedCommitNudgeImpl: TriggerUncommittedCommitNudgeFn | null = null;

interface SlashSkillResult {
  skillName: string;
  userArgs: string;
  error?: undefined;
}

interface SlashSkillError {
  error: string;
}

// Module-level state
let deps: AutoGitDeps | null = null;

function getDeps(): AutoGitDeps {
  if (!deps) throw new Error('auto-git: initAutoGit() must be called before use');
  return deps;
}

// Initialisation

export function initAutoGit(d: AutoGitDeps): void {
  deps = d;
  triggerAutoSessionShipImpl = d.triggerAutoSessionShip ?? null;
  triggerUncommittedCommitNudgeImpl = d.triggerUncommittedCommitNudge ?? null;
}

/** Wire after `handleChat` exists (avoids circular import with chat.ts). */
export function setTriggerAutoSessionShip(fn: TriggerAutoSessionShipFn): void {
  triggerAutoSessionShipImpl = fn;
}

/** Wire after `handleChat` exists (avoids circular import with chat.ts). */
export function setTriggerUncommittedCommitNudge(fn: TriggerUncommittedCommitNudgeFn): void {
  triggerUncommittedCommitNudgeImpl = fn;
}

// Slash-command skill resolution

export function resolveSlashSkill(
  agent: Agent,
  content: string,
  project: Project | undefined,
): SlashSkillResult | SlashSkillError | null {
  if (!content.startsWith('/')) return null;

  const match = content.match(/^\/([a-zA-Z0-9_.-]+)(\s[\s\S]*)?$/);
  if (!match) return null;

  const skillName = match[1];
  const userArgs = match[2] ? match[2].trim() : '';

  const d = getDeps();
  const searchDirs: string[] = [];
  if (project?.id) searchDirs.push(resolveProjectSkillsDir(project));
  const legacyWorkspaces = [
    project?.ahw,
    agent.ahw,
    (agent as Record<string, unknown>).workspace,
  ].filter((workspace): workspace is string => typeof workspace === 'string' && workspace !== '');
  for (const legacyWorkspace of legacyWorkspaces) {
    const skillsDir = path.join(legacyWorkspace, 'skills');
    if (!searchDirs.includes(skillsDir)) searchDirs.push(skillsDir);
  }
  searchDirs.push(d.DEFAULT_SKILLS_DIR);

  for (const skillsDir of searchDirs) {
    if (!existsSync(skillsDir)) continue;

    const dirPath = path.join(skillsDir, skillName);
    if (existsSync(dirPath) && statSync(dirPath).isDirectory()) {
      const skillMd = path.join(dirPath, 'SKILL.md');
      if (existsSync(skillMd)) {
        return { skillName, userArgs };
      }
    }

    const mdPath = skillName.endsWith('.md')
      ? path.join(skillsDir, skillName)
      : path.join(skillsDir, skillName + '.md');
    if (existsSync(mdPath) && !statSync(mdPath).isDirectory()) {
      return { skillName: skillName.replace(/\.md$/i, ''), userArgs };
    }
  }

  return { error: `Skill "/${skillName}" not found` };
}

// PR title / body formatting

/**
 * Reject commit subjects that don't describe meaningful work — fixup/squash
 * markers, "wip", purely-mechanical lint/format/typo commits. These are not
 * useful as PR titles even if they are the only commits on the branch.
 */
const GENERIC_COMMIT_PATTERNS: RegExp[] = [
  /^(wip|tmp|temp)\b/i,
  // fixup!/squash!/amend! markers — `\b` after `!` doesn't fire (non-word
  // boundary), so anchor on the optional space directly.
  /^(fixup|squash|amend)!\s/i,
  // Conventional-commit-style "fix typo" / "chore: format" / "test: lint" etc.
  /^(fix|chore|style|test|docs|build|ci)(\(.*\))?:\s*(typo|typos|lint|format|formatting|whitespace|tidy|cleanup|cleanups)\b/i,
  // Non-prefixed mechanical commits ("fix typo", "fix lint", "tidy imports").
  /^(fix|update)\s+(typo|typos|lint|format|formatting|whitespace|imports?|test\s+name)\b/i,
  /^(tidy|cleanup|format(ting)?|prettier|eslint)\b/i,
  /^merge\s+(branch|pull request|remote)/i,
  /^revert\s+/i,
];

function isGenericCommitSubject(subject: string): boolean {
  return GENERIC_COMMIT_PATTERNS.some((re) => re.test(subject));
}

/**
 * A commit summarised down to the parts the PR formatters care about.
 *
 * `subject` is the first line of the commit message (`git log %s`).
 * `body` is everything after the subject + blank line (`git log %b`),
 * trimmed of trailing whitespace. Empty body is normalised to `''` so callers
 * can treat the field as optional/absent uniformly.
 */
export interface CommitInfo {
  subject: string;
  body?: string;
}

/**
 * Normalise the union of legacy `string[]` (subject-only) and `CommitInfo[]`
 * (subject + body) inputs to a uniform `CommitInfo[]` shape. Empty / falsy
 * subjects are filtered. Bodies are trimmed; missing/empty bodies remain
 * `undefined` so callers can branch cleanly on `if (body)`.
 *
 * Exported for tests; production code paths normalise once at the top of
 * each formatter.
 */
export function normalizeCommitInputs(
  commits: ReadonlyArray<string | CommitInfo> | undefined,
): CommitInfo[] {
  if (!commits) return [];
  const out: CommitInfo[] = [];
  for (const c of commits) {
    if (typeof c === 'string') {
      const subject = c.trim();
      if (!subject) continue;
      out.push({ subject });
    } else if (c && typeof c === 'object') {
      const subject = (c.subject ?? '').trim();
      if (!subject) continue;
      const body = (c.body ?? '').trim();
      out.push(body ? { subject, body } : { subject });
    }
  }
  return out;
}

/**
 * Pick the most descriptive commit subject from a branch's commit list to use
 * as the PR title. Returns null if every commit looks generic / non-descriptive
 * (in which case the caller should fall back to the card / session title).
 *
 * Commits are expected newest-first (the order `git log main..HEAD` returns).
 * We prefer the newest non-generic subject — it usually reflects the final
 * shape of the change after any fixups.
 *
 * Accepts either a `string[]` (subjects only — legacy callers and pre-body
 * tests) or a `CommitInfo[]` (subject + body). Only
 * subjects are inspected for genericness, so the body field is structurally
 * irrelevant here — but accepting both shapes keeps the call sites single.
 */
export function pickPrTitleFromCommits(
  commits: ReadonlyArray<string | CommitInfo> | undefined,
): string | null {
  if (!commits) return null;
  for (const raw of commits) {
    const subject = typeof raw === 'string' ? (raw ?? '').trim() : (raw?.subject ?? '').trim();
    if (!subject) continue;
    if (isGarbageTitle(subject)) continue;
    if (isGenericCommitSubject(subject)) continue;
    if (isLowSignalTitle(subject)) continue;
    return subject;
  }
  return null;
}

/**
 * Turn a raw commit/card title into a clean PR title.
 *
 * - When `commits` holds a *single* descriptive commit subject, that subject
 *   wins — one commit describes the whole change, and commit messages describe
 *   what was *done* (while card / session titles capture what was *asked* and
 *   may be a long problem statement that gets truncated at the 70-char cap).
 * - When `commits` holds *several* commits, the newest subject describes only
 *   the last turn (e.g. "Address review: ..."), so it no longer represents the
 *   PR. There `rawTitle` (the session goal — card/session title) wins, falling
 *   back to a commit subject only when `rawTitle` is empty.
 * - Otherwise falls back to `rawTitle`.
 * - Collapses whitespace, trims trailing punctuation.
 * - Sentence-cases the first letter (unless it's already uppercased).
 * - Hard-caps at 70 chars, preferring a word boundary and appending an
 *   ellipsis (`…`) rather than `...` mid-word.
 */
export function buildPrTitle(
  rawTitle: string,
  commits?: ReadonlyArray<string | CommitInfo>,
): string {
  const fromCommit = pickPrTitleFromCommits(commits);
  // Single commit → its subject describes the whole change, so prefer it.
  // Several commits → the newest subject is just the last turn, so prefer the
  // session goal (rawTitle), falling back to a commit subject only when empty.
  // An ID-like or placeholder card/session title names nothing; treat it as
  // absent so a real commit subject wins.
  const rawCandidate = (rawTitle ?? '').trim();
  const rawTrimmed = isLowSignalTitle(rawCandidate) ? '' : rawCandidate;
  const multiCommit = (commits?.length ?? 0) > 1;
  const source = multiCommit
    ? rawTrimmed || fromCommit || rawCandidate
    : (fromCommit ?? (rawTrimmed || rawCandidate));
  const normalized = (source ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Untitled change';

  // Strip trailing punctuation/whitespace (GitHub convention: no period).
  let t = normalized.replace(/[.!?:;,\s]+$/, '');

  // Sentence-case the first letter if it's a lowercase ASCII letter. Leave
  // existing capitalization alone for acronyms / scoped prefixes like `Fix:`,
  // and preserve lowercase Conventional Commits prefixes (feat:, fix:,
  // chore:, docs:, refactor:, test:, build:, ci:, perf:, style:, revert:)
  // since the spec — and most repos following it — expect lowercase.
  const CONVENTIONAL_COMMIT =
    /^(feat|fix|chore|docs|refactor|test|build|ci|perf|style|revert)(\(.+?\))?!?:\s/i;
  if (/^[a-z]/.test(t) && !CONVENTIONAL_COMMIT.test(t)) {
    t = t.charAt(0).toUpperCase() + t.slice(1);
  }

  const MAX = 70;
  if (t.length <= MAX) return t;

  // Truncate at the last word boundary within the limit, falling back to a
  // hard clip only when the first "word" exceeds MAX.
  const clipped = t.substring(0, MAX - 1);
  const lastSpace = clipped.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(MAX * 0.6) ? clipped.substring(0, lastSpace) : clipped;
  return cut.replace(/[.!?:;,\s]+$/, '') + '…';
}

export interface PrBodyInput {
  card?: KanbanCardRow;
  agentName: string;
  /**
   * Commits on the branch, newest first.
   *
   * - Legacy `string[]` form (subjects only): preserved for back-compat with
   *   tests and callers that don't have bodies.
   * - `CommitInfo[]` form: subject + optional body. When a body is present,
   *   `buildPrBody` will use it in the Summary (single-commit branches) and
   *   render it as indented detail under each bullet (multi-commit
   *   branches). Generic-commit filtering still operates on subjects only.
   */
  commits?: ReadonlyArray<string | CommitInfo>;
  diffStat?: string;
}

/**
 * Render a clean, readable PR body:
 *
 *   ## Summary
 *   <commit subject(s) when present — describes what was DONE>
 *   <else card description — describes what was ASKED>
 *   <else "Task completed by <agent>.">
 *
 *   ## Commits   (only when >1 commit — one commit is already the summary)
 *   - commit subject
 *   - ...
 *
 *   ## Original task   (only when commits drove the summary AND a card description exists)
 *   <card description, indented as a quote>
 *
 *   ## Files changed   (only when a diffstat is available)
 *   ```
 *   path/to/file | 12 ++++------
 *   ...
 *   ```
 *
 *   ---
 *   Agent: **dev** · Priority: `medium` · Labels: `bug`, `p1`
 *
 *   _Automated PR from Agent Hub · kanban card card-abc123_
 *
 * Empty priority/labels are omitted rather than rendered as dangling headers.
 */
export function buildPrBody(input: PrBodyInput): string {
  const { card, agentName, commits, diffStat } = input;
  const sections: string[] = [];

  // Summary — prefer the agent's commit subject(s) over the card description.
  // Commit subjects describe what was *done*; card descriptions describe what
  // was *asked* — and the card description is preserved below as origin
  // context. Falls back to the card description, then to a generic marker.
  //
  // When a commit *body* is present (CommitInfo form), single-commit PRs use
  // the body as the Summary — that's where the agent's "why" usually lives,
  // while the subject often duplicates the title. Empty bodies fall back to
  // the subject so the legacy subject-only path is unchanged.
  const commitList = normalizeCommitInputs(commits);
  const cardDescription = redactCardDescriptionForGit(card?.description);
  const cardTitle = card?.title?.trim() || '';
  // Tracks whether the Summary lede came from a commit (vs the card). When the
  // card already drove the Summary we must NOT repeat it under ## Original task.
  let summaryFromCommit = commitList.length > 0;
  let summary: string;
  if (commitList.length === 1) {
    const only = commitList[0];
    summary = only.body ? `${only.subject}\n\n${only.body}` : only.subject;
  } else if (commitList.length > 1) {
    // For multi-commit branches the bulleted ## Commits section below renders
    // the full list. The newest commit (newest-first) only describes the last
    // turn, so the Summary lede should describe the PR as a whole — use the
    // session goal (card description / title), not the latest commit subject.
    if (cardDescription || cardTitle) {
      summary = cardDescription || cardTitle;
      summaryFromCommit = false;
    } else {
      summary = pickPrTitleFromCommits(commitList) ?? commitList[0].subject;
    }
  } else if (cardDescription) {
    summary = cardDescription;
    summaryFromCommit = false;
  } else {
    summary = `Task completed by ${agentName}.`;
  }
  sections.push('## Summary');
  sections.push(summary);

  // Commits — only list when there's more than one, otherwise the single
  // commit subject + body is already the summary and listing it is noise.
  // Each bullet renders the subject; if the commit has a body we render it
  // as indented detail (4-space indent so GitHub keeps the bullet's hanging
  // alignment) capped at a few lines per commit so squash-style merges with
  // long bodies don't blow up the PR description.
  if (commitList.length > 1) {
    sections.push('');
    sections.push('## Commits');
    const MAX_COMMITS = 20;
    const MAX_BODY_LINES_PER_COMMIT = 10;
    const shown = commitList.slice(0, MAX_COMMITS);
    for (const c of shown) {
      sections.push(`- ${c.subject}`);
      if (c.body) {
        const lines = c.body.split('\n');
        const truncated = lines.length > MAX_BODY_LINES_PER_COMMIT;
        const rendered = truncated
          ? [...lines.slice(0, MAX_BODY_LINES_PER_COMMIT - 1), '…'].join('\n')
          : c.body;
        // Prefix each body line with 4 spaces so it renders as indented
        // continuation under the bullet on GitHub.
        sections.push(
          rendered
            .split('\n')
            .map((line) => `    ${line}`)
            .join('\n'),
        );
      }
    }
    if (commitList.length > MAX_COMMITS) {
      sections.push(`- …and ${commitList.length - MAX_COMMITS} more`);
    }
  }

  // Original task — preserve the card description (problem statement) as
  // origin context, but only when a commit drove the Summary above. When the
  // card description already IS the Summary (multi-commit goal-first lede, or
  // the no-commit fallback) repeating it here would be redundant.
  if (summaryFromCommit && cardDescription) {
    sections.push('');
    sections.push('## Original task');
    sections.push(cardDescription);
  }

  // Files changed — render the git diff --stat output verbatim in a code
  // block, capped so huge refactors don't blow up the PR body.
  const statTrimmed = (diffStat ?? '').trim();
  if (statTrimmed) {
    sections.push('');
    sections.push('## Files changed');
    sections.push('```');
    const statLines = statTrimmed.split('\n');
    const MAX_FILE_LINES = 20;
    const rendered =
      statLines.length > MAX_FILE_LINES
        ? [
            ...statLines.slice(0, MAX_FILE_LINES - 1),
            `…and ${statLines.length - (MAX_FILE_LINES - 1)} more`,
          ].join('\n')
        : statLines.join('\n');
    sections.push(rendered);
    sections.push('```');
  }

  // Metadata footer — single-line, fields omitted when empty.
  const meta: string[] = [`Agent: **${agentName}**`];
  if (card?.priority) meta.push(`Priority: \`${card.priority}\``);
  if (card?.labels) {
    const labels = card.labels
      .split(',')
      .map((l) => l.trim())
      .filter(Boolean);
    if (labels.length) {
      meta.push(`Labels: ${labels.map((l) => `\`${l}\``).join(', ')}`);
    }
  }

  sections.push('');
  sections.push('---');
  sections.push(meta.join(' · '));
  sections.push('');
  sections.push(
    card
      ? `_Automated PR from Agent Hub · kanban card ${card.id}_`
      : '_Automated PR from Agent Hub_',
  );

  return sections.join('\n');
}

// Auto-commit & PR on agent completion

/**
 * Move a card to the Review column and persist the PR URL on it.
 *
 * NOTE: This used to also dispatch the lead-review pipeline. As of the unified
 * reviewer refactor, PR review fires from the GitHub webhook on
 * `pull_request.opened` / `pull_request.synchronize`, so this function is now
 * purely a UI/state update — the dedicated Reviewer agent will be dispatched
 * by the webhook handler when GitHub announces the new PR/push.
 */
function moveCardToReview(card: KanbanCardRow, project: Project, prUrl: string | null): void {
  const d = getDeps();
  if (prUrl) {
    try {
      d.stmts.setCardPrUrl.run(prUrl, card.id);
    } catch (_e: unknown) {
      /* non-critical */
    }
  }

  const board = d.stmts.getKanbanBoard?.get(project.id) as { id: string } | undefined;
  if (board) {
    const cols = d.stmts.getKanbanColumns.all(board.id) as Array<{ id: string; name: string }>;
    const reviewCol = cols.find((c) => c.name.toLowerCase() === 'review');
    if (reviewCol) {
      d.stmts.moveKanbanCard.run(reviewCol.id, 0, card.id);
      d.broadcast({ type: 'kanban_update', projectId: project.id });
      console.log(`[auto-commit] Card "${card.title}" moved to Review`);
    }
  }
}

// Build card description from session context

export function buildCardDescription(messages: MessageRow[], diffStat: string): string {
  const lines: string[] = [];

  // Extract the first user message as the task/problem statement
  const firstUserMsg = messages.find((m) => m.role === 'user');
  if (firstUserMsg) {
    const taskText = firstUserMsg.content.trim();
    // Truncate long messages to a reasonable summary length
    const maxLen = 500;
    const truncated = taskText.length > maxLen ? taskText.substring(0, maxLen) + '...' : taskText;
    lines.push('### Task');
    lines.push(truncated);
  }

  // Add a "Changes" section from git diff --stat
  if (diffStat.trim()) {
    lines.push('');
    lines.push('### Changes');
    lines.push('```');
    // Limit to first 20 lines of diff stat to keep it concise
    const statLines = diffStat.trim().split('\n');
    const trimmedStat =
      statLines.length > 20
        ? [...statLines.slice(0, 19), `... and ${statLines.length - 19} more files`].join('\n')
        : statLines.join('\n');
    lines.push(trimmedStat);
    lines.push('```');
  }

  return lines.join('\n');
}

// Worktree change detection

export interface WorktreeChanges {
  hasUncommitted: boolean;
  hasUnpushed: boolean;
  branch: string;
  /** Current worktree HEAD SHA — used to invalidate stale Finalize phase
   * done-states ("Tested" / "Reviewed") once new commits land. */
  headSha: string;
  /** Raw `git status --porcelain` (trimmed). Empty when the tree is clean. */
  porcelain: string;
}

/**
 * Detect uncommitted / unpushed work in a session worktree.
 *
 * Takes a {@link SessionWorktreeIo} rather than a path because under an
 * `env-owned` env the worktree lives inside the session's microVM: the host
 * directory is the boot-time seed, so host-side git would report a session
 * that has been committing all day as clean. Callers holding only a host path
 * (a project checkout, say) can wrap it in `new HostWorktreeIo(cwd)`.
 */
export async function checkWorktreeChanges(io: SessionWorktreeIo): Promise<WorktreeChanges> {
  const status = await io.git(['status', '--porcelain'], { throwOnNonZero: true });
  const porcelain = status.stdout.trim();
  const hasUncommitted = !!porcelain;

  let hasUnpushed = false;
  const upstreamLog = await io.git(['log', '@{upstream}..HEAD', '--oneline']);
  const hasUpstream = upstreamLog.exitCode === 0;
  if (hasUpstream) {
    hasUnpushed = !!upstreamLog.stdout.trim();
  } else {
    // No upstream configured for this branch — fall back to default-branch
    // comparison so a fresh, never-pushed branch with local commits still
    // surfaces the "Create PR" banner.
    const defaultBranch = await resolveDefaultBranchIn(io);
    if (defaultBranch) {
      // Try both the local ref and the remote-tracking ref. Prefer
      // `origin/<default>` when available because the local default branch
      // may be stale or absent in a linked worktree.
      for (const ref of [`origin/${defaultBranch}`, defaultBranch]) {
        const log = await io.git(['log', `${ref}..HEAD`, '--oneline']);
        if (log.exitCode !== 0) continue; // ref not available — try next candidate
        hasUnpushed = !!log.stdout.trim();
        break;
      }
    }
  }

  const branchOut = await io.git(['rev-parse', '--abbrev-ref', 'HEAD'], { throwOnNonZero: true });

  // Brand-new branch with no commits yet — leave headSha empty.
  const headOut = await io.git(['rev-parse', 'HEAD']);
  const headSha = headOut.exitCode === 0 ? headOut.stdout.trim() : '';

  return {
    hasUncommitted,
    hasUnpushed,
    branch: branchOut.stdout.trim(),
    headSha,
    porcelain,
  };
}

// Core commit + PR + review pipeline

/**
 * Fire-and-forget enable of GitHub's native auto-merge on a PR.
 *
 * Resolves the auto-merge decision via `resolveShouldAutoMerge` (per-PR
 * override wins; otherwise the project's `githubWorkflow.autoMerge`).
 *
 * Failures here NEVER bubble up — they must not block PR creation:
 *   - Repo doesn't have "Allow auto-merge" enabled → logged, PR still succeeds
 *   - PR requirements not met → logged warning, PR still succeeds
 *   - Any other failure → logged, doesn't cascade
 */
/** Result of `commitPushAndCreatePR` — discriminated union for logging + API errors. */
export type CommitPushPrResult =
  | { ok: true; prUrl: string }
  | { ok: false; error: string; code: CommitPushPrFailureCode; branch?: string };

export type CommitPushPrFailureCode =
  | 'nothing_to_publish'
  | 'commit_failed'
  | 'push_failed'
  | 'no_diff_vs_base'
  | 'pr_failed'
  | 'rebase_conflict';

function humanizeCommitPrFailure(r: Extract<CommitPushPrResult, { ok: false }>): string {
  switch (r.code) {
    case 'nothing_to_publish':
      return 'Nothing to publish: the worktree is clean and no open pull request was found for this branch.';
    case 'push_failed':
      return `Git push failed: ${r.error}`;
    case 'pr_failed':
      return `Could not open a pull request: ${r.error}`;
    case 'commit_failed':
      return `Git commit failed: ${r.error}`;
    case 'no_diff_vs_base':
      return `No pull request opened: ${r.error}`;
    case 'rebase_conflict':
      return `Pre-push rebase failed: the base branch has conflicting changes. Resolve the conflicts (\`git fetch origin && git rebase origin/<base>\`) and retry — the push was skipped to avoid opening a conflicting PR.`;
    default:
      return r.error;
  }
}

async function enableAutoMergeIfNeeded(
  prUrl: string,
  project: Project,
  override: boolean | undefined,
  cwd: string,
  githubToken?: string | null,
): Promise<void> {
  if (!resolveShouldAutoMerge(override, project.githubWorkflow)) return;
  try {
    const outcome = await mergeOrEnableGithubAutoMerge(prUrl, (args) =>
      runGh(args, cwd, 15000, githubToken),
    );
    console.log(`[auto-merge] ${outcome.note}`);
    if (outcome.merged) {
      const d = getDeps();
      const match = prUrl.match(/\/pulls?\/(\d+)/);
      const prNumber = match ? Number.parseInt(match[1], 10) : undefined;
      handleGithubCardOnMerge(
        { stmts: d.stmts, broadcast: d.broadcast },
        {
          projectId: project.id,
          prUrl,
          prNumber,
          mergedBy: 'auto-merge',
          mergeMethod: 'squash',
        },
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[auto-merge] ${msg}`);
  }
}

/**
 * If we adopt an existing PR for a branch but the operator requested a
 * specific base (via `card.pr_base_branch` or `epic.pr_base_branch`),
 * retarget the PR via `gh pr edit --base <branch>` so adoption never
 * silently inherits the wrong base.
 *
 * Closes the gap where the agent (against the chat.ts prompt) ran
 * `gh pr create` directly with no `--base` BEFORE the server's auto-PR
 * fired — the server would then find the existing PR and rubber-stamp it
 * onto whatever default branch `gh` picked.
 *
 * Failures are logged + commented but never block card progression — the
 * worst case is the operator sees the warning and runs `gh pr edit` by
 * hand. Returns true when the retarget actually changed the PR.
 */
async function retargetExistingPrIfNeeded(
  existingPrUrl: string,
  resolvedBaseBranch: string | null,
  card: KanbanCardRow | undefined,
  project: Project,
  cwd: string,
  githubToken: string | null | undefined,
): Promise<boolean> {
  if (!resolvedBaseBranch) return false;
  const d = getDeps();
  let currentBase: string;
  try {
    const { stdout } = await runGh(
      ['pr', 'view', existingPrUrl, '--json', 'baseRefName', '--jq', '.baseRefName'],
      cwd,
      15000,
      githubToken,
    );
    currentBase = stdout.trim();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[auto-commit] PR base check failed for ${existingPrUrl}; leaving base unchanged: ${msg}`,
    );
    return false;
  }
  if (!currentBase || currentBase === resolvedBaseBranch) return false;

  try {
    await runGh(
      ['pr', 'edit', existingPrUrl, '--base', resolvedBaseBranch],
      cwd,
      15000,
      githubToken,
    );
    console.log(
      `[auto-commit] Retargeted PR ${existingPrUrl}: base ${currentBase} → ${resolvedBaseBranch}`,
    );
    if (card) {
      try {
        d.stmts.createKanbanCardComment.run(
          crypto.randomUUID(),
          card.id,
          'Agent Hub',
          `Retargeted PR base from **${currentBase}** → **${resolvedBaseBranch}** to match this card's configured override.`,
        );
        d.broadcast({ type: 'kanban_update', projectId: project.id });
      } catch (commentErr: unknown) {
        const msg = commentErr instanceof Error ? commentErr.message : String(commentErr);
        console.warn(`[auto-commit] Failed to post retarget comment: ${msg}`);
      }
    }
    return true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[auto-commit] gh pr edit failed for ${existingPrUrl} (${currentBase} → ${resolvedBaseBranch}): ${msg}`,
    );
    if (card) {
      try {
        d.stmts.createKanbanCardComment.run(
          crypto.randomUUID(),
          card.id,
          'Agent Hub',
          `⚠️ Tried to retarget this PR's base from **${currentBase}** → **${resolvedBaseBranch}** but \`gh pr edit\` failed: ${msg}. Run \`gh pr edit ${existingPrUrl} --base ${resolvedBaseBranch}\` manually if needed.`,
        );
        d.broadcast({ type: 'kanban_update', projectId: project.id });
      } catch (commentErr: unknown) {
        const cmsg = commentErr instanceof Error ? commentErr.message : String(commentErr);
        console.warn(`[auto-commit] Failed to post retarget-failure comment: ${cmsg}`);
      }
    }
    return false;
  }
}

function sessionInstallCommand(project: Project): string | null {
  const install = (project as Project & { commands?: { install?: string } }).commands?.install;
  return typeof install === 'string' ? install : null;
}

/**
 * Commit the session's dirty tree where that tree actually is.
 *
 * Only reached for `env-owned` sessions. Everything downstream of the commit
 * — rebase, push, PR — works on committed history and `origin`, so it can run
 * against a host checkout; this step cannot, because the edits and the
 * project's toolchain exist only inside the guest.
 *
 * Dependency install is skipped rather than ported: the host version symlinks
 * `node_modules` from the project checkout into the session clone, which is a
 * host-filesystem trick with no meaning across the VM boundary. A microVM
 * session provisions its own dependencies when the env starts.
 */
async function commitDirtyTreeInSessionEnv(args: {
  io: SessionWorktreeIo;
  project: Project;
  message: string;
  prLog: (text: string) => void;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { io, project, message, prLog } = args;

  const identity = await io.git(['config', 'user.name']);
  if (identity.exitCode !== 0) {
    await io.git(['config', 'user.name', 'Agent Hub']);
    await io.git(['config', 'user.email', 'agent@agent-hub.com']);
  }

  prLog('$ git add -A\n');
  const staged = await io.git(['add', '-A']);
  if (staged.exitCode !== 0) {
    return { ok: false, error: staged.stderr.trim() || 'git add -A failed in the session env' };
  }

  try {
    await runProjectPreCommitCommands(project, guestCheckCommandTarget(io), prLog);
  } catch (preErr: unknown) {
    return { ok: false, error: preErr instanceof Error ? preErr.message : String(preErr) };
  }

  // Pre-commit commands may have rewritten the tree; re-stage as the host path does.
  prLog('$ git add -A\n');
  const restaged = await io.git(['add', '-A']);
  if (restaged.exitCode !== 0) {
    return { ok: false, error: restaged.stderr.trim() || 'git add -A failed in the session env' };
  }

  prLog('$ git commit\n');
  const committed = await io.git(['commit', '-m', message]);
  if (committed.stdout) prLog(committed.stdout);
  if (committed.exitCode !== 0) {
    return {
      ok: false,
      error: committed.stderr.trim() || committed.stdout.trim() || 'git commit failed',
    };
  }
  return { ok: true };
}

/**
 * Publish a session's work, from wherever that work lives.
 *
 * A `host-shared` session goes straight through — the directory it was handed
 * is the one holding the code. An `env-owned` (microVM) session does not: the
 * path on this filesystem is the seed the guest was built from, frozen at boot.
 * Publishing from it produced the quietest possible failure — a clean tree, so
 * "nothing to publish", on a session that had been committing all day.
 *
 * So for those we commit inside the guest first, then stage the resulting
 * history on the host and let the rest of the pipeline run unchanged against a
 * real checkout with a real `origin`. Afterwards the session is moved onto
 * whatever was pushed, so the guest and the remote agree.
 */
async function commitPushAndCreatePR(
  sessionId: string,
  agentId: string,
  project: Project,
  agent: Agent,
  effectiveCwd: string,
  card: KanbanCardRow | undefined,
  options?: { autoMergeOverride?: boolean },
): Promise<CommitPushPrResult> {
  const io = await sessionWorktreeIoFor(sessionId, effectiveCwd);
  if (io.sharing === 'host-shared') {
    return publishFromCheckout(sessionId, agentId, project, agent, effectiveCwd, card, options);
  }

  const d = getDeps();
  const prLog = (text: string) => d.broadcast({ type: 'create_pr_log', sessionId, text });

  const changes = await checkWorktreeChanges(io);
  if (changes.hasUncommitted) {
    const session = d.stmts.getSession?.get(sessionId) as { name?: string } | undefined;
    const title = (card?.title ?? session?.name ?? '').trim() || 'Agent task completion';
    const body = [
      card?.description ? `\n${redactCardDescriptionForGit(card.description)}` : null,
      `\nAgent: ${agent.name}`,
      card?.priority ? `Priority: ${card.priority}` : null,
      `\nCo-Authored-By: ${agent.name} <noreply@anthropic.com>`,
    ]
      .filter((line): line is string => line != null)
      .join('\n');

    const committed = await commitDirtyTreeInSessionEnv({
      io,
      project,
      message: truncateForGitCommitMessage(`${title}\n${body}`),
      prLog,
    });
    if (!committed.ok) {
      console.error(`[auto-commit] Commit in session env failed: ${committed.error}`);
      return {
        ok: false,
        error: committed.error,
        code: 'commit_failed',
        branch: changes.branch,
      };
    }
  }

  const source = await acquireFinalizeSource({
    runId: `autogit-${sessionId}-${Date.now()}`,
    sessionId,
    worktreePath: effectiveCwd,
    branch: changes.branch,
    io,
  });
  try {
    const result = await publishFromCheckout(
      sessionId,
      agentId,
      project,
      agent,
      source.path,
      card,
      options,
      // Judge the checkout we are publishing from. Resolving by session id
      // would answer from the guest, which is the same history but not the
      // thing whose push state we are about to act on.
      new HostWorktreeIo(source.path),
    );
    if (result.ok) {
      const synced = await source.syncBack(changes.branch);
      if (!synced.synced) {
        console.warn(
          `[auto-commit] Session ${sessionId} left on its own commits after push: ${synced.reason}`,
        );
      }
    }
    return result;
  } finally {
    await source.release();
  }
}

async function publishFromCheckout(
  sessionId: string,
  agentId: string,
  project: Project,
  agent: Agent,
  effectiveCwd: string,
  card: KanbanCardRow | undefined,
  options?: { autoMergeOverride?: boolean },
  /** Overrides how change state is read; set when publishing a staged checkout. */
  changesIo?: SessionWorktreeIo,
): Promise<CommitPushPrResult> {
  const d = getDeps();

  // Agent Hub-hosted projects (gitHost 'agenthub'): pushes go to the
  // Hub's bare repo and the PR is a native Hub PR — no GitHub token, no
  // `gh`. The commit/rebase/push machinery below is host-agnostic (it
  // all targets `origin`); only the PR-create step branches.
  const hosted = isAgentHubHosted(project) && hostedRepoExists(project.id);
  if (hosted) {
    // Worktrees created before hosting was enabled still have a GitHub
    // origin — repoint so THIS push lands on the Hub (the worktree
    // ensure path also heals, but "Create PR" can fire without it).
    await ensureOriginPointsAtHostedRepo(effectiveCwd, bareRepoPath(project.id));
  }

  // Resolve the session owner's GitHub token ONCE per invocation. Threaded
  // into every `git ls-remote` / `git push` / `gh` spawn so HTTPS probes,
  // pushes, and PR opens authenticate as the human owner of the repo.
  // Closes the "Authentication failed for 'https://github.com/<user>/repo.git/'"
  // failure mode for autonomous-dispatch sessions whose spawn env was deliberately
  // stripped of GitHub credentials. Skipped for Hub-hosted projects —
  // file-path remotes need no credential.
  const githubToken = hosted ? null : await resolveAutoGitGithubToken(sessionId, d.getConfig());

  // PR base-branch override (hoisted)
  //
  // Cards may override the PR base via `card.pr_base_branch` (e.g. for
  // stacked PRs) or inherit one from their linked epic (`epic.pr_base_branch`,
  // the integration-branch design). Hoisted above the worktree-changes check
  // so it applies to all three adoption paths:
  //   1. clean worktree + existing PR (early return below)
  //   2. existing-PR pre-check before `gh pr create`
  //   3. fresh `gh pr create --base <branch>`
  // Without this, paths 1 and 2 would silently inherit whatever base the
  // pre-existing PR was opened with — including the repo default when an
  // agent ran `gh pr create` directly against the chat.ts prompt warning.
  let resolvedBaseBranch: string | null = null;
  let baseBranchFellBack = false;
  let baseBranchFallbackReason: string | null = null;
  let linkedEpic: KanbanEpicRow | undefined;
  if (card?.epic_id) {
    linkedEpic = d.stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined;
  }
  const sessionForBase = d.stmts.getSession?.get?.(sessionId) as SessionRow | undefined;
  const requestedBaseRaw = effectiveSessionPrBaseBranch(sessionForBase, card, linkedEpic);
  const requestedBase = requestedBaseRaw?.trim();
  // Defensive re-validation of the persisted value before we hand it to
  // `gh`. The PUT route already enforces this regex, but we don't want a
  // hand-edited DB row to escape into a spawned argv.
  const isSafeBranch = (s: string) => /^[A-Za-z0-9._/-]+$/.test(s);

  if (requestedBase && isSafeBranch(requestedBase)) {
    try {
      const { stdout: lsOut } = await execFileAsync(
        'git',
        ['ls-remote', '--heads', 'origin', requestedBase],
        {
          cwd: effectiveCwd,
          timeout: 10_000,
          env: autoGitChildEnv(githubToken),
        },
      );
      if (lsOut.trim()) {
        resolvedBaseBranch = requestedBase;
      } else {
        baseBranchFellBack = true;
        baseBranchFallbackReason = `branch "${requestedBase}" no longer exists on origin`;
      }
    } catch (err: unknown) {
      baseBranchFellBack = true;
      baseBranchFallbackReason = `branch lookup failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
  } else if (requestedBase && !isSafeBranch(requestedBase)) {
    baseBranchFellBack = true;
    baseBranchFallbackReason = `persisted base branch "${requestedBase}" failed validation; ignored`;
  }

  if (baseBranchFellBack && card) {
    const defaultBranch = (await resolveDefaultBranch(effectiveCwd)) ?? '(repo default)';
    const note = `Configured PR base branch override was not used — falling back to **${defaultBranch}**. Reason: ${baseBranchFallbackReason}.`;
    try {
      d.stmts.createKanbanCardComment.run(crypto.randomUUID(), card.id, 'Agent Hub', note);
      d.broadcast({ type: 'kanban_update', projectId: project.id });
    } catch (commentErr: unknown) {
      const msg = commentErr instanceof Error ? commentErr.message : String(commentErr);
      console.warn(`[auto-commit] Failed to post base-branch fallback comment: ${msg}`);
    }
    console.warn(
      `[auto-commit] PR base branch override ignored for card ${card.id}: ${baseBranchFallbackReason}`,
    );
  }

  const changes = await checkWorktreeChanges(
    changesIo ?? (await sessionWorktreeIoFor(sessionId, effectiveCwd)),
  );

  if (!changes.hasUncommitted && !changes.hasUnpushed) {
    console.log(
      `[auto-commit] Session ${sessionId} — skipping commit/push (no changes)${card ? ` [card: "${card.title}"]` : ''}`,
    );
    if (hosted) {
      // Native equivalent of the `gh pr view` lookup below: an open Hub
      // PR for this branch means "already published" — surface it.
      const open = d.stmts.getOpenPullRequestByHeadBranch.get(project.id, changes.branch) as
        | PullRequestRow
        | undefined;
      if (open) {
        const prUrl = buildNativePrUrl(project.id, open.number);
        console.log(`[auto-commit] Found existing open Hub PR: ${prUrl} — moving card to Review`);
        if (card) moveCardToReview(card, project, prUrl);
        return { ok: true, prUrl };
      }
      return {
        ok: false,
        error: 'No local changes to publish and no open pull request for this branch.',
        code: 'nothing_to_publish',
      };
    }
    try {
      const { stdout: prOut } = await runGh(
        ['pr', 'view', '--json', 'url,state', '--jq', 'select(.state == "OPEN") | .url'],
        effectiveCwd,
        15000,
        githubToken,
      );
      const existingPrUrl = prOut.trim();
      if (existingPrUrl) {
        console.log(
          `[auto-commit] Found existing open PR: ${existingPrUrl} — moving card to Review`,
        );
        await retargetExistingPrIfNeeded(
          existingPrUrl,
          resolvedBaseBranch,
          card,
          project,
          effectiveCwd,
          githubToken,
        );
        if (card) moveCardToReview(card, project, existingPrUrl);
        // Re-apply auto-merge intent in case the user flipped the toggle ON
        // and re-clicked "Create PR" against a branch with no new changes.
        // Idempotent on GitHub's side if already enabled.
        enableAutoMergeIfNeeded(
          existingPrUrl,
          project,
          options?.autoMergeOverride,
          effectiveCwd,
          githubToken,
        ).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[auto-merge] Unexpected error enabling auto-merge: ${msg}`);
        });
        return { ok: true, prUrl: existingPrUrl };
      }
    } catch {
      // No open PR for this branch
    }
    return {
      ok: false,
      error: 'No local changes to publish and no open pull request for this branch.',
      code: 'nothing_to_publish',
    };
  }

  console.log(
    `[auto-commit] Session ${sessionId} — uncommitted: ${changes.hasUncommitted}, unpushed: ${changes.hasUnpushed}`,
  );

  let prLogStarted = false;
  const prLog = (text: string) => {
    prLogStarted = true;
    d.broadcast({ type: 'create_pr_log', sessionId, text });
  };

  try {
    prLog(hosted ? '## Publishing to Agent Hub\n' : '## Publishing to GitHub\n');

    const session = d.stmts.getSession?.get(sessionId) as { name?: string } | undefined;
    const rawTitle = (card?.title ?? session?.name ?? '').trim();
    const commitTitle = rawTitle || 'Agent task completion';

    if (changes.hasUncommitted) {
      try {
        await ensureSessionWorktreeDependenciesInstalled(
          project.cwd,
          effectiveCwd,
          sessionInstallCommand(project),
        );
      } catch (installErr: unknown) {
        const msg = installErr instanceof Error ? installErr.message : String(installErr);
        console.error(`[auto-commit] Dependency install failed: ${msg}`);
        return { ok: false, error: msg, code: 'commit_failed', branch: changes.branch };
      }
      // Ensure git identity is configured (may be missing in shallow clones)
      try {
        await execAsync('git config user.name', { cwd: effectiveCwd });
      } catch {
        // Try to copy from the project's main repo, or fall back to defaults
        try {
          const { stdout: name } = await execAsync('git config user.name', { cwd: project.cwd });
          const { stdout: email } = await execAsync('git config user.email', { cwd: project.cwd });
          if (name.trim())
            await execAsync(`git config user.name ${JSON.stringify(name.trim())}`, {
              cwd: effectiveCwd,
            });
          if (email.trim())
            await execAsync(`git config user.email ${JSON.stringify(email.trim())}`, {
              cwd: effectiveCwd,
            });
        } catch {
          await execAsync('git config user.name "Agent Hub"', { cwd: effectiveCwd });
          await execAsync('git config user.email "agent@agent-hub.com"', { cwd: effectiveCwd });
        }
      }

      const commitBody = [
        card?.description ? `\n${redactCardDescriptionForGit(card.description)}` : null,
        `\nAgent: ${agent.name}`,
        card?.priority ? `Priority: ${card.priority}` : null,
        `\nCo-Authored-By: ${agent.name} <noreply@anthropic.com>`,
      ]
        .filter((line): line is string => line != null)
        .join('\n');

      prLog('$ git add -A\n');
      await execAsync('git add -A', { cwd: effectiveCwd });
      try {
        await runProjectPreCommitCommands(project, hostCheckCommandTarget(effectiveCwd), prLog);
      } catch (preErr: unknown) {
        const msg = preErr instanceof Error ? preErr.message : String(preErr);
        console.error(`[auto-commit] Pre-commit failed: ${msg}`);
        return { ok: false, error: msg, code: 'commit_failed', branch: changes.branch };
      }
      // Pre-commit commands may run formatters / fixers that write the tree; re-stage
      // so those edits are included in the commit (matches typical hook UX).
      prLog('$ git add -A\n');
      await execAsync('git add -A', { cwd: effectiveCwd });
      const fullMessage = truncateForGitCommitMessage(`${commitTitle}\n${commitBody}`);
      prLog('$ git commit\n');
      let commitResult: { code: number | null; stdout: string; stderr: string };
      try {
        commitResult = await spawnProcessStreaming('git', ['commit', '-m', fullMessage], {
          cwd: effectiveCwd,
          timeoutMs: PRECOMMIT_CMD_TIMEOUT_MS,
          onChunk: prLog,
          githubToken,
        });
      } catch (spawnErr: unknown) {
        const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
        console.error(`[auto-commit] Commit failed: ${msg}`);
        return { ok: false, error: msg, code: 'commit_failed', branch: changes.branch };
      }
      if (commitResult.code !== 0) {
        const msg = formatSpawnFailure('git', commitResult);
        console.error(`[auto-commit] Commit failed: ${msg}`);
        return { ok: false, error: msg, code: 'commit_failed', branch: changes.branch };
      }
      console.log(`[auto-commit] Committed: ${commitTitle}`);
    } else {
      console.log(`[auto-commit] Agent already committed — skipping commit, will push + PR`);
    }

    // Pre-push rebase
    // Fold any commits that have landed on the base branch since this
    // session forked. Catches conflicts now instead of after the PR opens,
    // back when the agent / user can still do something about it (the
    // session may still be alive; the worktree is local; abort is cheap).
    // The tree is clean at this point — we just committed (or the agent
    // committed earlier and we're only re-pushing).
    const rebaseTarget = resolvedBaseBranch ?? (await resolveDefaultBranch(effectiveCwd)) ?? null;
    let rebaseRewroteHistory = false;
    // The authoritative origin SHA for `changes.branch`, captured fresh by
    // `rebaseOntoBase` via `ls-remote`. Used below to pin
    // `--force-with-lease=<branch>:<sha>` so the lease check does not depend
    // on the local `refs/remotes/origin/<branch>` cache. Without this,
    // a parallel push by any other worker (reviewer agent, second Hub
    // session, human pushing from a laptop, autonomous worker on a sibling
    // worktree) trips the lease as `! [rejected] <branch> -> <branch>
    // (stale info)` and the session bails. See wiki page
    // `troubleshooting-auto-commit-push-rejected-remote-branch-ahead`.
    let expectedRemoteSha: string | null = null;
    if (rebaseTarget) {
      const rebaseOutcome = await rebaseOntoBase({
        cwd: effectiveCwd,
        baseBranch: rebaseTarget,
        featureBranch: changes.branch,
        env: autoGitChildEnv(githubToken),
        prLog,
      });
      if (rebaseOutcome.kind === 'conflict') {
        const headline = `Pre-push rebase onto \`origin/${rebaseTarget}\` hit conflicts; the push was skipped to avoid opening a conflicting PR.`;
        prLog(`\n${headline}\n`);
        // Post a card comment so the next session (resolve-PR auto-dispatch,
        // a polling sweep, or a human) has actionable context.
        if (card) {
          try {
            const trimmedDetail = rebaseOutcome.detail.slice(0, 2000);
            d.stmts.createKanbanCardComment.run(
              crypto.randomUUID(),
              card.id,
              'Agent Hub (pre-push rebase)',
              `${headline}\n\nResolve the conflicts manually and retry:\n\n\`\`\`\ngit fetch origin\ngit rebase origin/${rebaseTarget}\n\`\`\`\n\nGit output:\n\n\`\`\`\n${trimmedDetail}\n\`\`\``,
            );
            d.broadcast({ type: 'kanban_update', projectId: project.id });
          } catch (commentErr: unknown) {
            const cmsg = commentErr instanceof Error ? commentErr.message : String(commentErr);
            console.warn(`[auto-commit] Failed to post pre-push rebase comment: ${cmsg}`);
          }
        }
        return {
          ok: false,
          error: headline,
          code: 'rebase_conflict',
          branch: changes.branch,
        };
      }
      if (rebaseOutcome.kind === 'rebased') {
        rebaseRewroteHistory = true;
        expectedRemoteSha = rebaseOutcome.expectedRemoteSha ?? null;
        console.log(
          `[auto-commit] Pre-push rebased onto origin/${rebaseTarget} (${rebaseOutcome.commitsBehind} commit(s))`,
        );
      }
      // 'noop' and 'skipped' fall through to a plain push (no `--force`, no
      // lease). A non-fast-forward update on origin will be rejected by the
      // server, which is the correct failure for those cases — the lease is
      // only meaningful when we'd otherwise force-overwrite the remote tip.
      // `rebaseOutcome.expectedRemoteSha` IS still populated on those
      // branches (see `pre-push-rebase.ts`); we just don't need it here.
    }

    // Hosted projects MUST attribute the native PR to a real Hub user. Resolve
    // that attribution BEFORE the push side effect below: if it can't be
    // resolved (auth-enabled deployment, no session owner), fail here rather
    // than after creating/updating the remote branch — otherwise we'd strand a
    // dangling pushed branch that can never receive a PR.
    let hostedAuthorUserId: string | null = null;
    if (hosted) {
      try {
        hostedAuthorUserId = resolveNativePrAuthorUserId({ sessionId });
      } catch {
        return {
          ok: false,
          error: 'Cannot create pull request: session has no attributed Hub user.',
          code: 'pr_failed',
          branch: changes.branch,
        };
      }
    }

    const pushArgs = buildPushArgs({
      branch: changes.branch,
      rebaseRewroteHistory,
      expectedRemoteSha,
    });
    prLog(`\n$ git ${pushArgs.join(' ')}\n`);
    let pushResult: { code: number | null; stdout: string; stderr: string };
    try {
      pushResult = await spawnProcessStreaming('git', pushArgs, {
        cwd: effectiveCwd,
        timeoutMs: 300_000,
        onChunk: prLog,
        githubToken,
      });
    } catch (pushErr: unknown) {
      const msg = pushErr instanceof Error ? pushErr.message : String(pushErr);
      console.error(`[auto-commit] Push failed: ${msg}`);
      return { ok: false, error: msg, code: 'push_failed', branch: changes.branch };
    }
    if (pushResult.code !== 0) {
      const msg = formatSpawnFailure('git', pushResult);
      console.error(`[auto-commit] Push failed: ${msg}`);
      return { ok: false, error: msg, code: 'push_failed', branch: changes.branch };
    }
    console.log(`[auto-commit] Pushed branch ${changes.branch}`);

    const config = d.getConfig();
    const reviewer =
      agent.reviewer ||
      ((project as Record<string, unknown>).defaultReviewer as string | undefined) ||
      config.defaultReviewer;
    const validReviewer = reviewer && /^[a-zA-Z0-9_-]+$/.test(reviewer) ? reviewer : null;
    if (reviewer && !validReviewer) {
      console.warn(
        `[auto-commit] Invalid reviewer username "${reviewer}" — creating PR without reviewer`,
      );
    }

    // Resolve the same base the PR is opened against, and let branch-facts
    // prefer `origin/<base>` over the worktree's clone-time local branch —
    // otherwise a rebase pulls other sessions' merged commits into this PR's
    // commit list and diff stat.
    const prFactsBase = resolvedBaseBranch ?? (await resolveDefaultBranch(effectiveCwd)) ?? 'main';
    const [commits, diffStat] = await Promise.all([
      collectPrCommits(effectiveCwd, prFactsBase, process.env),
      collectPrDiffStat(effectiveCwd, prFactsBase, process.env),
    ]);
    // Pass commits into buildPrTitle so the agent's actual commit subject(s)
    // win over the card / session title — see buildPrTitle JSDoc for why.
    // buildPrTitle only uses subjects; passing CommitInfo[] is fine since the
    // signature accepts both shapes.
    // A model title covers the whole change; it runs on the host key or, with
    // none, on the session owner's own engine login. buildPrTitle is the
    // fallback when neither produces a usable title.
    const llmSummary = await generateLlmPrSummary({
      cardTitle: rawTitle || null,
      cardDescription: redactCardDescriptionForGit(card?.description) || null,
      commits,
      diffStat,
      openaiApiKey: config.openaiApiKey ?? null,
      complete: createCliTitleCompleter(config, getSessionOwner(sessionId)),
    });
    const prTitle = llmSummary?.title || buildPrTitle(commitTitle, commits);
    const prBody = buildPrBody({
      card,
      agentName: agent.name,
      commits,
      diffStat,
    });

    const broadcastAndMove = async (prUrl: string) => {
      try {
        adoptShippedTitle({ stmts: d.stmts, broadcast: d.broadcast }, sessionId, prTitle);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[auto-commit] Failed to adopt PR title for session ${sessionId}: ${msg}`);
      }
      clearChangesReadyAndNotifyPrCreated({
        sessionId,
        agentId,
        stmts: d.stmts,
        broadcast: d.broadcast,
        prUrl,
        cardTitle: card?.title || commitTitle,
      });

      // Persist a permanent "PR created" marker in the chat timeline as a
      // system-role message. This gives the user a timestamped receipt of the
      // action (manual click OR auto-PR at session end). Failure here is
      // non-fatal — the PR still exists and the auto_pr_created broadcast fires
      // regardless.
      try {
        let commitSha = '';
        try {
          const { stdout: shaOut } = await execAsync('git rev-parse HEAD', {
            cwd: effectiveCwd,
            timeout: 5000,
          });
          commitSha = shaOut.trim().substring(0, 12);
        } catch {
          /* commit SHA is best-effort — the marker is still useful without it */
        }
        // /pull/N (GitHub) or /pulls/N (Agent Hub-native PR URLs).
        const prNumberMatch = prUrl.match(/\/pulls?\/(\d+)/);
        const prNumber = prNumberMatch ? parseInt(prNumberMatch[1], 10) : null;
        const msgId = crypto.randomUUID();
        const metadata = JSON.stringify({
          kind: 'pr_created',
          prUrl,
          prNumber,
          commitSha,
          commitTitle,
          cardId: card?.id ?? null,
          cardTitle: card?.title ?? null,
        });
        d.stmts.addMessage.run(
          msgId,
          sessionId,
          'system',
          'PR created from these changes',
          null,
          null,
          null,
          metadata,
          null,
          null,
          null,
        );
        const insertedMessage = (d.stmts.getMessageById?.get(msgId) as MessageRow | undefined) ?? {
          id: msgId,
          session_id: sessionId,
          role: 'system' as const,
          content: 'PR created from these changes',
          engine: null,
          model: null,
          attachments: null,
          metadata,
          created_at: new Date().toISOString(),
        };
        d.broadcast({ type: 'message_added', sessionId, message: insertedMessage });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[auto-commit] Failed to persist PR-created marker: ${msg}`);
      }

      // Reconciliation: ensure card has pr_url linked
      if (card && !card.pr_url) {
        try {
          d.stmts.setCardPrUrl.run(prUrl, card.id);
          console.log(`[auto-commit] Linked PR URL to card "${card.title}": ${prUrl}`);
        } catch (_e: unknown) {
          /* non-critical */
        }
      }

      // Move the card to Review for visibility. The Reviewer agent will be
      // dispatched by the GitHub webhook handler when the PR opens/syncs.
      if (card) moveCardToReview(card, project, prUrl);

      // Project + dashboard activity feeds (kanban Reviews panel, org dashboard).
      try {
        const prNumMatch = prUrl.match(/\/pulls?\/(\d+)/);
        const prNumber = prNumMatch ? parseInt(prNumMatch[1], 10) : null;
        const inserted = d.stmts.createPrCreationLog.run(
          crypto.randomUUID(),
          project.id,
          card?.id ?? null,
          sessionId,
          prUrl,
          prNumber,
          prTitle,
          agent.name || 'Agent',
        );
        if (inserted.changes > 0) {
          d.broadcast({ type: 'kanban_update', projectId: project.id });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[auto-commit] Failed to persist PR creation activity log: ${msg}`);
      }

      // Fire-and-forget: enable GitHub native auto-merge if the project or
      // per-PR override requests it. Failure here never blocks PR creation.
      // Hub-hosted PRs have no auto-merge equivalent (v1) — skip.
      if (!hosted) {
        enableAutoMergeIfNeeded(
          prUrl,
          project,
          options?.autoMergeOverride,
          effectiveCwd,
          githubToken,
        ).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[auto-merge] Unexpected error enabling auto-merge: ${msg}`);
        });
      }
    };

    // Agent Hub-hosted: create/reuse the native PR and stop
    // The push above already landed on the Hub's bare repo (origin was
    // healed at the top). PR creation is an in-process call — idempotent
    // on the open PR for this head branch, mirroring the `gh pr view`
    // pre-check the GitHub path does below.
    if (hosted) {
      const nativePr = d.nativePr;
      if (!nativePr) {
        return {
          ok: false,
          error: 'Agent Hub git hosting is enabled but the native PR service is not wired.',
          code: 'pr_failed',
          branch: changes.branch,
        };
      }
      let headSha = '';
      try {
        const { stdout: shaOut } = await execAsync('git rev-parse HEAD', {
          cwd: effectiveCwd,
          timeout: 5000,
        });
        headSha = shaOut.trim();
      } catch {
        /* head sha is metadata on the PR row; push already succeeded */
      }
      const baseBranch = resolvedBaseBranch ?? (await resolveDefaultBranch(effectiveCwd)) ?? 'main';
      // Attribution was resolved (and validated) before the push above; a
      // missing author would have failed there, never reaching PR creation.
      // This guard is defensive and keeps the type non-null for createOrGetOpenPr.
      if (hostedAuthorUserId == null) {
        return {
          ok: false,
          error: 'Cannot create pull request: session has no attributed Hub user.',
          code: 'pr_failed',
          branch: changes.branch,
        };
      }
      const authorUserId = hostedAuthorUserId;
      try {
        const { prUrl, created } = nativePr.createOrGetOpenPr({
          project,
          headBranch: changes.branch,
          baseBranch,
          headSha,
          title: prTitle,
          body: prBody,
          author: authorUserId,
        });
        prLog(`\n${created ? 'Created' : 'Updated'} Agent Hub pull request: ${prUrl}\n`);
        console.log(
          `[auto-commit] ${created ? 'Created' : 'Reused'} native PR ${prUrl} for branch ${changes.branch}`,
        );
        await broadcastAndMove(prUrl);
        return { ok: true, prUrl };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[auto-commit] Native PR creation failed: ${msg}`);
        return { ok: false, error: msg, code: 'pr_failed', branch: changes.branch };
      }
    }

    // Pre-check: existing open PR for this branch
    //
    // Resolve-comment / review-feedback flows push additional commits to
    // a PR branch that already has an open PR. Calling `gh pr create`
    // against a branch that already has an open PR returns a non-zero
    // exit which is then handled by the catch-block below — but only
    // when the gh error message includes the existing PR URL on stdout
    // or stderr. That format has drifted across `gh` versions and is
    // not contractual. Worse, when a fresh resolve session is spawned
    // on a NEW worktree branch, `gh pr create` SUCCEEDS and opens a
    // duplicate PR for the same logical change (one new PR per review
    // round). Pre-checking via `gh pr view --json url,state` is the
    // authoritative source of truth and removes both failure modes.
    //
    // `gh pr view <branch>` exits non-zero when the branch has no PR,
    // which we treat as "no existing PR — fall through to create".
    let existingPrForBranch: string | null = null;
    try {
      prLog('\n$ gh pr view (check for existing open PR) …\n');
      const { stdout: preCheckOut } = await runGhStreamed(
        [
          'pr',
          'view',
          changes.branch,
          '--json',
          'url,state',
          '--jq',
          'select(.state == "OPEN") | .url',
        ],
        effectiveCwd,
        15000,
        prLog,
        githubToken,
      );
      const url = preCheckOut.trim();
      if (url && /^https:\/\/github\.com\/[^\s]+\/pull\/\d+/.test(url)) {
        existingPrForBranch = url;
      }
    } catch {
      // No open PR for this branch — proceed with `gh pr create`.
    }

    if (existingPrForBranch) {
      console.log(
        `[auto-commit] Existing open PR for branch "${changes.branch}": ${existingPrForBranch} — pushing additional commits without opening a new PR`,
      );
      await retargetExistingPrIfNeeded(
        existingPrForBranch,
        resolvedBaseBranch,
        card,
        project,
        effectiveCwd,
        githubToken,
      );
      await broadcastAndMove(existingPrForBranch);
      return { ok: true, prUrl: existingPrForBranch };
    }

    // Empty-diff guard
    //
    // `checkWorktreeChanges` (line ~1545) only measures commits against the
    // branch's upstream or repo default branch. That misses the case where
    // `resolvedBaseBranch` is a feature / session / epic branch that already
    // contains every commit on the head branch — `gh pr create` would then
    // bounce off GitHub with `GraphQL: No commits between <head> and <base>`,
    // which the catch-block below surfaces as the noisy `pr_failed` code.
    //
    // Counted via `git rev-list --count <base-ref>..origin/<head>` AFTER the
    // push above, so both refs exist on `origin`. If we can't resolve a
    // base ref locally, fall through and let `gh` decide — preserve the
    // current loud-fail behavior rather than silently skip.
    const headRef = `origin/${changes.branch}`;
    let diffBaseRef: string | null = null;
    if (resolvedBaseBranch) {
      // Branch was already validated as existing on `origin` at the
      // `git ls-remote --heads origin <base>` check above. Make sure we have
      // it locally before diffing — `git fetch` is a no-op if up-to-date.
      try {
        await execFileAsync('git', ['fetch', '--no-tags', 'origin', resolvedBaseBranch], {
          cwd: effectiveCwd,
          timeout: 30_000,
          env: autoGitChildEnv(githubToken),
        });
        diffBaseRef = `origin/${resolvedBaseBranch}`;
      } catch (fetchErr: unknown) {
        console.warn(
          `[auto-commit] Empty-diff guard: failed to fetch origin/${resolvedBaseBranch}: ${
            fetchErr instanceof Error ? fetchErr.message : String(fetchErr)
          } — skipping pre-check, letting gh pr create decide`,
        );
      }
    } else {
      const defaultBranch = await resolveDefaultBranch(effectiveCwd);
      if (defaultBranch) {
        try {
          await execFileAsync('git', ['fetch', '--no-tags', 'origin', defaultBranch], {
            cwd: effectiveCwd,
            timeout: 30_000,
            env: autoGitChildEnv(githubToken),
          });
          diffBaseRef = `origin/${defaultBranch}`;
        } catch (fetchErr: unknown) {
          console.warn(
            `[auto-commit] Empty-diff guard: failed to fetch origin/${defaultBranch}: ${
              fetchErr instanceof Error ? fetchErr.message : String(fetchErr)
            } — skipping pre-check, letting gh pr create decide`,
          );
        }
      }
    }

    if (diffBaseRef) {
      try {
        const { stdout: countOut } = await execFileAsync(
          'git',
          ['rev-list', '--count', `${diffBaseRef}..${headRef}`],
          { cwd: effectiveCwd, timeout: 15_000 },
        );
        const aheadCount = parseInt(countOut.trim(), 10);
        if (Number.isFinite(aheadCount) && aheadCount === 0) {
          const baseLabel = resolvedBaseBranch
            ? `\`${resolvedBaseBranch}\``
            : `the default branch (\`${diffBaseRef.replace(/^origin\//, '')}\`)`;
          const msg = `Branch \`${changes.branch}\` has no commits ahead of ${baseLabel}; skipping \`gh pr create\` (would have failed with "No commits between …").`;
          console.log(`[auto-commit] ${msg}`);
          prLog(`\n${msg}\n`);
          return {
            ok: false,
            error: msg,
            code: 'no_diff_vs_base',
            branch: changes.branch,
          };
        }
      } catch (countErr: unknown) {
        console.warn(
          `[auto-commit] Empty-diff guard: rev-list ${diffBaseRef}..${headRef} failed: ${
            countErr instanceof Error ? countErr.message : String(countErr)
          } — letting gh pr create decide`,
        );
      }
    }

    try {
      const createArgs = [
        'pr',
        'create',
        '--head',
        changes.branch,
        '--title',
        prTitle,
        '--body',
        prBody,
      ];
      if (resolvedBaseBranch) {
        createArgs.push('--base', resolvedBaseBranch);
      }
      if (validReviewer) {
        createArgs.push('--reviewer', validReviewer);
      }
      prLog('\n$ gh pr create …\n');
      const { stdout: prOutput } = await runGhStreamed(
        createArgs,
        effectiveCwd,
        30000,
        prLog,
        githubToken,
      );
      console.log(`[auto-commit] PR created: ${prOutput.trim()}`);

      const prUrl = prOutput.match(/https:\/\/github\.com\/.+\/pull\/\d+/)?.[0] || prOutput.trim();
      await broadcastAndMove(prUrl);
      return { ok: true, prUrl };
    } catch (prErr: unknown) {
      const errMsg = prErr instanceof Error ? prErr.message : String(prErr);
      const existingMatch = errMsg.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
      if (existingMatch) {
        const prUrl = existingMatch[0];
        console.log(`[auto-commit] PR already exists: ${prUrl} — continuing flow`);
        await broadcastAndMove(prUrl);
        return { ok: true, prUrl };
      }

      console.error(`[auto-commit] PR creation failed: ${errMsg}`);
      // Fallback: try to discover PR by branch name
      try {
        prLog('\n$ gh pr view (discover open PR) …\n');
        const { stdout: prDiscovery } = await runGhStreamed(
          [
            'pr',
            'view',
            changes.branch,
            '--json',
            'url,state',
            '--jq',
            'select(.state == "OPEN") | .url',
          ],
          effectiveCwd,
          15000,
          prLog,
          githubToken,
        );
        const discoveredUrl = prDiscovery.trim();
        if (discoveredUrl) {
          console.log(`[auto-commit] Discovered PR by branch name: ${discoveredUrl}`);
          await broadcastAndMove(discoveredUrl);
          return { ok: true, prUrl: discoveredUrl };
        }
      } catch {
        // No PR found by branch name either
      }
      return { ok: false, error: errMsg, code: 'pr_failed', branch: changes.branch };
    }
  } finally {
    if (prLogStarted) {
      d.broadcast({ type: 'create_pr_log_done', sessionId });
    }
  }
}

// Auto-PR failure surfacing
//
// `commitPushAndCreatePR` historically only logged failures to
// `console.error`. For the **autonomous** and **ad-hoc-with-existing-PR**
// paths nothing reaches the UI, so a session that fails to push (typical
// cause: push rejected because the remote branch is ahead — see
// `troubleshooting-auto-commit-push-rejected-remote-branch-ahead`) looks
// like a session that finished normally, with no PR and no explanation.
//
// `persistAndBroadcastPrFailure` writes a single durable system-role
// message into the session timeline (so the failure shows up in the chat
// transcript, in the same place users already look for the PR-created
// banner) and broadcasts `auto_pr_failed` so the App can also toast it.
// Failure-of-the-failure-logger is intentionally swallowed: we already
// failed once and adding a second failure path that aborts the session
// teardown would just make the original symptom worse.
async function persistAndBroadcastPrFailure(args: {
  sessionId: string;
  agentId: string;
  agentName: string;
  card: KanbanCardRow | undefined;
  outcome: Extract<CommitPushPrResult, { ok: false }>;
}): Promise<void> {
  const { sessionId, agentId, agentName, card, outcome } = args;
  const d = getDeps();
  try {
    const human = humanizeCommitPrFailure(outcome);
    const metadata = JSON.stringify({
      kind: 'pr_failed',
      code: outcome.code,
      error: outcome.error,
      branch: outcome.branch ?? null,
      cardId: card?.id ?? null,
      cardTitle: card?.title ?? null,
      agentName,
    });
    const content = `Auto-PR failed (${outcome.code}): ${human}`;

    let inserted: MessageRow | undefined;
    try {
      const msgId = crypto.randomUUID();
      d.stmts.addMessage.run(
        msgId,
        sessionId,
        'system',
        content,
        null,
        null,
        null,
        metadata,
        null,
        null,
        null,
      );
      inserted = (d.stmts.getMessageById?.get(msgId) as MessageRow | undefined) ?? {
        id: msgId,
        session_id: sessionId,
        role: 'system' as const,
        content,
        engine: null,
        model: null,
        attachments: null,
        metadata,
        created_at: new Date().toISOString(),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[auto-commit] Failed to persist pr_failed marker: ${msg}`);
    }
    if (inserted) {
      d.broadcast({ type: 'message_added', sessionId, message: inserted });
    }
    d.broadcast({
      type: 'auto_pr_failed',
      sessionId,
      agentId,
      code: outcome.code,
      error: outcome.error,
      branch: outcome.branch ?? null,
      cardId: card?.id ?? null,
      cardTitle: card?.title ?? null,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[auto-commit] persistAndBroadcastPrFailure unexpected error: ${msg}`);
  }
}

// Auto-commit & PR on agent completion

export async function autoCommitAndPR(
  sessionId: string,
  agentId: string,
  project: Project,
  agent: Agent,
  effectiveCwd: string,
  _finalContent: string,
  options: AutoCommitAndPROptions = {},
): Promise<void> {
  const d = getDeps();
  const allowFinalizeAutoStart = options.allowFinalizeAutoStart ?? true;
  try {
    // Tasks-only projects: no GitHub repo configured means no PR lifecycle.
    // Make this explicit at the top so the no-GitHub case is obvious from
    // a single read. Downstream checks (`effectiveCwd === project.cwd` and
    // `git remote -v`) would also reject these, but only after spending
    // time walking through worktree / card / ad-hoc branching.
    // Agent Hub-hosted projects have a PR lifecycle WITHOUT a GitHub repo
    // (native Hub PRs) — they pass this gate regardless of githubRepo.
    if (!project.githubRepo && !isAgentHubHosted(project)) {
      console.log(
        `[auto-commit] Session ${sessionId} — skipping (project has no githubRepo, tasks-only)`,
      );
      return;
    }

    // Reviewer sessions exist to review existing PRs — they never author new
    // PRs, and the "Create PR" banner / `changes_ready` broadcast is never
    // appropriate for them. Skip before any worktree / PR-discovery work so
    // that even if a reviewer incidentally touched files, we don't surface a
    // creation prompt on the client.
    if (agent.role === 'reviewer') {
      console.log(`[auto-commit] Session ${sessionId} — skipping (reviewer agent, no PR)`);
      return;
    }

    if (effectiveCwd === project.cwd) {
      console.log(`[auto-commit] Session ${sessionId} — skipping (not a worktree)`);
      return;
    }

    try {
      await execAsync('git remote -v', { cwd: effectiveCwd });
    } catch {
      console.log(`[auto-commit] Session ${sessionId} — skipping (no git remote)`);
      return;
    }

    const card = d.stmts.getKanbanCardBySession?.get(sessionId) as KanbanCardRow | undefined;

    // A card being linked via `session_id` is NOT sufficient to force the
    // autonomous auto-PR path. Users/agents may manually link a card to a
    // session mid-stream for UI cross-reference or to attach a PR URL later.
    // Only rows dispatched from `autonomous.ts` set `dispatched_by_autonomous`
    // (via `markCardDispatchedByAutonomous`). Legacy DBs are backfilled from
    // the historical `autonomous_iterations` counter and autonomous epics —
    // not raw `epic_id`.
    const sessionRow = d.stmts.getSession?.get?.(sessionId) as SessionRow | undefined;
    const autoShipAtEnd = shouldAutoShipSessionAtEnd(sessionRow, card);
    // A missing `.agent-hub/ci.yaml` does not authorize the create-ticket-and-pr
    // skill. Autonomous dispatch and the Build and Review / Build and Push /
    // Auto Merge dropdown stamp a level that auto-starts Finalize, and the
    // agent prompt forbids a direct push even when no CI file is committed.
    // Keying this only on the file sent those sessions into the ship skill,
    // which the model then refused, and the autonomous card flag re-armed it
    // on every turn end.
    const finalizeBlocksShip =
      worktreeHasFinalizeCi(effectiveCwd) ||
      shouldAutoStartFinalize(resolveSessionFinalizeAutomation(sessionRow));

    // User-initiated sessions (and cards linked mid-stream without assign/dispatch),
    // plus any session that ships through Finalize: never commit/push at
    // session end — surface `changes_ready` and auto-start Finalize when the
    // session's automation level says so. Create ticket & PR stays the legacy
    // path for a manual-level autonomous card with no CI file.
    if (!autoShipAtEnd || finalizeBlocksShip) {
      if (await sessionHasNoPublishableWork(sessionId, effectiveCwd, d.stmts)) {
        console.log(
          `[auto-commit] Session ${sessionId} — no code change in session (clean worktree), skipping ad-hoc PR path`,
        );
        return;
      }
      const worktreeIo = await sessionWorktreeIoFor(sessionId, effectiveCwd);
      const changes = await checkWorktreeChanges(worktreeIo);
      if (!changes.hasUncommitted && !changes.hasUnpushed) {
        return;
      }

      console.log(
        `[auto-commit] Session ${sessionId} — ad-hoc session with changes, broadcasting changes_ready`,
      );
      try {
        await ensureSessionWorktreeDependenciesInstalled(
          project.cwd,
          effectiveCwd,
          sessionInstallCommand(project),
        );
      } catch (installErr: unknown) {
        const msg = installErr instanceof Error ? installErr.message : String(installErr);
        console.error(
          `[auto-commit] Dependency install failed before changes_ready (session ${sessionId}): ${msg}`,
        );
        // Still broadcast — operator may fix deps manually; Create PR will surface commit errors.
      }
      const changesReadyData = {
        agentId,
        branch: changes.branch,
        hasUncommitted: changes.hasUncommitted,
        hasUnpushed: changes.hasUnpushed,
      };
      d.stmts.updateSessionChangesReady.run(JSON.stringify(changesReadyData), sessionId);
      // Enrich with display names so mobile push recipients get a meaningful
      // title/body without a follow-up API call. `getSession` may be absent
      // under test mocks — tolerate its absence.
      let sessionName: string | undefined;
      try {
        const sessionRow = d.stmts.getSession?.get?.(sessionId) as { name?: string } | undefined;
        sessionName = sessionRow?.name;
      } catch {
        /* best-effort enrichment */
      }
      d.broadcast({
        type: 'changes_ready',
        sessionId,
        agentName: agent.name,
        sessionName,
        // Session owner so clients can scope foreground banners to the
        // account that owns the session (see push.ts filterTokensForSessionOwner
        // for the remote-push equivalent).
        ownerUserId: getSessionOwner(sessionId),
        ...changesReadyData,
      });

      // Grok (and other engines that ignore "commit locally") leave a dirty
      // worktree with no session commits. Finalize is then disabled. Kick one
      // follow-up turn that tells the agent to commit, at most once per
      // user-authored turn (alreadyNudged is true if a commit_nudge exists
      // since the last user message — later system rows must not re-arm it).
      // ReAct checkpoints and ask/plan mode do not fire.
      if (allowFinalizeAutoStart && triggerUncommittedCommitNudgeImpl && sessionRow) {
        let alreadyNudged = false;
        let awaitingAsk = false;
        try {
          const messages =
            (d.stmts.getMessages?.all?.(sessionId) as MessageRow[] | undefined) ?? [];
          alreadyNudged = hasCommitNudgeSinceLastUser(messages);
          awaitingAsk = findUnansweredAskIds(messages).length > 0;
        } catch {
          /* best-effort — treat as not-yet-nudged */
        }
        if (
          shouldNudgeUncommittedCommit({
            hasUncommitted: changes.hasUncommitted,
            hasUnpushed: changes.hasUnpushed,
            allowFinalizeAutoStart,
            askMode: isNonShippingSessionBehavior(sessionRow),
            alreadyNudged,
            awaitingAsk,
            role: agent.role,
            untrackedOnly: porcelainIsUntrackedOnly(changes.porcelain),
            hostsWorkers: sessionHostsSpawnedWorkers(sessionRow),
          })
        ) {
          console.log(
            `[auto-commit] Session ${sessionId} — dirty worktree with no committable commits, nudging agent to commit`,
          );
          void triggerUncommittedCommitNudgeImpl({
            sessionId,
            agentId,
            project,
            agent,
            session: sessionRow,
            branch: changes.branch,
            porcelain: changes.porcelain,
          }).catch((err: unknown) => {
            console.error(
              `[auto-commit] Session ${sessionId} — commit nudge failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
        }
      }

      // Fire-and-forget post-turn briefing: the same summary + manual-testing
      // sections the Finalize summary carries, but for a plain code-change turn.
      // Best-effort and self-gated (no-op without an OpenAI key); a failure here
      // must never affect the changes_ready path. Lazy import mirrors the
      // finalize automation-runner import below — keeps auto-git's test mocks
      // free of the turn-summary module graph.
      void import('./turn-change-summary.js')
        .then((m) =>
          m.emitTurnChangeSummary(
            { stmts: d.stmts, broadcast: d.broadcast, getConfig: d.getConfig },
            {
              sessionId,
              io: worktreeIo,
              baseBranch: null,
              card: card ? { title: card.title, description: card.description } : null,
            },
          ),
        )
        .catch((err: unknown) => {
          console.error(
            `[auto-commit] Session ${sessionId} — turn change summary failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      if (finalizeBlocksShip && allowFinalizeAutoStart) {
        // Lazy import: keep `auto-git.js` free of the finalize orchestrator +
        // db.ts/project-model.ts module-load side effects (those auto-init at
        // import). A static import here dragged that whole graph into every
        // module that imports auto-git, crashing tests that mock config/db.
        void import('./finalize/automation-runner.js').then((m) =>
          m.maybeAutoStartFinalizeForSession(sessionId),
        );
      }
      return;
    }

    // Card-assignment / autonomous-dispatch: auto-trigger the create-ticket-and-pr
    // skill so the agent rebases before push (server-side push can fail with
    // non-fast-forward and surface push_failed).
    if (!(await shouldTriggerAutoShipAtSessionEnd(sessionId, effectiveCwd, d.stmts))) {
      console.log(`[auto-commit] Session ${sessionId} — auto-ship skipped (no publishable work)`);
      return;
    }

    if (!triggerAutoSessionShipImpl) {
      console.error(
        `[auto-commit] Session ${sessionId} — auto-ship not wired (setTriggerAutoSessionShip missing)`,
      );
      return;
    }

    if (!sessionRow) {
      console.error(`[auto-commit] Session ${sessionId} — auto-ship skipped (session row missing)`);
      return;
    }

    try {
      await ensureSessionWorktreeDependenciesInstalled(
        project.cwd,
        effectiveCwd,
        sessionInstallCommand(project),
      );
    } catch (installErr: unknown) {
      const msg = installErr instanceof Error ? installErr.message : String(installErr);
      console.error(
        `[auto-commit] Dependency install failed before auto-ship (session ${sessionId}): ${msg}`,
      );
    }

    console.log(
      `[auto-commit] Session ${sessionId} — auto-triggering create-ticket-and-pr skill (rebase-before-push)`,
    );
    const shipResult = await triggerAutoSessionShipImpl({
      sessionId,
      agentId,
      project,
      agent,
      session: sessionRow,
    });
    if (!shipResult.ok) {
      console.error(
        `[auto-commit] Auto-ship trigger failed for session ${sessionId}: ${shipResult.code ?? shipResult.error ?? 'unknown'}`,
      );
      await persistAndBroadcastPrFailure({
        sessionId,
        agentId,
        agentName: agent.name,
        card,
        outcome: {
          ok: false,
          code: 'pr_failed',
          error: shipResult.error ?? 'Auto-ship trigger failed',
        },
      });
    } else {
      clearSessionAutoShipOnComplete(d.stmts, sessionId);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[auto-commit] Failed: ${msg}`);
  }
}

// Title sanitization

/**
 * Check if a string looks like raw cron/heartbeat output rather than a clean title.
 * Raw output typically contains newlines, status symbols, timestamps, or markdown headers.
 */
export function isGarbageTitle(title: string): boolean {
  if (title.includes('\n')) return true;
  if (/^[✓✗⚠●]/.test(title)) return true;
  if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(title)) return true;
  if (/^#{1,3}\s/.test(title)) return true;
  if (title.length > 120) return true;
  return false;
}
