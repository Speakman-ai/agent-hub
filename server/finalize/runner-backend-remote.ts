/**
 * RunnerBackend that runs a job on the remote fleet.
 *
 * acquire() enqueues the job on the control-plane queue and creates a per-job
 * channel, then waits for a pull-based agent to claim + attach (its first poll).
 * The returned lease's spawnStep pushes each step to the agent over the channel
 * and hands back a RemoteSpawnedStep; release() tells the agent to tear down.
 *
 * Selected only when FINALIZE_RUNNER_BACKEND=remote (+ per-org allowlist); the
 * local DinD backend stays the default. The worktree reaches the agent via an
 * S3 bundle ref added to the wire spec by the worktree-bundle increment.
 */
import { createJobChannel, getJobChannel, removeJobChannel } from './runner-job-channel.js';
import {
  cancelRunnerJobsForRun,
  enqueueRunnerJob,
  probeRunnerJobLoss,
  reportRunnerJob,
} from './runner-queue.js';
import { reconcileFleetCapacity } from './runner-fleet-scaler.js';
import { reclaimTimeoutDetail } from './runner-job-return.js';
import type { JobClaimSpec, RunnerBackend, RunnerLease } from './runner-backend.js';
import type { RepoVisibility, RunnerResourceProfileName } from './runner-resource-profile.js';
import type { SpawnStepArgs } from './step-runner.js';
import type { JobStartupTimings } from './job-startup.js';
import {
  createWorktreeBundle,
  worktreeBundleKey,
  type BundleStore,
  type WorktreeRef,
} from './worktree-bundle.js';
import { isMacosRunsOn, runnerClassForRunsOn } from './runner-images.js';
import { resolveFleetNativePlatforms } from './runner-fleet-constants.js';
import type { ProductionBuildSpec, ProductionStartSpec } from './production-job-wire.js';
import type { RunnerEnvironmentSpec } from './runner-environment.js';

// How long a dispatched job waits for an agent to claim it before it's marked
// lost. With uncapped Hub dispatch (the remote default) every shard is enqueued
// at once, so a job can legitimately sit behind a busy fleet for a while. This
// backend default stays generous so healthy backlog does not fail; Finalize
// passes JobClaimSpec.acquireTimeoutMs to cap each wait to the remaining run
// budget when the caller has a shorter deadline.
const DEFAULT_ACQUIRE_TIMEOUT_MS = 60 * 60_000;

function envAcquireTimeoutMs(): number | undefined {
  const n = Number.parseInt(process.env.FINALIZE_RUNNER_ACQUIRE_TIMEOUT_MS?.trim() ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The job description delivered to the agent (no functions; no Hub-local paths). */
export interface RunnerJobWireSpec {
  orgId: string;
  projectId: string;
  runId: string;
  jobId: string;
  matrixKey: string;
  image: string;
  /** Raw `runs-on` label, so the agent knows the job's runner class. */
  runsOn?: string;
  /**
   * When true this is a NATIVE (non-container) job: the agent runs the steps
   * directly on its host in the materialized worktree instead of starting a DinD
   * container. Set for `runs-on: macos-*` jobs claimed by a macOS agent — Xcode
   * cannot run in a Linux container.
   */
  native?: boolean;
  composeProjectName: string;
  env: Record<string, string>;
  /**
   * The gated repo's GitHub visibility, detected Hub-side. Carried over the wire
   * so the fleet runner-agent caps the container to the same GitHub-parity tier
   * the Hub would (parity seam). Omitted/`'unknown'` keeps the stricter default.
   */
  visibility?: RepoVisibility;
  /**
   * Caller-forced resource profile, carried over the wire so the fleet
   * runner-agent applies the same uncapped/forced tier the Hub would. The
   * Deployment Module forces `'unconstrained'`; Finalize gate jobs omit it.
   */
  resourceProfile?: RunnerResourceProfileName;
  /**
   * When true, the agent execs steps from ONLY this spec's `env` (plus the
   * runner basics), WITHOUT folding the runner-agent's own `process.env`. The
   * Deployment Module sets it so arbitrary `deploy.yaml` commands never inherit
   * the fleet box's environment (its infra creds). Carried over the wire so the
   * remote path matches the local backend's `baseEnvOnly` isolation; Finalize
   * gate jobs omit it.
   */
  minimalEnv?: boolean;
  /** Worktree bundle ref (git bundle in the shared store) the agent fetches. */
  worktreeRef?: WorktreeRef | null;
  /**
   * `environment` marks a long-lived PR environment job: the agent boots
   * {@link RunnerJobWireSpec.environment} itself instead of waiting for step
   * directives. The two production kinds are described in production-job-wire.ts.
   * Omitted for Finalize and deploy jobs.
   */
  kind?: 'environment' | 'production_build' | 'production_app';
  environment?: RunnerEnvironmentSpec;
  productionBuild?: ProductionBuildSpec;
  productionStart?: ProductionStartSpec;
  /** Commit the worktree bundle must be checked out at (environment jobs). */
  headSha?: string;
}

function toEnvRecord(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) if (v !== undefined) out[k] = v;
  return out;
}

function effectiveAcquireTimeoutMs(baseMs: number, specMs: number | undefined): number {
  if (typeof specMs !== 'number' || !Number.isFinite(specMs) || specMs <= 0) return baseMs;
  return Math.max(1, Math.min(baseMs, Math.floor(specMs)));
}

export function createRemoteRunnerBackend(opts?: {
  store?: BundleStore | null;
  acquireTimeoutMs?: number;
  now?: () => number;
  /** Injectable for tests; defaults to the real git-bundle producer. */
  createBundle?: typeof createWorktreeBundle;
}): RunnerBackend {
  const now = opts?.now ?? Date.now;
  const acquireTimeoutMs =
    opts?.acquireTimeoutMs ?? envAcquireTimeoutMs() ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const store = opts?.store ?? null;
  const createBundle = opts?.createBundle ?? createWorktreeBundle;
  // One worktree bundle per (run, head SHA): all of a round's matrix shards
  // share it, but a fix-dispatch round that advances HEAD BUSTS the entry so the
  // fleet rebuilds against the new commit. Keying by runId alone caused a silent
  // stale-code livelock — the runId is stable across rounds, so the fleet kept
  // re-testing round 1's code while FINALIZE_HEAD_SHA and the reviewer advanced,
  // failing the gate forever (this backend is a process singleton). Storing one
  // entry per runId (replaced on SHA change) also bounds growth within a run.
  const bundleByRun = new Map<string, { sha: string; pending: Promise<WorktreeRef> }>();

  return {
    kind: 'remote',
    // Native (non-container) platforms the FLEET provides, independent of where
    // the Hub runs. The macOS runner-agent runs iOS jobs natively, so the fleet
    // advertises `darwin` by default (override via FINALIZE_FLEET_NATIVE_PLATFORMS).
    // This is what lets a Linux Hub accept `runs-on: macos-*` and enqueue it to
    // the macOS runner class instead of rejecting it on the coordinator's own
    // `process.platform`.
    nativeHostPlatforms: resolveFleetNativePlatforms(),
    // A `runs-on: macos-*` job is dispatched THROUGH this backend to a macOS
    // fleet agent that runs it natively — not on the Hub host.
    runsNativeJobsRemotely: true,
    async acquire(spec: JobClaimSpec): Promise<RunnerLease> {
      let worktreeRef: WorktreeRef | null = null;
      const timings: JobStartupTimings = {};
      const bundleStartedAt = now();
      if (store) {
        // Bundle once per (run, head SHA) — memoized so a round's shards share
        // it, busted when a new fix-round advances HEAD. Presign per-acquire so
        // each matrix shard gets a fresh-TTL credential-free download URL.
        const headSha = (spec.env?.FINALIZE_HEAD_SHA ?? spec.env?.GIT_COMMIT_SHA ?? '')
          .toString()
          .trim();
        let entry = bundleByRun.get(spec.runId);
        if (!entry || entry.sha !== headSha) {
          const pending = createBundle({
            worktreePath: spec.worktreePath,
            key: worktreeBundleKey(spec.orgId, spec.runId, headSha || undefined),
            store,
            // Pin the bundle to the validated commit so its content provably
            // matches FINALIZE_HEAD_SHA (not just "whatever HEAD is right now").
            rev: headSha || undefined,
          });
          entry = { sha: headSha, pending };
          bundleByRun.set(spec.runId, entry); // replaces any stale prior-round entry
          // A failed bundle must not answer the next attempt.
          const made = entry;
          pending.catch(() => {
            if (bundleByRun.get(spec.runId) === made) bundleByRun.delete(spec.runId);
          });
        }
        const baseRef = await entry.pending;
        const getUrl = store.presignGet ? await store.presignGet(baseRef.key) : null;
        worktreeRef = getUrl ? { ...baseRef, getUrl } : baseRef;
        timings.bundle = now() - bundleStartedAt;
      }
      const runsOn = spec.runsOn ?? '';
      const native = isMacosRunsOn(runsOn);
      const runnerClass =
        !native && spec.runnerClass ? spec.runnerClass : runnerClassForRunsOn(runsOn);
      const wire: RunnerJobWireSpec = {
        orgId: spec.orgId,
        projectId: spec.projectId,
        runId: spec.runId,
        jobId: spec.jobId,
        matrixKey: spec.matrixKey,
        image: spec.image,
        runsOn,
        native,
        composeProjectName: spec.composeProjectName,
        env: toEnvRecord(spec.env),
        visibility: spec.visibility,
        resourceProfile: spec.resourceProfile,
        minimalEnv: spec.minimalEnv,
        worktreeRef,
      };
      const queueJobId = enqueueRunnerJob({
        orgId: spec.orgId || 'default',
        projectId: spec.projectId || 'default',
        runId: spec.runId,
        jobId: spec.jobId,
        matrixKey: spec.matrixKey,
        image: spec.image,
        // Class-partition the queue so ONLY a macOS agent claims a macOS job (and
        // a Linux DinD agent never does). Default class for container/host jobs.
        runnerClass,
        specJson: JSON.stringify(wire),
        now: now(),
      });
      // Scale the agent fleet up to meet the new queue depth (fast ramp; the
      // periodic reconcile + scale-down-when-idle is handled by the scaler).
      void reconcileFleetCapacity();
      const enqueuedAt = now();
      const channel = createJobChannel(queueJobId, now);

      // Wait for an agent to claim (claim-time attach). Bring-up (worktree /
      // DinD) happens AFTER claim and must not block acquire — otherwise a hung
      // bring-up heartbeats the lease while Hub steps stay `queued` forever.
      // The timeout guards against a fleet that never comes up or has no
      // capacity for this job class. It is capped by the job's remaining run
      // budget so acquisition cannot keep a checks row queued longer than the
      // Finalize run itself.
      const timeoutMs = effectiveAcquireTimeoutMs(acquireTimeoutMs, spec.acquireTimeoutMs);
      // A job a stopping runner hands back before it started waits in the queue
      // again under the same limit, never past the run budget acquire was given.
      const runBudgetMs = spec.acquireTimeoutMs;
      channel.reclaimWindow = {
        timeoutMs,
        deadlineAt:
          typeof runBudgetMs === 'number' && Number.isFinite(runBudgetMs) && runBudgetMs > 0
            ? enqueuedAt + runBudgetMs
            : null,
        onTimeout: (returns, waitedMs) => {
          const detail = reclaimTimeoutDetail(spec.jobId, waitedMs, returns);
          reportRunnerJob({ jobId: queueJobId, state: 'lost', detail, now: now() });
          getJobChannel(queueJobId)?.fail(new Error(`runner agent lost — ${detail}`));
          removeJobChannel(queueJobId);
        },
      };
      // `ready` resolves on claim-time attach, REJECTS if the channel failed
      // before any attach. Map that rejection to a distinct "lost before attach"
      // detail so the loss surfaces immediately rather than after `timeoutMs`.
      let lostBeforeAttach: string | null = null;
      const attached = await Promise.race([
        channel.ready.then(
          () => true,
          (err: unknown) => {
            lostBeforeAttach = err instanceof Error ? err.message : String(err);
            return false;
          },
        ),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
      ]);
      if (!attached) {
        removeJobChannel(queueJobId);
        reportRunnerJob({
          jobId: queueJobId,
          state: 'lost',
          detail: lostBeforeAttach ?? 'no runner-agent claimed in time',
          now: now(),
        });
        throw new Error(
          lostBeforeAttach
            ? `runner-agent lost before attach for job ${spec.jobId} (${queueJobId}): ${lostBeforeAttach}`
            : `no runner-agent claimed job ${spec.jobId} (${queueJobId}) within ${timeoutMs}ms`,
        );
      }

      const claimedAt = channel.attachedAt ?? now();
      timings.queue_wait = claimedAt - enqueuedAt;
      const startup = channel.firstDispatch.then((at): JobStartupTimings | null =>
        at === null ? null : { ...timings, bringup: at - claimedAt, ...channel.bringup },
      );

      return {
        startup,
        spawnStep: ({ step, index, env, deadlineMs }: SpawnStepArgs) => {
          const spawned = channel.runStep(index, step.run, toEnvRecord(env), deadlineMs);
          // Loss-evidence seam: lets step-runner distinguish "the step overran
          // its deadline on a live runner" (genuine timeout, parked) from "the
          // runner died underneath the step" (Spot reclaim / crash — infra,
          // retried on a fresh agent) when no terminal event ever arrives.
          spawned.probeRunnerLoss = () => probeRunnerJobLoss(queueJobId, now());
          return spawned;
        },
        release: async () => {
          channel.finish();
          // Queue-level "the runner completed its lease" — the authoritative
          // pass/fail lives in the per-org run state written by runJobInstance.
          reportRunnerJob({ jobId: queueJobId, state: 'succeeded', now: now() });
          removeJobChannel(queueJobId);
        },
      };
    },
  };
}

/**
 * Stop Finalize → cancel every remote queue job for a run and unblock its
 * in-process channels. Called from the job runner when the run's CancelSignal
 * trips, so an already-dispatched shard does not keep running after the user
 * pressed Stop (which would also stall the orchestrator's wait for the checks
 * phase and leave the originating composer locked).
 *
 * For each affected job, in this order:
 *   - the queue row is flipped `cancelled` ({@link cancelRunnerJobsForRun}) so a
 *     `queued` shard is never claimed and a live agent tears down on its next
 *     poll (the removed channel makes that poll `410 gone`);
 *   - `channel.cancelInFlightSteps()` emits a `cancel` directive for every step
 *     currently in flight — this MUST run before `fail()`, because `fail()`
 *     settles the steps and the step-runner's own kill→`cancelStep` path
 *     short-circuits once a step is `settled`, so this is the only place the
 *     cancel directive reliably gets emitted on the run-cancel path;
 *   - `channel.fail(...)` then settles any in-flight step promise in THIS
 *     process so `runStepsSequence` returns immediately (rather than waiting out
 *     the step's hard deadline), which lets the phase — and the orchestrator's
 *     `cancelTerminal` — proceed;
 *   - the channel is disposed so the agent's next poll returns `410 gone`.
 *
 * Returns the number of jobs transitioned (0 when the run had no live remote
 * work). Best-effort and idempotent: a second call finds every row terminal.
 */
export function cancelRemoteJobsForRun(runId: string, now: number): number {
  const ids = cancelRunnerJobsForRun({ runId, now });
  for (const id of ids) {
    const channel = getJobChannel(id);
    if (channel) {
      try {
        // Emit the cancel directive BEFORE failing/disposing (see the note
        // above — fail() would otherwise short-circuit the step-runner's own
        // cancel emission).
        channel.cancelInFlightSteps('SIGTERM');
        channel.fail(new Error('finalize run cancelled by user'));
      } catch {
        /* best-effort — one bad channel must not block the rest */
      }
    }
    removeJobChannel(id);
  }
  return ids.length;
}

export const __test = { effectiveAcquireTimeoutMs, DEFAULT_ACQUIRE_TIMEOUT_MS };
