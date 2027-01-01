/**
 * GitHub-Actions-style CI for project repos, two triggers sharing one engine:
 *
 *   1. **CI on push** (`trigger_source: 'git_push'`, opt-in via
 *      `Project.ciOnPush.enabled`): the default branch moved (smart-HTTP
 *      push or native PR merge on a Hub-hosted repo, or a new head the
 *      default-branch watcher saw on a GitHub-hosted origin) → run
 *      `.agent-hub/ci.yaml` against the new commit. Missing/invalid config records a failed run (the
 *      operator opted in, so silence would be a lie).
 *
 *   2. **PR-level CI fallback** (`trigger_source: 'pr_push'`, automatic):
 *      an open native PR targeting the repo default branch is NOT covered by a
 *      fully-validated Finalize run (review + checks on that exact sha). Someone pushed
 *      with "push anyway", pushed externally, or added commits after
 *      validation. Run CI against the PR head so the PR still shows
 *      check results. Validated heads SKIP this entirely — that's the
 *      session-validation passthrough. No ci.yaml at the sha → skip
 *      silently (nothing was configured to run).
 *
 * Reuses the Finalize CI machinery wholesale: results land in
 * `finalize_runs` / `finalize_run_jobs` / `finalize_run_steps`, execution
 * goes through `runJobPhase` (DinD / remote fleet runners), and step
 * output persists under a sentinel session so the existing step-output
 * endpoint serves logs.
 *
 * `server/scheduled-checks/` runs its own job lists through the same engine
 * (`trigger_source: 'scheduled'`, {@link runScheduledCheckJobs}).
 *
 * Deliberate differences from a Finalize run: no reviewer, no
 * fix-dispatch loop, no push step — report-only. One run per
 * (project, sha) across BOTH triggers via the shared idempotency key.
 * Default-branch results feed `finalize/default-branch-health.ts`, which
 * tracks red instances, opens the breakage card, and lets session runs
 * classify failures already red on the default branch as inherited.
 *
 * Concurrency: every branch is its own group (see push-concurrency.ts).
 * Pushes are admitted one at a time per branch (`admitPush`): each reads the
 * live head and runs every skip check, and joins only when it will actually
 * build a new head. It then drops an older push still waiting in the group, and in
 * `cancel` mode stops the group's running CI for a different head, which
 * records `cancelled` / `superseded`. A head the group already has queued or
 * running is a no-op.
 */

import { existsSync, mkdirSync, rmSync } from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { execGit } from '../git-exec.js';
import config from '../config.js';
import type { BroadcastFn, FinalizeRunRow, Project, PullRequestRow, Stmts } from '../types.js';
import { gitHostRepoPath, hostedRepoDefaultBranch, hostedRepoExists } from './repo-store.js';
import { loadCiConfigFromFile, type CiConfig } from '../finalize/ci-config.js';
import { runJobPhase } from '../finalize/job-runner.js';
import type { FinalizeStepLogStore } from '../finalize/finalize-log-store.js';
import { resolveCiRunnerClass } from '../finalize/runner-images.js';
import { mergeProjectSecretsSpawnEnv } from '../project-secrets-spawn.js';
import {
  createFinalizeRunSignal,
  registerFinalizeRunAbort,
  unregisterFinalizeRunAbort,
} from '../finalize/run-abort-registry.js';
import type { CancelSignal } from '../finalize/fix-dispatch.js';
import { resolvePushConcurrency } from './push-concurrency.js';
import {
  recordDefaultBranchCiResult,
  type RecordDefaultBranchResult,
} from '../finalize/default-branch-health.js';
import { originMirrorExists, originMirrorPath } from './origin-mirror.js';
import {
  recordTestInventoryFromRun,
  type InstanceJunitReport,
} from '../finalize/test-inventory.js';
import { getDb } from '../db.js';

async function gitSha(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execGit(['-C', cwd, ...args], { timeout: 60_000 });
    const sha = stdout.trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The commit a push-triggered run diffs against, exported to steps as
 * FINALIZE_BASE_SHA so added-line checks see exactly this change.
 *
 * A default-branch push and a merge check compare against the first parent:
 * the previous tip, or the base tip of the synthetic merge commit. A PR run
 * compares against its merge base with the base branch (the default branch
 * when the caller did not name one). `workDir` is a clone of the bare repo or
 * mirror, so other branches are `origin/*`. Null when nothing resolves; a root
 * commit on the default branch resolves to itself, since there is no earlier
 * state to compare with.
 */
export async function resolvePushCiBaseSha(
  workDir: string,
  args: { headSha: string; trigger: CiTrigger; baseBranch?: string },
): Promise<string | null> {
  if (args.trigger !== 'pr_push') {
    return (
      (await gitSha(workDir, ['rev-parse', '--verify', '--quiet', `${args.headSha}^1^{commit}`])) ??
      (await gitSha(workDir, ['rev-parse', '--verify', '--quiet', `${args.headSha}^{commit}`]))
    );
  }
  const refs = args.baseBranch
    ? [`origin/${args.baseBranch}`, args.baseBranch, 'origin/HEAD']
    : ['origin/HEAD'];
  for (const ref of refs) {
    const sha = await gitSha(workDir, ['merge-base', args.headSha, ref]);
    if (sha) return sha;
  }
  return null;
}

const CLONE_TIMEOUT_MS = 5 * 60 * 1000;
const CI_CONFIG_RELATIVE_PATH = '.agent-hub/ci.yaml';
/** Sentinel agent id for the per-run log session (not a real agent). */
const CI_PUSH_AGENT_ID = 'ci-push';
/** Sentinel card id — finalize_runs.card_id is NOT NULL but un-FK'd. */
const CI_PUSH_CARD_ID = 'ci-push';

export interface PushCiDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  dataDir?: string;
  /** Test seam — defaults to {@link runJobPhase}. */
  runJobPhase?: typeof runJobPhase;
  /** Keeps the whole output of each step, in full lines. Without it nothing is kept but the runner's raw frames. */
  logStore?: FinalizeStepLogStore;
  /** Test seam — defaults to {@link mergeProjectSecretsSpawnEnv}. */
  mergeSecrets?: typeof mergeProjectSecretsSpawnEnv;
  /** Test seam: awaited during admission, after the head sha is resolved. */
  onAdmissionHead?: (headSha: string) => Promise<void>;
  /** Test seam — defaults to {@link recordDefaultBranchCiResult}. */
  recordDefaultBranch?: typeof recordDefaultBranchCiResult;
  /** Test seam — defaults to {@link recordTestInventoryFromRun} on the shared db. */
  recordTestInventory?: (
    args: Parameters<typeof recordTestInventoryFromRun>[1],
  ) => Promise<boolean>;
}

/**
 * Fired when a CI run (`git_push` / `pr_push`) for a hosted-repo head
 * concludes **success**. The native Auto-Merge re-attempt subscribes to this
 * so a PR whose one-shot auto-merge raced an in-flight required check still
 * merges once the check goes green (native PRs have no `gh pr merge --auto`).
 */
export type ChecksPassedHook = (args: {
  project: Project;
  branch: string;
  headSha: string;
  trigger: CiTrigger;
}) => void;

/**
 * `merge_check` runs a project's `baseDrift.mergeCheckJobs` on the commit a
 * native PR merge would create, when the base moved onto the PR's files since
 * its checks ran (native-pr/merge-drift.ts).
 */
export type CiTrigger = 'git_push' | 'pr_push' | 'merge_check' | 'scheduled';

/**
 * Fired when a merge-check run fails on real test results (not infra). The
 * branch / headSha are the PR's head, not the synthetic merge commit.
 */
export type MergeChecksFailedHook = (args: {
  project: Project;
  prNumber: number;
  branch: string;
  headSha: string;
  reason: string;
}) => void;

let mergeChecksFailedHook: MergeChecksFailedHook | null = null;

/** Register (or clear with `null`) the merge-checks-failed hook. Wired once at boot. */
export function setMergeChecksFailedHook(fn: MergeChecksFailedHook | null): void {
  mergeChecksFailedHook = fn;
}

let checksPassedHook: ChecksPassedHook | null = null;

/** Register (or clear with `null`) the checks-passed hook. Wired once at boot. */
export function setChecksPassedHook(fn: ChecksPassedHook | null): void {
  checksPassedHook = fn;
}

/**
 * Fired as soon as PR-level CI (`pr_push`) for a branch goes red: the first
 * failed job, without waiting for the rest of the run, and again when the run
 * itself fails (a broken ci.yaml has no jobs to report). Consumers dedupe.
 */
export type PrChecksFailedHook = (args: {
  project: Project;
  branch: string;
  headSha: string;
  reason: string;
}) => void;

let prChecksFailedHook: PrChecksFailedHook | null = null;

/** Register (or clear with `null`) the PR checks-failed hook. Wired once at boot. */
export function setPrChecksFailedHook(fn: PrChecksFailedHook | null): void {
  prChecksFailedHook = fn;
}

function firePrChecksFailed(
  project: Project,
  trigger: CiTrigger,
  branch: string,
  headSha: string,
  reason: string,
): void {
  if (trigger !== 'pr_push') return;
  try {
    prChecksFailedHook?.({ project, branch, headSha, reason });
  } catch (err: unknown) {
    console.warn(
      `[push-ci] prChecksFailedHook threw for ${project.id} ${branch}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Fired after a default-branch run's result is recorded while a breakage is
 * open (the run that opened it and every later red run in the streak). The
 * default-branch auto-fix subscribes; it dedupes on the breakage card.
 */
export type DefaultBranchBreakageHook = (args: {
  project: Project;
  branch: string;
  headSha: string;
  result: RecordDefaultBranchResult;
}) => void;

let defaultBranchBreakageHook: DefaultBranchBreakageHook | null = null;

/** Register (or clear with `null`) the default-branch breakage hook. Wired once at boot. */
export function setDefaultBranchBreakageHook(fn: DefaultBranchBreakageHook | null): void {
  defaultBranchBreakageHook = fn;
}

/**
 * One concurrency group per (project, branch). `generation` counts pushes so
 * a queued item can tell it was superseded; `latestSha` is the head the
 * newest push resolved to (queued or running); `active` is the running
 * item's head and abort handle.
 */
interface CiGroup {
  /** Serial admission lane: pushes are checked and admitted one at a time. */
  admission: Promise<void>;
  /** Run lane: admitted CI runs, one at a time. */
  tail: Promise<void>;
  generation: number;
  latestSha: string | null;
  active: { headSha: string; abort: () => void } | null;
}

const groups = new Map<string, CiGroup>();

function ciGroupKey(projectId: string, branch: string): string {
  return `${projectId}|${branch}`;
}

function getGroup(key: string): CiGroup {
  let group = groups.get(key);
  if (!group) {
    group = {
      admission: Promise.resolve(),
      tail: Promise.resolve(),
      generation: 0,
      latestSha: null,
      active: null,
    };
    groups.set(key, group);
  }
  return group;
}

/** What an admitted push builds; `null` from a preflight means "nothing to run". */
interface AdmissionPlan {
  headSha: string;
  work: (signal: CancelSignal) => Promise<void>;
}

/**
 * The only way a push enters its branch group.
 *
 * Every push's preflight (resolve the LIVE branch head, then every skip
 * check) runs through the group's admission lane one at a time, and the
 * supersede decision is made inside that same lane step. Because the head is
 * read inside the lane, a later admission always sees a head at least as new
 * as an earlier one, whatever order notifications arrived in or however long
 * any check took. So no push can supersede or cancel work for a newer head,
 * and a push that turns out to have nothing to run touches nothing.
 *
 * The admission lane never waits on CI runs, only on other preflights.
 * Resolves once the admitted run (if any) finishes.
 */
function admitPush(
  key: string,
  mode: 'queue' | 'cancel',
  preflight: () => Promise<AdmissionPlan | null>,
): Promise<void> {
  const { admission, done } = admitPushTracked(key, mode, preflight);
  return admission.then(() => done());
}

/** How a push's admission ended: a run joined (or was already queued), nothing to run, or the preflight threw. */
export type AdmissionOutcome = 'admitted' | 'nothing' | 'error';

/**
 * {@link admitPush}, but the caller can tell when admission finished apart
 * from when the run finished. `done()` is only meaningful once `admission`
 * has resolved.
 */
function admitPushTracked(
  key: string,
  mode: 'queue' | 'cancel',
  preflight: () => Promise<AdmissionPlan | null>,
): { admission: Promise<AdmissionOutcome>; done: () => Promise<void> } {
  const g = getGroup(key);
  let runDone: Promise<void> = Promise.resolve();
  const admission = g.admission.then(async (): Promise<AdmissionOutcome> => {
    try {
      const plan = await preflight();
      if (!plan) return 'nothing';
      runDone = enqueueInGroup(key, { supersede: true, mode, headSha: plan.headSha }, plan.work);
      return 'admitted';
    } catch (err: unknown) {
      console.error(
        `[push-ci] admission failed for ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 'error';
    }
  });
  g.admission = admission.then(() => undefined);
  return { admission, done: () => runDone };
}

/**
 * Serialize `work` for `headSha` inside its branch group's run lane.
 *
 * Pushes reach this only through {@link admitPush}, never directly: joining
 * with `supersede` has side effects on other pushes, so it must happen in
 * admission order and only for a push that will actually build `headSha`.
 *
 * `supersede` (a push): a head the group already has queued or running is a
 * no-op. A new head bumps the generation so any older push still waiting
 * skips itself, and in `cancel` mode aborts the running item unless it is
 * already building that same head. A re-run passes `supersede: false`: it
 * waits its turn without dropping anything, but a later push of a different
 * head can still supersede or cancel it.
 */
function enqueueInGroup(
  key: string,
  opts: { supersede: boolean; mode: 'queue' | 'cancel'; headSha: string },
  work: (signal: CancelSignal) => Promise<void>,
): Promise<void> {
  const g = getGroup(key);
  if (opts.supersede) {
    if (g.latestSha === opts.headSha) {
      console.log(`[push-ci] ${key}: ${opts.headSha.slice(0, 8)} already queued or running`);
      return g.tail;
    }
    g.generation += 1;
    g.latestSha = opts.headSha;
    if (opts.mode === 'cancel' && g.active && g.active.headSha !== opts.headSha) {
      console.log(`[push-ci] ${key}: newer push cancels the in-progress run`);
      g.active.abort();
    }
  }
  const myGeneration = g.generation;
  const next = g.tail
    .then(async () => {
      if (myGeneration !== g.generation) {
        console.log(`[push-ci] ${key}: skipping a queued push superseded by a newer one`);
        return;
      }
      const handle = { headSha: opts.headSha, ...createFinalizeRunSignal() };
      g.active = handle;
      try {
        await work(handle.signal);
      } finally {
        if (g.active === handle) g.active = null;
      }
    })
    .catch((err: unknown) => {
      console.error(
        `[push-ci] unexpected failure for ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  g.tail = next;
  return next;
}

/**
 * True when the project wants a full CI run on every default-branch head.
 * Hub-hosted repos trigger from the push/merge itself; other hosts are
 * polled by `default-branch-watcher.ts`.
 */
export function ciOnPushEnabled(project: Project): boolean {
  return project.ciOnPush?.enabled === true;
}

export function isFeatureIntegrationBranch(
  stmts: Stmts,
  projectId: string,
  branch: string | null | undefined,
): boolean {
  const trimmed = branch?.trim();
  if (!trimmed) return false;
  const board = stmts.getKanbanBoard.get(projectId) as { id: string } | undefined;
  if (!board) return false;
  const epics = stmts.getKanbanEpics.all(board.id) as Array<{ pr_base_branch?: string | null }>;
  return epics.some((epic) => epic.pr_base_branch?.trim() === trimmed);
}

/**
 * Test guard: vitest (server/test/setup.ts) sets this so app-wired
 * triggers (PR-create hooks, smart-HTTP pushes in route tests) never
 * spawn the REAL job runner — which would `docker run --privileged`.
 * Tests that exercise the engine inject a mock `runJobPhase`, which
 * bypasses the guard.
 */
function realRunnerDisabled(deps: PushCiDeps): boolean {
  return process.env.AGENT_HUB_DISABLE_PUSH_CI === '1' && !deps.runJobPhase;
}

async function revParse(bare: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await execGit(['-C', bare, 'rev-parse', ref], {
      timeout: 30_000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** True when push/PR CI already recorded a run for this sha (either trigger). */
function shaHasCiRun(stmts: Stmts, projectId: string, sha: string): boolean {
  return Boolean(stmts.getFinalizeRunByIdempotencyKey.get(`git-push|${projectId}|${sha}`));
}

/** True when the sha was fully validated by Finalize (review + checks). */
export function isShaFinalizeValidated(stmts: Stmts, projectId: string, sha: string): boolean {
  const row = stmts.getValidatedFinalizeRunForSha.get(projectId, sha) as { id: string } | undefined;
  return Boolean(row);
}

/**
 * "CI on push" — default-branch trigger. Called from the post-receive
 * notify endpoint and the native-PR merge hook. Fire-and-forget safe;
 * returns the chain tail so tests can await it.
 */
export function maybeRunPushCi(
  project: Project,
  updatedRefs: string[],
  deps: PushCiDeps,
): Promise<void> {
  if (project.gitHost !== 'agenthub' || !ciOnPushEnabled(project)) return Promise.resolve();
  if (realRunnerDisabled(deps)) return Promise.resolve();
  const dataDir = deps.dataDir ?? config.dataDir;
  if (!hostedRepoExists(project.id, dataDir)) return Promise.resolve();

  const mode = resolvePushConcurrency(project, 'ci');
  return (async () => {
    // Only the group key is resolved outside the admission lane. It is stable
    // across pushes, so resolving it here cannot reorder anything.
    const defaultBranch = (await hostedRepoDefaultBranch(project.id, dataDir)) ?? 'main';
    for (const ref of updatedRefs) {
      if (!ref.startsWith('refs/heads/')) continue;
      const branch = ref.slice('refs/heads/'.length);
      if (branch !== defaultBranch && isFeatureIntegrationBranch(deps.stmts, project.id, branch)) {
        console.log(`[push-ci] ${branch} is a feature integration branch, skipping push CI`);
      }
    }
    if (!updatedRefs.includes(`refs/heads/${defaultBranch}`)) return;

    await admitPush(ciGroupKey(project.id, defaultBranch), mode, async () => {
      const bare = gitHostRepoPath(project.id, dataDir);
      const headSha = await revParse(bare, `refs/heads/${defaultBranch}`);
      if (!headSha) return null; // branch vanished between notify and now
      await deps.onAdmissionHead?.(headSha);
      if (shaHasCiRun(deps.stmts, project.id, headSha)) return null;
      return {
        headSha,
        work: (signal) =>
          runCiForSha(project, deps, dataDir, {
            repoDir: bare,
            branch: defaultBranch,
            defaultBranch,
            headSha,
            trigger: 'git_push',
            skipWhenNoConfig: false,
            signal,
          }),
      };
    });
  })().catch((err: unknown) => {
    console.error(
      `[push-ci] unexpected failure for ${project.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
}

/**
 * PR-level CI fallback: run CI against an open native PR's head only when
 * it targets the repository's default branch and that exact sha was not fully
 * validated by Finalize. Fire-and-forget safe.
 */
export function maybeRunPrCi(
  project: Project,
  pr: Pick<PullRequestRow, 'number' | 'head_branch' | 'base_branch'>,
  deps: PushCiDeps,
): Promise<void> {
  if (project.gitHost !== 'agenthub') return Promise.resolve();
  if (realRunnerDisabled(deps)) return Promise.resolve();
  const dataDir = deps.dataDir ?? config.dataDir;
  if (!hostedRepoExists(project.id, dataDir)) return Promise.resolve();

  const mode = resolvePushConcurrency(project, 'ci');
  return (async () => {
    const defaultBranch = (await hostedRepoDefaultBranch(project.id, dataDir)) ?? 'main';
    if (pr.base_branch !== defaultBranch) {
      console.log(
        `[push-ci] pr#${pr.number} targets non-default branch ${pr.base_branch}, skipping PR CI`,
      );
      return;
    }

    await admitPush(ciGroupKey(project.id, pr.head_branch), mode, async () => {
      const bare = gitHostRepoPath(project.id, dataDir);
      const headSha = await revParse(bare, `refs/heads/${pr.head_branch}`);
      if (!headSha) return null; // head branch gone (merged + deleted)
      await deps.onAdmissionHead?.(headSha);

      // The passthrough: a Finalize-validated head needs no PR-level CI —
      // checks and review already passed for this exact commit.
      if (isShaFinalizeValidated(deps.stmts, project.id, headSha)) {
        console.log(
          `[push-ci] pr#${pr.number} head ${headSha.slice(0, 8)} is Finalize-validated — skipping PR CI`,
        );
        return null;
      }
      if (shaHasCiRun(deps.stmts, project.id, headSha)) return null;

      // Presence probe only. No ci.yaml at this sha means nothing is configured
      // to run, so skip silently (unlike the opt-in default-branch trigger,
      // which records a failure). A committed-but-invalid config is NOT skipped:
      // it falls through so `runCiForSha` records `ci_config_invalid` with the
      // parser's actionable message, because that IS a broken CI setup worth
      // surfacing.
      try {
        await execGit(['-C', bare, 'show', `${headSha}:${CI_CONFIG_RELATIVE_PATH}`], {
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
        });
      } catch {
        return null;
      }

      return {
        headSha,
        work: (signal) =>
          runCiForSha(project, deps, dataDir, {
            repoDir: bare,
            branch: pr.head_branch,
            baseBranch: pr.base_branch,
            headSha,
            trigger: 'pr_push',
            skipWhenNoConfig: true,
            signal,
          }),
      };
    });
  })().catch((err: unknown) => {
    console.error(
      `[push-ci] unexpected failure for ${project.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
}

/**
 * A default branch that lives on another host (GitHub), as seen by the
 * default-branch watcher.
 */
export interface MirroredDefaultBranch {
  branch: string;
  /** The live head of `branch` on origin, read inside the admission lane. */
  readHead: () => Promise<string | null>;
  /** Make `headSha` available in a local repo and return that repo's path. */
  materialize: (headSha: string) => Promise<string>;
}

/**
 * "CI on push" for a default branch hosted elsewhere. Same group, dedupe and
 * engine as {@link maybeRunPushCi}; only where the head and objects come
 * from differs. `admission` settles once the head was checked (and fetched
 * when it needs a run); `done()` settles when that run finishes.
 */
export function runMirroredDefaultBranchCi(
  project: Project,
  source: MirroredDefaultBranch,
  deps: PushCiDeps,
): { admission: Promise<AdmissionOutcome>; done: () => Promise<void> } {
  if (!ciOnPushEnabled(project) || realRunnerDisabled(deps)) {
    return { admission: Promise.resolve('nothing'), done: () => Promise.resolve() };
  }
  const dataDir = deps.dataDir ?? config.dataDir;
  const mode = resolvePushConcurrency(project, 'ci');
  return admitPushTracked(ciGroupKey(project.id, source.branch), mode, async () => {
    const headSha = await source.readHead();
    if (!headSha) return null;
    await deps.onAdmissionHead?.(headSha);
    if (shaHasCiRun(deps.stmts, project.id, headSha)) return null;
    const repoDir = await source.materialize(headSha);
    return {
      headSha,
      work: (signal) =>
        runCiForSha(project, deps, dataDir, {
          repoDir,
          branch: source.branch,
          defaultBranch: source.branch,
          headSha,
          trigger: 'git_push',
          skipWhenNoConfig: false,
          signal,
        }),
    };
  });
}

/**
 * Combined push handler for the smart-HTTP notify endpoint: default-branch CI on push, plus
 * PR-level CI for any moved branch that backs an open default-branch native PR (covers external
 * pushes and "push anyway" bypasses).
 */
export function handleHostedRepoPush(
  project: Project,
  updatedRefs: string[],
  deps: PushCiDeps,
): void {
  void maybeRunPushCi(project, updatedRefs, deps);
  for (const ref of updatedRefs) {
    if (!ref.startsWith('refs/heads/')) continue;
    const branch = ref.slice('refs/heads/'.length);
    const open = deps.stmts.getOpenPullRequestByHeadBranch.get(project.id, branch) as
      | PullRequestRow
      | undefined;
    if (open) void maybeRunPrCi(project, open, deps);
  }
}

/**
 * Re-run a finished CI run (git_push / pr_push) against the SAME commit —
 * GitHub's "Re-run all jobs" / "Re-run this job". A fresh idempotency key
 * sidesteps the one-run-per-sha dedupe; `jobId` narrows to a single job.
 * `idempotencyKey` replaces the fresh key when the caller needs a repeat call
 * to start nothing (boot re-run of a swept run).
 * Fire-and-forget safe; returns the chain tail so tests can await it.
 */
export function rerunCiRun(
  project: Project,
  original: Pick<FinalizeRunRow, 'branch' | 'head_sha' | 'trigger_source'>,
  deps: PushCiDeps,
  opts: { jobId?: string; idempotencyKey?: string } = {},
): Promise<void> {
  if (realRunnerDisabled(deps)) return Promise.resolve();
  const dataDir = deps.dataDir ?? config.dataDir;
  let repoDir: string;
  // A git_push run only ever covers the default branch, so a re-run of one
  // keeps that branch; the mirror tracks the default branch alone.
  let defaultBranch: Promise<string | null> = Promise.resolve(
    original.trigger_source === 'git_push' ? original.branch : null,
  );
  if (project.gitHost === 'agenthub') {
    if (!hostedRepoExists(project.id, dataDir)) return Promise.resolve();
    repoDir = gitHostRepoPath(project.id, dataDir);
    defaultBranch = hostedRepoDefaultBranch(project.id, dataDir).catch(() => null);
  } else {
    // Another host: the watcher's mirror already holds every sha it ran.
    if (!originMirrorExists(project.id, dataDir)) return Promise.resolve();
    repoDir = originMirrorPath(project.id, dataDir);
  }
  const trigger = original.trigger_source === 'git_push' ? 'git_push' : 'pr_push';

  const key = ciGroupKey(project.id, original.branch);
  const mode = resolvePushConcurrency(project, 'ci');
  return enqueueInGroup(
    key,
    { supersede: false, mode, headSha: original.head_sha },
    async (signal) =>
      runCiForSha(project, deps, dataDir, {
        repoDir,
        branch: original.branch,
        defaultBranch: (await defaultBranch) ?? undefined,
        headSha: original.head_sha,
        trigger,
        skipWhenNoConfig: false, // a re-run of a real run: failures surface
        idempotencyKey: opts.idempotencyKey ?? `rerun|${uuidv4()}`,
        jobFilter: opts.jobId,
        signal,
      }),
  );
}

const MERGE_CHECK_REF_PREFIX = 'refs/agent-hub/merge-checks';
/** Merge checks queued or running, by idempotency-key prefix (PR head, base tip, job set). */
const inflightMergeChecks = new Set<string>();

/**
 * Run a project's merge-check jobs on the commit merging PR `prNumber` would
 * create: a two-parent commit of the current base tip and the PR head, built
 * with `merge-tree` so no branch moves. A ref under
 * `refs/agent-hub/merge-checks/` keeps the commit alive for the runner clone.
 *
 * Results land as a `merge_check` run keyed by
 * `idempotencyKeyPrefix|<attempt>`. Success fires the checks-passed hook for
 * the PR head (armed auto-merge retries); a failure fires the merge-checks
 * failed hook (auto-resolve). Returns false when nothing was started.
 */
export async function runMergeCheck(
  project: Project,
  args: MergeCheckArgs,
  deps: PushCiDeps,
): Promise<boolean> {
  return (await startMergeCheckRun(project, args, deps)).started;
}

export interface MergeCheckArgs {
  prNumber: number;
  headBranch: string;
  headSha: string;
  baseTip: string;
  jobs: string[];
  idempotencyKeyPrefix: string;
}

/** {@link runMergeCheck}, plus a promise that settles when the run finishes. */
export async function startMergeCheckRun(
  project: Project,
  args: MergeCheckArgs,
  deps: PushCiDeps,
): Promise<{ started: boolean; done: Promise<void> }> {
  const none = { started: false, done: Promise.resolve() };
  if (project.gitHost !== 'agenthub' || args.jobs.length === 0) return none;
  if (realRunnerDisabled(deps)) return none;
  const dataDir = deps.dataDir ?? config.dataDir;
  if (!hostedRepoExists(project.id, dataDir)) return none;
  const bare = gitHostRepoPath(project.id, dataDir);
  if (inflightMergeChecks.has(args.idempotencyKeyPrefix)) {
    return { started: true, done: Promise.resolve() };
  }
  inflightMergeChecks.add(args.idempotencyKeyPrefix);

  let mergeSha: string;
  try {
    const { stdout: tree } = await execGit(
      ['-C', bare, 'merge-tree', '--write-tree', args.baseTip, args.headSha],
      { timeout: 60_000 },
    );
    const identity = {
      GIT_AUTHOR_NAME: 'Agent Hub CI',
      GIT_AUTHOR_EMAIL: 'ci@agent-hub.local',
      GIT_COMMITTER_NAME: 'Agent Hub CI',
      GIT_COMMITTER_EMAIL: 'ci@agent-hub.local',
    };
    const { stdout: commit } = await execGit(
      [
        '-C',
        bare,
        'commit-tree',
        tree.split('\n')[0]!.trim(),
        '-p',
        args.baseTip,
        '-p',
        args.headSha,
        '-m',
        `Merge check for PR #${args.prNumber}`,
      ],
      { timeout: 30_000, env: { ...process.env, ...identity } },
    );
    mergeSha = commit.trim();
    await execGit(
      ['-C', bare, 'update-ref', `${MERGE_CHECK_REF_PREFIX}/${args.prNumber}`, mergeSha],
      { timeout: 30_000 },
    );
  } catch (err: unknown) {
    // merge-tree exits 1 on a conflict; the conflict path (auto-resolve,
    // mergeable:false) owns that case, so there is nothing to check here.
    console.warn(
      `[push-ci] merge check for ${project.id}#${args.prNumber} not started: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    inflightMergeChecks.delete(args.idempotencyKeyPrefix);
    return none;
  }

  const defaultBranch =
    (await hostedRepoDefaultBranch(project.id, dataDir).catch(() => null)) ?? 'main';
  const mode = resolvePushConcurrency(project, 'ci');
  const done = enqueueInGroup(
    ciGroupKey(project.id, `${MERGE_CHECK_REF_PREFIX}/${args.prNumber}`),
    { supersede: false, mode, headSha: mergeSha },
    (signal) =>
      runCiForSha(project, deps, dataDir, {
        repoDir: bare,
        branch: `merge-check/${args.headBranch}`,
        defaultBranch,
        headSha: mergeSha,
        trigger: 'merge_check',
        skipWhenNoConfig: false,
        idempotencyKey: `${args.idempotencyKeyPrefix}|${uuidv4()}`,
        mergeCheck: {
          jobs: args.jobs,
          prNumber: args.prNumber,
          prBranch: args.headBranch,
          prHeadSha: args.headSha,
        },
        signal,
      }).finally(() => inflightMergeChecks.delete(args.idempotencyKeyPrefix)),
  );
  return { started: true, done };
}

/**
 * Run the jobs of a scheduled check on a commit of the hosted repo. Settles when
 * the run ended; the caller finds its row by `idempotencyKey`. It has a group of
 * its own, so it never holds up or cancels CI of a branch.
 */
export async function runScheduledCheckJobs(
  project: Project,
  args: { checkId: string; headSha: string; config: CiConfig; idempotencyKey: string },
  deps: PushCiDeps,
): Promise<void> {
  if (realRunnerDisabled(deps)) return;
  const dataDir = deps.dataDir ?? config.dataDir;
  const branch = `scheduled/${args.checkId}`;
  await enqueueInGroup(
    ciGroupKey(project.id, branch),
    { supersede: false, mode: 'queue', headSha: args.headSha },
    (signal) =>
      runCiForSha(project, deps, dataDir, {
        repoDir: gitHostRepoPath(project.id, dataDir),
        branch,
        headSha: args.headSha,
        trigger: 'scheduled',
        skipWhenNoConfig: false,
        idempotencyKey: args.idempotencyKey,
        ciConfig: args.config,
        signal,
      }),
  );
}

/** Shared engine: run ci.yaml jobs for one commit, record results. */
async function runCiForSha(
  project: Project,
  deps: PushCiDeps,
  dataDir: string,
  args: {
    /** Local repo holding `headSha`: the hosted bare repo or an origin mirror. */
    repoDir: string;
    branch: string;
    /** The repo's default branch, when known. Gates the test-inventory write. */
    defaultBranch?: string;
    /** PR runs: the branch the PR merges into. Falls back to `defaultBranch`. */
    baseBranch?: string;
    headSha: string;
    trigger: CiTrigger;
    /** PR trigger: missing config skips silently instead of failing. */
    skipWhenNoConfig: boolean;
    /** Override for re-runs — the default key dedupes one run per sha. */
    idempotencyKey?: string;
    /** Run these jobs instead of the commit's ci.yaml. */
    ciConfig?: CiConfig;
    /** Run only this job from the config (per-job re-run). */
    jobFilter?: string;
    /**
     * Merge checks: run only these jobs (ids missing from the config are
     * skipped), and report hook results against the PR head rather than the
     * synthetic merge commit.
     */
    mergeCheck?: { jobs: string[]; prNumber: number; prBranch: string; prHeadSha: string };
    /** Tripped when a newer push to the branch cancels this run. */
    signal?: CancelSignal;
  },
): Promise<void> {
  const { branch, headSha, trigger, signal: supersedeSignal } = args;
  if (supersedeSignal?.aborted) return;
  const bare = args.repoDir;

  // One run per (project, sha) ACROSS triggers. UNIQUE(idempotency_key)
  // is the real guard; the lookup avoids burning a uuid + clone on replay.
  const idempotencyKey = args.idempotencyKey ?? `git-push|${project.id}|${headSha}`;
  const existing = deps.stmts.getFinalizeRunByIdempotencyKey.get(idempotencyKey) as
    | { id: string }
    | undefined;
  if (existing) return;

  const runId = uuidv4();
  const sessionId = uuidv4();
  const shortSha = headSha.slice(0, 8);

  // Sentinel session: real row (messages.session_id has an enforced FK) so
  // step output persists and the step-output endpoint can serve logs. The
  // sentinel agent id keeps it out of every agent-scoped session list.
  try {
    deps.stmts.createSession.run(
      sessionId,
      CI_PUSH_AGENT_ID,
      `CI · ${branch} @ ${shortSha}`,
      'claude-code',
      'none', // model is NOT NULL; sentinel — this session never spawns a CLI
      0,
      0,
      1, // wiki_hybrid_rag_budget_version — NOT NULL; matches spawn sites
    );
  } catch (err: unknown) {
    console.error(
      `[push-ci] session create failed for ${project.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return;
  }

  try {
    deps.stmts.insertFinalizeRun.run(
      runId,
      CI_PUSH_CARD_ID,
      sessionId,
      project.id,
      branch,
      headSha,
      idempotencyKey,
      'queued',
      null,
      trigger,
      null, // worktree_path — filled in once the clone exists
      'system',
      'Agent Hub CI',
      'ci@agent-hub.local',
      null,
      Date.now(),
      'checks',
    );
  } catch {
    return; // UNIQUE(idempotency_key) race — another path already ran this sha
  }

  console.log(
    `[push-ci] run=${runId} project=${project.id} trigger=${trigger} ${branch}@${shortSha} starting`,
  );

  // One signal trips on either a newer push (supersede) or an explicit Stop
  // from the cancel route, which finds the run through the abort registry.
  const runSignal = createFinalizeRunSignal();
  const signal = runSignal.signal;
  supersedeSignal?.onAbort(runSignal.abort);
  registerFinalizeRunAbort(runId, runSignal.abort);

  // Ephemeral workspace: clone the bare repo at the pushed sha. Local
  // path clone is cheap (hardlinked objects) and the job phase ships a
  // `git bundle` of HEAD to runners anyway.
  const workRoot = path.join(dataDir, 'push-ci');
  const workDir = path.join(workRoot, `${project.id}-${shortSha}-${runId.slice(0, 8)}`);
  const cancelled = (): void => {
    // A Stop from the cancel route or a stuck-run reap already wrote the
    // terminal row and broadcast it; only a supersede still finds it live.
    const row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
    if (row && row.status !== 'queued' && row.status !== 'running') {
      console.log(`[push-ci] run=${runId} stopped (${row.status})`);
      return;
    }
    console.log(`[push-ci] run=${runId} cancelled: superseded by a newer push`);
    deps.stmts.failFinalizeRun.run('cancelled', 'superseded', runId);
    deps.broadcast({
      type: 'finalize_run_phase_changed',
      run_id: runId,
      session_id: sessionId,
      phase: null,
      status: 'cancelled',
      failure_reason: 'superseded',
    });
  };
  let firstFailedJob: string | null = null;
  const fail = (reason: string, detail: string): void => {
    console.warn(`[push-ci] run=${runId} failed: ${reason} — ${detail}`);
    deps.stmts.failFinalizeRun.run('failed', reason, runId);
    deps.broadcast({
      type: 'finalize_run_phase_changed',
      run_id: runId,
      session_id: sessionId,
      phase: null,
      status: 'failed',
      failure_reason: reason,
    });
    if (reason === 'infra_error') return;
    firePrChecksFailed(project, trigger, branch, headSha, reason);
    // A bad merge-check job list is a project setting, not something a
    // resolve session on the PR can fix; the block reason surfaces it.
    if (args.mergeCheck && reason !== 'ci_config_invalid') {
      try {
        mergeChecksFailedHook?.({
          project,
          prNumber: args.mergeCheck.prNumber,
          branch: args.mergeCheck.prBranch,
          headSha: args.mergeCheck.prHeadSha,
          reason: firstFailedJob ?? reason,
        });
      } catch (err: unknown) {
        console.warn(
          `[push-ci] mergeChecksFailedHook threw for ${project.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  };

  try {
    mkdirSync(workRoot, { recursive: true });
    await execGit(['clone', '--quiet', bare, workDir], { timeout: CLONE_TIMEOUT_MS });
    await execGit(['-C', workDir, 'checkout', '--quiet', headSha], { timeout: 60_000 });
    const baseSha = await resolvePushCiBaseSha(workDir, {
      headSha,
      trigger,
      ...(args.baseBranch || args.defaultBranch
        ? { baseBranch: args.baseBranch ?? args.defaultBranch }
        : {}),
    });
    if (signal?.aborted) {
      cancelled();
      return;
    }

    const parsed = args.ciConfig
      ? { ok: true as const, config: args.ciConfig }
      : await loadCiConfigFromFile(path.join(workDir, CI_CONFIG_RELATIVE_PATH));
    if (!parsed.ok) {
      fail('ci_config_invalid', parsed.error.message);
      return;
    }
    let ciConfig = parsed.config;
    if (args.mergeCheck) {
      // Every configured job must exist: a passing subset must never stand in
      // for a misspelled or removed job and clear the merge.
      const configured = ciConfig.jobs ?? {};
      const missing = args.mergeCheck.jobs.filter((id) => !Object.hasOwn(configured, id));
      if (missing.length > 0) {
        fail('ci_config_invalid', `merge-check jobs not in ci.yaml: ${missing.join(', ')}`);
        return;
      }
      const jobs = Object.fromEntries(
        Object.entries(configured).filter(([id]) => args.mergeCheck!.jobs.includes(id)),
      );
      ciConfig = { ...ciConfig, jobs } as typeof ciConfig;
    }
    if (args.jobFilter) {
      const job = ciConfig.jobs?.[args.jobFilter];
      if (!job) {
        fail('ci_config_invalid', `job "${args.jobFilter}" not found in ci.yaml at this commit`);
        return;
      }
      ciConfig = { ...ciConfig, jobs: { [args.jobFilter]: job } };
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    (deps.mergeSecrets ?? mergeProjectSecretsSpawnEnv)(env, {
      projectId: project.id,
      sessionId: null,
      overwriteExisting: true,
    });

    const ciRunnerClass = resolveCiRunnerClass(project);
    // Full default-branch runs learn the test inventory (which instance runs
    // which test file) from the JUnit each instance wrote. Other runs skip
    // collection entirely.
    const collectInventory =
      trigger === 'git_push' &&
      !args.jobFilter &&
      !!args.defaultBranch &&
      branch === args.defaultBranch;
    const junitReports: InstanceJunitReport[] = [];
    const result = await (deps.runJobPhase ?? runJobPhase)(
      {
        stmts: deps.stmts,
        broadcast: deps.broadcast,
        ...(deps.logStore ? { logStore: deps.logStore } : {}),
      },
      {
        runId,
        config: ciConfig,
        worktreePath: workDir,
        sessionId,
        branch,
        headSha,
        baseSha,
        env,
        projectId: project.id,
        ...(ciRunnerClass ? { runnerClass: ciRunnerClass } : {}),
        ...(signal ? { signal } : {}),
        ...(collectInventory ? { onJunitReport: (r) => junitReports.push(r) } : {}),
        onInstanceFailed: ({ jobId, matrixKey }) => {
          const what = `job ${jobId}${matrixKey ? ` (${matrixKey})` : ''} failed`;
          firstFailedJob ??= what;
          firePrChecksFailed(project, trigger, branch, headSha, what);
        },
      },
    );

    // Default-branch runs are the full-CI backstop: record which instances
    // are red (or cleared) and open/advance the breakage card. Infra errors
    // say nothing about the tests, so only real results are recorded.
    const recordDefaultBranch = async (outcome: 'succeeded' | 'failed'): Promise<void> => {
      if (trigger !== 'git_push') return;
      try {
        const result = await (deps.recordDefaultBranch ?? recordDefaultBranchCiResult)(
          { stmts: deps.stmts, broadcast: deps.broadcast },
          {
            projectId: project.id,
            branch,
            headSha,
            runId,
            logSessionId: sessionId,
            outcome,
            fullRun: !args.jobFilter,
            repoDir: bare,
          },
        );
        if (outcome === 'failed' && result?.kind === 'recorded' && result.failing > 0) {
          defaultBranchBreakageHook?.({ project, branch, headSha, result });
        }
      } catch (err: unknown) {
        console.warn(
          `[push-ci] run=${runId} default-branch health record failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };

    const recordInventory = async (): Promise<void> => {
      if (!collectInventory || signal?.aborted) return;
      try {
        const write =
          deps.recordTestInventory ??
          ((a: Parameters<typeof recordTestInventoryFromRun>[1]) =>
            recordTestInventoryFromRun(getDb(), a));
        const wrote = await write({
          projectId: project.id,
          trigger,
          branch,
          defaultBranch: args.defaultBranch ?? '',
          fullRun: !args.jobFilter,
          status: result.status,
          headSha,
          runId,
          reports: junitReports,
          repoDir: bare,
        });
        if (wrote) {
          const files = junitReports.reduce((n, r) => n + r.testFiles.length, 0);
          console.log(
            `[push-ci] run=${runId} test inventory @${shortSha}: ${files} file(s) across ` +
              `${junitReports.filter((r) => r.testFiles.length > 0).length} instance(s)`,
          );
        }
      } catch (err: unknown) {
        console.warn(
          `[push-ci] run=${runId} test inventory write failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };
    await recordInventory();

    if (signal?.aborted) {
      cancelled();
    } else if (result.status === 'success') {
      deps.stmts.failFinalizeRun.run('succeeded', null, runId);
      deps.broadcast({
        type: 'finalize_run_phase_changed',
        run_id: runId,
        session_id: sessionId,
        phase: null,
        status: 'succeeded',
      });
      console.log(`[push-ci] run=${runId} succeeded ${branch}@${shortSha}`);
      await recordDefaultBranch('succeeded');
      // Checks for this head just went green — let a deferred native
      // Auto-Merge complete. Never let a hook error fail the CI run.
      try {
        checksPassedHook?.({
          project,
          branch: args.mergeCheck?.prBranch ?? branch,
          headSha: args.mergeCheck?.prHeadSha ?? headSha,
          trigger,
        });
      } catch (err: unknown) {
        console.warn(
          `[push-ci] checksPassedHook threw for ${project.id} ${branch}@${shortSha}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    } else {
      // Report-only by design: record the red/infra outcome and stop —
      // no fix-dispatch, no reviewer (the commit already landed).
      const reason =
        result.status === 'infra_error'
          ? 'infra_error'
          : result.status === 'timeout'
            ? 'timeout'
            : 'checks_failed';
      fail(reason, result.infraErrorDetail ?? 'one or more jobs failed');
      if (reason !== 'infra_error') await recordDefaultBranch('failed');
    }
  } catch (err: unknown) {
    if (signal?.aborted) cancelled();
    else fail('infra_error', err instanceof Error ? err.message : String(err));
  } finally {
    unregisterFinalizeRunAbort(runId);
    if (existsSync(workDir)) {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup; the next run uses a fresh dir anyway */
      }
    }
  }
}

/** Test seam: drop queued chains between tests. */
export function __clearPushCiQueues(): void {
  groups.clear();
  inflightMergeChecks.clear();
}
