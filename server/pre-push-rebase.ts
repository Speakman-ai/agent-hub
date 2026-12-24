/**
 * Fold `origin/<base>` into a clean session worktree
 * right before the session pushes.
 *
 * Why this exists: `worktree.ts#detectAndHandleBaseBranchDrift` already
 * auto-rebases at the **start** of a chat turn so the agent works against
 * the latest base. But hours can pass between that check and the push —
 * sibling PRs land, the base drifts again, and our PR opens already
 * conflicting. The user only finds out when CI flares red or they
 * eyeball the board. Pre-push rebase catches it at the latest possible
 * moment when we still have the worktree, the agent, and the option
 * to abort cleanly.
 *
 * Contract:
 * - The tree must be clean when called (we just committed in `auto-git.ts`).
 * - Returns one of four kinds; never throws on git failure (callers must
 *   decide whether a conflict blocks the push or just gets surfaced).
 * - The session's branch is moved only once every commit is replayed. Until
 *   then the work happens on a detached HEAD, so the branch always holds
 *   either all of the original commits or all of the replayed ones.
 * - On failure the original branch is checked out again. When even that cannot
 *   run, the outcome is `skipped` and a record in the git dir lets the next
 *   call (see `restoreInterruptedReplay`) finish the job.
 */
import { execFile } from 'child_process';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** Time budget for `git fetch origin <base>` — short, so a wedged remote doesn't stall pushes. */
export const PRE_PUSH_FETCH_TIMEOUT_MS = 60_000;
/** Time budget for the rebase itself; can take a few seconds on deep stacks. */
export const PRE_PUSH_REBASE_TIMEOUT_MS = 120_000;
const FALLBACK_GIT_USER_NAME = 'Agent Hub Finalize';
const FALLBACK_GIT_USER_EMAIL = 'agent-hub-finalize@example.invalid';

/** Same regex the rest of auto-git.ts uses to validate branch refs before exec. */
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * `expectedRemoteSha` is the authoritative current value of
 * `refs/heads/<featureBranch>` on origin, captured right before the rebase
 * via `git ls-remote`. The caller uses it to pin `--force-with-lease` —
 * `--force-with-lease=<branch>:<sha>` — so the lease check doesn't depend
 * on the local `refs/remotes/origin/<branch>` cache (which our pre-push
 * fetch never refreshes for the feature branch and which therefore goes
 * stale whenever any other actor — reviewer agent, second Hub session,
 * human, parallel autonomous worker — pushes the same branch in between).
 *
 * `null` means the helper was asked for an expected SHA but the feature
 * branch does not exist on origin (brand-new branch). The caller can then
 * use a bare `--force-with-lease`, which git correctly treats as
 * "expect empty" for absent remote refs.
 *
 * `undefined` (omitted) means the caller didn't ask for an expected SHA —
 * the legacy contract from before the lease pinning was added. Existing
 * callers that don't pass `featureBranch` get the original outcome shape.
 */
export type RebaseOutcome =
  | { kind: 'noop'; expectedRemoteSha?: string | null }
  | { kind: 'rebased'; commitsBehind: number; expectedRemoteSha?: string | null }
  | { kind: 'conflict'; detail: string }
  | { kind: 'skipped'; reason: string; expectedRemoteSha?: string | null };

export interface RebaseOntoBaseOptions {
  cwd: string;
  /**
   * Required. Pre-resolved by the caller (e.g. `commitPushAndCreatePR`
   * walks card.pr_base_branch → epic.pr_base_branch → repo default). The
   * helper does NOT re-resolve the default branch — passing an empty
   * string or an obviously-unsafe value is treated as `skipped` so the
   * caller never accidentally rebases onto `main` when the configured
   * integration branch is some `release/*` line.
   */
  baseBranch: string;
  /**
   * Optional. The branch the caller is about to push (typically the
   * current HEAD branch in the worktree). When supplied, the helper
   * resolves the authoritative origin SHA for this branch via
   * `git ls-remote origin refs/heads/<featureBranch>` and returns it as
   * `expectedRemoteSha` so the caller can pin `--force-with-lease`.
   *
   * Why `ls-remote` instead of `git fetch <feature>` + `rev-parse`:
   *   - `ls-remote` gives the authoritative server value in one round trip
   *     without modifying any local refs, so it can't race with concurrent
   *     local git activity.
   *   - `git fetch origin <feature>` would error out if the branch is
   *     brand-new on origin (no such ref), and we'd lose the base-branch
   *     fetch we just did. `ls-remote` returns empty stdout for missing
   *     branches with exit 0 — cleanly distinguishable from a network
   *     failure.
   */
  featureBranch?: string;
  /** Env to inject (so `git fetch` over HTTPS uses the session's GitHub token). */
  env?: NodeJS.ProcessEnv;
  /** Optional log sink — used to stream `$ git …` lines into the create-PR drawer. */
  prLog?: (text: string) => void;
  /**
   * Hook for the rare case where the caller needs to swap out spawn behavior
   * for tests. When supplied, the helper uses this instead of `execFile`.
   */
  runGit?: (
    args: string[],
    opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /**
   * Hook for tests that need to override the mid-rebase-state probe. In
   * production this defaults to checking `.git/rebase-merge` /
   * `.git/rebase-apply` directly on disk via `fs.existsSync`.
   */
  isRebaseInProgress?: (cwd: string) => boolean;
}

interface GitRunResult {
  stdout: string;
  stderr: string;
}

function defaultRunGit(
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<GitRunResult> {
  return execFileAsync('git', args, {
    cwd: opts.cwd,
    timeout: opts.timeoutMs,
    env: opts.env,
    maxBuffer: 10 * 1024 * 1024,
  }).then(({ stdout, stderr }) => ({ stdout, stderr }));
}

/**
 * Detect leftover state from a prior aborted/killed rebase. Git records
 * an in-progress rebase by creating either `.git/rebase-merge` (the
 * default merge backend) or `.git/rebase-apply` (the legacy "am"
 * backend). When the parent process is killed mid-rebase the worktree
 * is left with conflict markers and the next `git rebase` invocation
 * refuses with "It seems that there is already a rebase-merge directory".
 * Cheaper to probe the filesystem than to spawn a `git status` just for
 * this — the dirs are sentinels git itself uses.
 */
function isRebaseInProgressOnDisk(cwd: string): boolean {
  const gitDir = path.join(cwd, '.git');
  return (
    existsSync(path.join(gitDir, 'rebase-merge')) || existsSync(path.join(gitDir, 'rebase-apply'))
  );
}

type RunGitHook = NonNullable<RebaseOntoBaseOptions['runGit']>;

/** Where the worktree was before a replay started. */
interface ReplayRecord {
  /** Checked-out branch, or null when HEAD was already detached. */
  branch: string | null;
  head: string;
}

const REPLAY_RECORD_FILE = 'agent-hub-replay.json';

/** The worktree's own git dir, found without running git. */
function gitDirOf(cwd: string): string | null {
  const dotGit = path.join(cwd, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const target = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    return target ? path.resolve(cwd, target) : null;
  } catch {
    return null;
  }
}

/** Checked-out branch, or null when HEAD is detached. Reads the file, runs no git. */
function checkedOutBranch(gitDir: string): string | null {
  const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
  return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? null;
}

function clearReplayRecord(cwd: string): void {
  const gitDir = gitDirOf(cwd);
  if (gitDir) rmSync(path.join(gitDir, REPLAY_RECORD_FILE), { force: true });
}

/**
 * Put the worktree back on its branch when a replay by this module was cut
 * off, whatever step it had reached. Without a record this does nothing: a
 * rebase or detached HEAD then belongs to the agent or the user.
 *
 * The branch itself needs no repair, because a replay never moves it early.
 * Throws when git cannot do it; the record stays for the next attempt.
 */
export async function restoreInterruptedReplay(
  cwd: string,
  opts: { env?: NodeJS.ProcessEnv; runGit?: RunGitHook } = {},
): Promise<void> {
  const runGit = opts.runGit ?? defaultRunGit;
  const gitDir = gitDirOf(cwd);
  if (!gitDir) return;
  const recordPath = path.join(gitDir, REPLAY_RECORD_FILE);
  if (!existsSync(recordPath)) return;
  const record = JSON.parse(readFileSync(recordPath, 'utf8')) as ReplayRecord;
  const run = (args: string[]) =>
    runGit(args, { cwd, env: opts.env, timeoutMs: PRE_PUSH_REBASE_TIMEOUT_MS });

  if (
    existsSync(path.join(gitDir, 'rebase-merge')) ||
    existsSync(path.join(gitDir, 'rebase-apply'))
  )
    await run(['rebase', '--abort']);
  // On a branch, the replay either never left it or had finished. Forcing a
  // checkout there could only discard edits made since.
  if (checkedOutBranch(gitDir) === null) {
    await run(['checkout', '--force', record.branch ?? record.head, '--']);
  }
  rmSync(recordPath, { force: true });
}

/**
 * Rebase the current branch onto `origin/<baseBranch>` and return a
 * structured outcome.
 *
 * Steps:
 *   1. Validate `baseBranch` against `SAFE_BRANCH_RE` — refuse to spawn
 *      git with anything else.
 *   2. `git fetch origin <baseBranch>` — short timeout.
 *   3. Compare `HEAD` to merge-base with `origin/<baseBranch>` — if
 *      equal, no commits to fold in: return `noop`.
 *   4. `git rebase origin/<baseBranch>` — on success report `rebased`,
 *      on failure restore the branch and return `conflict` with the rebase
 *      stderr/stdout as `detail`.
 */
export async function rebaseOntoBase(opts: RebaseOntoBaseOptions): Promise<RebaseOutcome> {
  const { cwd, baseBranch, featureBranch, env, prLog } = opts;
  const runGit = opts.runGit ?? defaultRunGit;
  const isRebaseInProgress = opts.isRebaseInProgress ?? isRebaseInProgressOnDisk;
  const wantExpectedSha = typeof featureBranch === 'string' && featureBranch.length > 0;
  // True iff the caller asked for an expected SHA AND the supplied branch
  // name passes our argv-safety regex. Single source of truth for the
  // ls-remote gate below — keeps the `as string` cast and the regex out of
  // multiple call sites. When false we just fall through to a bare
  // `--force-with-lease` at the caller (the rebase itself is unaffected).
  const featureBranchIsSafe = wantExpectedSha && SAFE_BRANCH_RE.test(featureBranch as string);

  if (!baseBranch || !SAFE_BRANCH_RE.test(baseBranch)) {
    return wantExpectedSha
      ? { kind: 'skipped', reason: `unsafe base branch "${baseBranch}"`, expectedRemoteSha: null }
      : { kind: 'skipped', reason: `unsafe base branch "${baseBranch}"` };
  }
  if (wantExpectedSha && !featureBranchIsSafe) {
    // Treat as "no expected SHA" rather than aborting the rebase entirely —
    // the rebase itself doesn't depend on the feature branch name, and the
    // caller will fall back to a bare `--force-with-lease`.
    prLog?.(`  (feature branch name failed validation — skipping ls-remote)\n`);
  }

  const skipped = (reason: string): RebaseOutcome =>
    wantExpectedSha
      ? { kind: 'skipped', reason, expectedRemoteSha: null }
      : { kind: 'skipped', reason };
  try {
    await restoreInterruptedReplay(cwd, { env, runGit });
  } catch (err: unknown) {
    return skipped(`could not undo an interrupted rebase: ${formatGitError(err).split('\n')[0]}`);
  }

  // Defensive cleanup: a prior rebase invocation that got SIGTERM'd or
  // timed out can leave `.git/rebase-merge` behind. Git will then refuse
  // the new `git rebase` with "there is already a rebase-merge
  // directory", and the subsequent `git status --porcelain` upstream of
  // us sees `UU` markers and triggers a misleading `commit_failed`.
  // Abort any leftover state before the new attempt so we always start
  // from a known-clean rebase position.
  if (isRebaseInProgress(cwd)) {
    prLog?.(
      `\n  (detected leftover rebase state in .git — running \`git rebase --abort\` before continuing)\n`,
    );
    try {
      await runGit(['rebase', '--abort'], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      });
    } catch {
      // `git rebase --abort` exits non-zero when no rebase is in progress.
      // Both branches of the on-disk probe ↔ git's idea of state can drift
      // (e.g. a manually deleted dir), so a failed abort here is informational.
    }
  }

  // Fetch the latest tip of the base branch.
  prLog?.(`\n$ git fetch origin ${baseBranch}\n`);
  try {
    await runGit(['fetch', '--no-tags', 'origin', baseBranch], {
      cwd,
      env,
      timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    prLog?.(`  (fetch failed: ${msg.split('\n')[0]} — skipping pre-push rebase)\n`);
    return wantExpectedSha
      ? { kind: 'skipped', reason: `fetch failed: ${msg.split('\n')[0]}`, expectedRemoteSha: null }
      : { kind: 'skipped', reason: `fetch failed: ${msg.split('\n')[0]}` };
  }

  await ensureGitCommitterIdentity(runGit, cwd, env, prLog);
  const defaultBranch = await resolveOriginDefaultBranch(runGit, cwd, env);
  if (defaultBranch && defaultBranch !== baseBranch && SAFE_BRANCH_RE.test(defaultBranch)) {
    prLog?.(`$ git fetch origin ${defaultBranch}\n`);
    try {
      await runGit(['fetch', '--no-tags', 'origin', defaultBranch], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      prLog?.(
        `  (default branch fetch failed: ${msg.split('\n')[0]}; continuing with normal rebase)\n`,
      );
    }
  }

  // Resolve the authoritative origin SHA for the feature branch via
  // `ls-remote`. This is what the caller pins `--force-with-lease` to so the
  // lease check doesn't depend on the local `refs/remotes/origin/<branch>`
  // cache (which our pre-push fetch above doesn't refresh for the feature
  // branch). See `RebaseOntoBaseOptions.featureBranch` for the full rationale.
  //
  // Failures here are non-fatal: the lease just falls back to bare
  // `--force-with-lease`, which is the legacy behavior. We do NOT bubble the
  // ls-remote error into the rebase outcome because the rebase itself is
  // unaffected — the only cost of a missed expected SHA is the original
  // `(stale info)` failure mode, which is what the rest of the system
  // already handles.
  let expectedRemoteSha: string | null = null;
  if (featureBranchIsSafe) {
    const featureRef = `refs/heads/${featureBranch as string}`;
    prLog?.(`$ git ls-remote origin ${featureRef}\n`);
    try {
      const lsRes = await runGit(['ls-remote', 'origin', featureRef], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      });
      const firstLine = lsRes.stdout.split(/\r?\n/, 1)[0]?.trim() ?? '';
      // ls-remote output for an existing ref looks like:
      //   `<sha>\trefs/heads/<branch>`
      // For a missing branch the stdout is empty (exit 0). Match a 40- or
      // 64-hex SHA prefix to be safe across SHA-1 and SHA-256 repos.
      const shaMatch = firstLine.match(/^([0-9a-f]{40,64})\s/i);
      expectedRemoteSha = shaMatch ? shaMatch[1] : null;
      if (expectedRemoteSha) {
        prLog?.(`  expected origin/${featureBranch as string} = ${expectedRemoteSha}\n`);
      } else {
        prLog?.(
          `  origin has no ${featureRef} (brand-new branch) — bare --force-with-lease will be used\n`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      prLog?.(`  (ls-remote failed: ${msg.split('\n')[0]} — falling back to bare lease)\n`);
      expectedRemoteSha = null;
    }
  }

  // Cheap drift check before paying for a rebase invocation.
  let mergeBase = '';
  let baseTip = '';
  try {
    const [mbRes, tipRes] = await Promise.all([
      runGit(['merge-base', 'HEAD', `origin/${baseBranch}`], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      }),
      runGit(['rev-parse', `origin/${baseBranch}`], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      }),
    ]);
    mergeBase = mbRes.stdout.trim();
    baseTip = tipRes.stdout.trim();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    prLog?.(`  (drift check failed: ${msg.split('\n')[0]} — skipping pre-push rebase)\n`);
    return wantExpectedSha
      ? {
          kind: 'skipped',
          reason: `drift check failed: ${msg.split('\n')[0]}`,
          expectedRemoteSha,
        }
      : { kind: 'skipped', reason: `drift check failed: ${msg.split('\n')[0]}` };
  }

  if (mergeBase === baseTip) {
    return wantExpectedSha ? { kind: 'noop', expectedRemoteSha } : { kind: 'noop' };
  }

  let commitsBehind = 0;
  try {
    const countRes = await runGit(['rev-list', '--count', `${mergeBase}..${baseTip}`], {
      cwd,
      env,
      timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
    });
    commitsBehind = Number.parseInt(countRes.stdout.trim(), 10) || 0;
  } catch {
    /* informational; never block the rebase on this */
  }

  try {
    const gitDir = gitDirOf(cwd);
    if (!gitDir) return skipped('no git directory');
    const { stdout } = await runGit(['rev-parse', '--verify', 'HEAD'], {
      cwd,
      env,
      timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
    });
    const record: ReplayRecord = { branch: checkedOutBranch(gitDir), head: stdout.trim() };
    writeFileSync(path.join(gitDir, REPLAY_RECORD_FILE), JSON.stringify(record));
  } catch (err: unknown) {
    return skipped(
      `could not record the branch before rebasing: ${formatGitError(err).split('\n')[0]}`,
    );
  }

  const replay =
    (await maybeTransplantDefaultBasedBranch({
      runGit,
      cwd,
      env,
      prLog,
      baseBranch,
      defaultBranch,
    })) ?? (await plainRebase({ runGit, cwd, env, prLog, baseBranch, commitsBehind }));

  if (replay.kind === 'replayed') {
    clearReplayRecord(cwd);
    return wantExpectedSha
      ? { kind: 'rebased', commitsBehind, expectedRemoteSha }
      : { kind: 'rebased', commitsBehind };
  }
  try {
    await restoreInterruptedReplay(cwd, { env, runGit });
  } catch (err: unknown) {
    const why = formatGitError(err).split('\n')[0];
    prLog?.(`  could not restore the branch: ${why}\n`);
    return skipped(`rebase failed and the branch could not be checked out again: ${why}`);
  }
  return { kind: 'conflict', detail: replay.detail };
}

type ReplayResult = { kind: 'replayed' } | { kind: 'failed'; detail: string };

interface ReplayArgs {
  runGit: RunGitHook;
  cwd: string;
  env: NodeJS.ProcessEnv | undefined;
  prLog: ((text: string) => void) | undefined;
  baseBranch: string;
}

async function plainRebase(args: ReplayArgs & { commitsBehind: number }): Promise<ReplayResult> {
  const { runGit, cwd, env, prLog, baseBranch, commitsBehind } = args;
  // `--empty=drop`: if a branch commit becomes empty against
  // an advanced base (its change already upstream, or a redundant 3-way result),
  // drop it and continue instead of pausing with "no conflicted files (possibly
  // an empty commit)" — which otherwise wedges the rebase and blocks Finalize.
  prLog?.(`$ git rebase --empty=drop origin/${baseBranch}  (${commitsBehind} commit(s) behind)\n`);
  try {
    await runGit(['rebase', '--empty=drop', `origin/${baseBranch}`], {
      cwd,
      env,
      timeoutMs: PRE_PUSH_REBASE_TIMEOUT_MS,
    });
    return { kind: 'replayed' };
  } catch (err: unknown) {
    prLog?.(`  rebase failed — aborting\n`);
    return { kind: 'failed', detail: formatGitError(err) };
  }
}

async function resolveOriginDefaultBranch(
  runGit: RunGitHook,
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd,
      env,
      timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
    });
    const ref = stdout.trim();
    const branch = ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref;
    return branch && SAFE_BRANCH_RE.test(branch) ? branch : null;
  } catch {
    return null;
  }
}

/** Null when the branch carries no default-branch commits, so a plain rebase is right. */
async function maybeTransplantDefaultBasedBranch(
  args: ReplayArgs & { defaultBranch: string | null },
): Promise<ReplayResult | null> {
  const { runGit, cwd, env, prLog, baseBranch, defaultBranch } = args;
  if (!defaultBranch || defaultBranch === baseBranch || !SAFE_BRANCH_RE.test(defaultBranch)) {
    return null;
  }
  const run = (gitArgs: string[]) =>
    runGit(gitArgs, { cwd, env, timeoutMs: PRE_PUSH_REBASE_TIMEOUT_MS });

  let regularCount = 0;
  let replayCommits: string[] = [];
  try {
    const [regularRes, replayRes] = await Promise.all([
      run(['rev-list', '--count', 'HEAD', `^origin/${baseBranch}`]),
      run(['rev-list', '--reverse', 'HEAD', `^origin/${baseBranch}`, `^origin/${defaultBranch}`]),
    ]);
    regularCount = Number.parseInt(regularRes.stdout.trim(), 10) || 0;
    replayCommits = replayRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }

  if (regularCount <= replayCommits.length) return null;

  prLog?.(
    `  detected ${regularCount - replayCommits.length} default-branch commit(s) between HEAD and origin/${baseBranch}; transplanting ${replayCommits.length} session commit(s)\n`,
  );

  try {
    const gitDir = gitDirOf(cwd);
    if (!gitDir) throw new Error('no git directory');
    const branch = checkedOutBranch(gitDir);
    await run(['checkout', '--detach', `origin/${baseBranch}`, '--']);
    for (const commit of replayCommits) {
      try {
        await run(['cherry-pick', commit]);
      } catch (err: unknown) {
        // A commit whose change is already on the base stops here with nothing
        // staged, and is dropped. Any other stop means the commit was not
        // replayed: skipping it would lose it.
        if (!(await stoppedOnEmptyPick(run, gitDir))) throw err;
        await run(['cherry-pick', '--skip']);
      }
    }
    // The only step that moves the branch.
    if (branch) await run(['checkout', '-B', branch]);
    return { kind: 'replayed' };
  } catch (err: unknown) {
    prLog?.(`  transplant failed, restoring original HEAD\n`);
    return { kind: 'failed', detail: formatGitError(err) };
  }
}

/** Throws or answers false when git cannot confirm that index and tree match HEAD. */
async function stoppedOnEmptyPick(
  run: (args: string[]) => Promise<GitRunResult>,
  gitDir: string,
): Promise<boolean> {
  if (!existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return false;
  const { stdout } = await run(['status', '--porcelain', '--untracked-files=no']);
  return stdout.trim() === '';
}

function formatGitError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const stderrOut =
    typeof (err as { stderr?: unknown }).stderr === 'string'
      ? ((err as { stderr?: string }).stderr as string)
      : '';
  const stdoutOut =
    typeof (err as { stdout?: unknown }).stdout === 'string'
      ? ((err as { stdout?: string }).stdout as string)
      : '';
  return [stderrOut, stdoutOut, msg]
    .map((s) => (s ?? '').toString().trim())
    .filter(Boolean)
    .join('\n');
}

async function ensureGitCommitterIdentity(
  runGit: RunGitHook,
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
  prLog: ((text: string) => void) | undefined,
): Promise<void> {
  const hasName = await hasGitConfigValue(runGit, cwd, env, 'user.name');
  const hasEmail = await hasGitConfigValue(runGit, cwd, env, 'user.email');
  if (hasName && hasEmail) return;

  prLog?.('  (git committer identity missing — setting repo-local Finalize fallback)\n');
  try {
    if (!hasName) {
      await runGit(['config', 'user.name', FALLBACK_GIT_USER_NAME], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      });
    }
    if (!hasEmail) {
      await runGit(['config', 'user.email', FALLBACK_GIT_USER_EMAIL], {
        cwd,
        env,
        timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    prLog?.(`  (failed to set fallback git identity: ${msg.split('\n')[0]})\n`);
  }
}

async function hasGitConfigValue(
  runGit: RunGitHook,
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
  key: 'user.name' | 'user.email',
): Promise<boolean> {
  try {
    const { stdout } = await runGit(['config', '--get', key], {
      cwd,
      env,
      timeoutMs: PRE_PUSH_FETCH_TIMEOUT_MS,
    });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

// Re-export the internals only via a __test bag, matching the project pattern.
export const __test = {
  defaultRunGit,
  ensureGitCommitterIdentity,
  hasGitConfigValue,
  isRebaseInProgressOnDisk,
  maybeTransplantDefaultBasedBranch,
  resolveOriginDefaultBranch,
  SAFE_BRANCH_RE,
};
