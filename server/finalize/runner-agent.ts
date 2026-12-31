/**
 * The pull-based runner agent that executes one Finalize job.
 *
 * Runs inside a fleet task. Loop: register → claim → materialize the worktree
 * bundle → start a fresh DinD container (via the SHARED runner-exec-args, for
 * local/remote parity) → poll for run_step directives, exec each into the
 * container while streaming stdout/stderr back, report each exit code → on a
 * `finish` directive (or 410 = channel gone) tear the container down and exit.
 *
 * The job loop takes injected `transport` + `docker`.
 * `realDockerOps`/`httpTransport`/`runAgentMain` wire the production implementations.
 */
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import path from 'path';
import {
  buildExecJobStep,
  sanitizeJobContainerName,
  withJunitDirPrepare,
} from './runner-exec-args.js';
import { startJobContainer, stopJobContainer } from './job-container.js';
import {
  startHostSampler,
  type JobResourceSummary,
  type RunningSampler,
} from './job-resource-sampler.js';
import { parseProductionResources } from '../preview/production-app-size.js';
import { isProductionHostClass } from './runner-images.js';
import type { RunnerDirective } from './runner-job-channel.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';
import {
  DEV_SERVER_ENVIRONMENT_CAPABILITY,
  ENVIRONMENT_CAPABILITY,
  PRODUCTION_BUILD_CAPABILITY,
} from './runner-fleet-constants.js';
import { runDockerCommand } from '../preview/docker-run.js';
import { maskedOutput, secretValuesFromEnv } from '../secret-env.js';
import {
  createAgentLeftovers,
  createWorkspaceLock,
  type AgentPreparation,
} from './runner-agent-leftovers.js';
import { LocalDirBundleStore, materializeWorktree, type BundleStore } from './worktree-bundle.js';
import {
  ecsTaskProtection,
  noopTaskProtection,
  type TaskProtection,
} from './ecs-task-protection.js';
import {
  checkRebalanceRecommendation,
  checkSpotInterruption,
  drainOnRebalanceEnabled,
} from './spot-interruption.js';
import {
  chownWorktreeForJobRunner,
  clearWorktreeDestForRematerialize,
} from './worktree-job-ownership.js';
import {
  realEnvironmentDockerOps,
  runAgentEnvironment,
  type EnvironmentTransport,
} from './runner-agent-environment.js';
import {
  createProductionHost,
  realProductionDocker,
  runProductionHostJob,
  superviseProductionHost,
  type ProductionDocker,
  type ProductionHostTransport,
} from './runner-agent-production.js';
import {
  createProductionObserver,
  observeProductionHost,
  type ObservationTransport,
} from './runner-agent-production-observe.js';
import { runAgentProductionBuild } from './runner-agent-production-build.js';
import { timePhase, type AgentBringupTimings } from './job-startup.js';

export interface AgentLogFrame {
  seq: number;
  stepIndex: number;
  stream: 'stdout' | 'stderr';
  data: string;
}

export type AgentPollResult = RunnerDirective | { type: 'idle' } | { type: 'gone' };

export interface HeartbeatResult {
  gone: boolean;
  /** The Hub, or something in front of it, answered with an error. */
  refused?: boolean;
}

export interface AgentTransport {
  claim(): Promise<{ jobId: string; spec: RunnerJobWireSpec } | null>;
  poll(jobId: string): Promise<AgentPollResult>;
  postLogs(jobId: string, frames: AgentLogFrame[]): Promise<void>;
  postStepResult(jobId: string, stepIndex: number, exitCode: number | null): Promise<void>;
  postFinish(
    jobId: string,
    exitCode: number,
    resourceSummary?: JobResourceSummary | null,
    /** Environment jobs: container, volume and checkout were verified gone. */
    opts?: { cleanupConfirmed?: boolean },
  ): Promise<void>;
  /**
   * Extend the job's lease while it's alive (called on a background timer).
   * `spotInterruption` is set true once the agent's IMDS poll detects a pending
   * EC2 Spot reclaim, so the Hub can stamp the job and later classify its lost
   * lease as `spot_reclaimed` rather than a generic crash.
   *
   * Resolves `{ gone: true }` when the Hub says the job is no longer live
   * (requeued on a spot notice, reaped, or cancelled): the agent must kill the
   * running step instead of finishing a duplicate whose result is discarded.
   */
  heartbeat(jobId: string, spotInterruption?: boolean): Promise<HeartbeatResult | void>;
  /**
   * Report that this agent could not run the claimed job to completion (a throw
   * out of `runAgentJob` — worktree materialize error, inner dockerd never ready,
   * image pull failure, …). The Hub fails the job channel (unblocking the waiting
   * acquire/step immediately → infra_error → retry on a fresh agent) and marks the
   * queue row terminal, so the job is recovered NOW instead of waiting out the
   * lease reaper. Best-effort — the lease reaper is still the backstop if the
   * agent dies so hard it can't make this call.
   */
  reportError(
    jobId: string,
    detail: string,
    opts?: { returnedBeforeStart?: boolean },
  ): Promise<void>;
  /**
   * Report how long each bring-up phase took, once, before the first poll.
   * Telemetry only: callers ignore failures (an older Hub answers 404).
   */
  postBringup?(jobId: string, timings: AgentBringupTimings): Promise<void>;
}

/** The Hub does not accept this agent's token (expired, or signed with another secret). */
export class AgentTokenRejectedError extends Error {
  constructor(what: string) {
    super(`${what} failed: 401`);
    this.name = 'AgentTokenRejectedError';
  }
}

export interface AgentDocker {
  startContainer(spec: RunnerJobWireSpec, workspaceMount: string): Promise<string>;
  execStep(
    containerName: string,
    run: string,
    env: Record<string, string>,
    onLog: (stream: 'stdout' | 'stderr', data: string) => void,
    /**
     * Aborted when the step must stop before its own exit: the local hard
     * deadline lapsed, or the Hub asked to cancel/finish (delivered to the
     * concurrent watch poll). The implementation must kill the exec child so a
     * hung or runaway step is actually terminated — this is the ONLY place the
     * container exec can be stopped.
     */
    signal?: AbortSignal,
  ): Promise<number>;
  stopContainer(containerName: string): Promise<void>;
}

/**
 * Exit code the agent reports when it kills a step locally because its hard
 * wall-clock deadline lapsed. 124 mirrors GNU `timeout(1)` so the Hub's failure
 * classification and the human reading the log see an unambiguous timeout, not a
 * generic non-zero exit.
 */
export const STEP_DEADLINE_EXIT_CODE = 124;

/**
 * Backstop ceiling (ms) applied to a step whose `run_step` directive carries no
 * `deadlineMs` (older Hub, or a directive that omitted it). Matches the Hub's
 * `STEP_SPAWN_HARD_TIMEOUT_MS` so the agent never runs a step truly unbounded —
 * the invariant this whole path exists to guarantee. The Hub normally sends a
 * tighter, budget-derived deadline that wins over this.
 */
export const DEFAULT_STEP_DEADLINE_MS = 60 * 60 * 1_000;

/**
 * Hard ceiling for worktree materialize + DinD start BEFORE the agent polls for
 * directives. Claim already attached the Hub channel (so steps can leave
 * `queued`), but a hung bring-up would otherwise heartbeat forever while never
 * draining `run_step`. Override with FINALIZE_RUNNER_BRINGUP_DEADLINE_MS.
 */
export const DEFAULT_BRINGUP_DEADLINE_MS = 3 * 60 * 1_000;

/**
 * A bring-up deadline is fatal to this runner process. Promise.race cannot stop
 * the timed-out materialize/container-start promise, so the agent must recycle
 * instead of claiming another job against the same workspace and DinD daemon.
 */
export class RunnerBringupTimeoutError extends Error {
  constructor(public readonly deadlineMs: number) {
    super(
      `runner bring-up (worktree + DinD) exceeded ${deadlineMs}ms; recycling before directive poll`,
    );
    this.name = 'RunnerBringupTimeoutError';
  }
}

export function readBringupDeadlineMs(
  env: NodeJS.ProcessEnv = process.env,
  fallback: number = DEFAULT_BRINGUP_DEADLINE_MS,
): number {
  const raw = env.FINALIZE_RUNNER_BRINGUP_DEADLINE_MS?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1_000 ? n : fallback;
}

/** Reject if `work` does not settle within `deadlineMs` (bring-up hard ceiling). */
export async function withBringupDeadline<T>(
  deadlineMs: number,
  work: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RunnerBringupTimeoutError(deadlineMs));
        }, deadlineMs);
        if (typeof (timer as { unref?: () => void }).unref === 'function') {
          (timer as { unref: () => void }).unref();
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Per-attempt timeout for critical posts (step-result, finish) and the fatal
 * error report. A hung fetch is indistinguishable from a lost message — without
 * a bound the agent would sit in `await fetch` forever instead of recycling.
 */
export const CRITICAL_POST_TIMEOUT_MS = 15_000;
// The bring-up report is telemetry sent before the first poll, so a slow Hub
// must not hold up the job's first step for long.
const BRINGUP_POST_TIMEOUT_MS = 5_000;

/** Max attempts for critical-message delivery (step-result / finish). */
export const CRITICAL_DELIVERY_ATTEMPTS = 5;

/** Base backoff between critical-delivery attempts (doubles per retry). */
export const CRITICAL_DELIVERY_BASE_DELAY_MS = 1_000;

/**
 * Deliver a critical agent→Hub message with bounded exponential-backoff
 * retries. The step-result and finish posts are the ONLY messages the Hub's
 * in-flight step promises settle on; a single unretried fetch (the historical
 * behavior) turned any transient blip — one dropped response, one LB 502, one
 * hung socket — into a run stuck `running` for the full Hub-side hard timeout
 * while the agent's heartbeat kept the lease alive (tests that passed in
 * under a second left the step row `running` for 44 minutes).
 *
 * Throws after the final attempt: the caller aborts the job, its heartbeat
 * stops, the lease expires, and the Hub's lease reaper settles the step as a
 * retryable infra failure — converting a silent zombie into a bounded one.
 */
export async function deliverCritical(
  what: string,
  attempt: () => Promise<void>,
  opts?: { attempts?: number; baseDelayMs?: number },
): Promise<void> {
  const attempts = Math.max(1, opts?.attempts ?? CRITICAL_DELIVERY_ATTEMPTS);
  const baseDelayMs = opts?.baseDelayMs ?? CRITICAL_DELIVERY_BASE_DELAY_MS;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await attempt();
      return;
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        const delayMs = baseDelayMs * 2 ** i;
        console.error(
          `[runner-agent] ${what} delivery failed (attempt ${i + 1}/${attempts}): ${
            err instanceof Error ? err.message : String(err)
          } — retrying in ${delayMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw new Error(
    `${what} delivery failed after ${attempts} attempts: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

/**
 * Run a single claimed job to completion. Returns the per-step exit codes.
 * Control flow over the injected transport/docker — the unit of test.
 */
export async function runAgentJob(args: {
  jobId: string;
  spec: RunnerJobWireSpec;
  workspaceDir: string;
  transport: AgentTransport;
  docker: AgentDocker;
  materialize?: (spec: RunnerJobWireSpec, destPath: string) => Promise<void>;
  /**
   * Wipe a leftover worktree dest before rematerialize (`sudo rm -rf`).
   * Injectable for tests; defaults to {@link clearWorktreeDestForRematerialize}.
   */
  clearJobWorktreeDest?: (destPath: string) => Promise<void>;
  /**
   * Align materialized worktree ownership with the job container's `runner`
   * (uid 1000). Injectable for tests; defaults to {@link chownWorktreeForJobRunner}.
   */
  ensureJobWorktreeOwnership?: (destPath: string) => Promise<void>;
  logFlushMs?: number;
  heartbeatMs?: number;
  /**
   * Cadence of the IMDS Spot-interruption probe. Deliberately faster than the
   * heartbeat (default 5s vs 30s) so a 2-minute reclaim notice is caught well
   * within its window even when heavy step-log streaming stretches the slower
   * heartbeat tick. Runs on its OWN interval — decoupled from lease renewal so a
   * slow/hung metadata probe can never delay a heartbeat (which would risk the
   * very `lease expired` reaping this aims to prevent).
   */
  spotProbeMs?: number;
  /** Override {@link DEFAULT_BRINGUP_DEADLINE_MS} for tests. */
  bringupDeadlineMs?: number;
  protection?: TaskProtection;
  /**
   * Starts the host resource sampler for this job. Injectable for tests;
   * defaults to the real `/proc`-backed sampler. Returns a no-op handle on
   * platforms without `/proc` so the agent never crashes off-Linux.
   */
  startSampler?: () => RunningSampler;
  /**
   * Probe for a pending EC2 Spot interruption (IMDS). Injectable for tests;
   * defaults to the real IMDSv2 probe, which is a fast no-op off EC2. Returns
   * true once a 2-minute reclaim notice is observed.
   */
  checkSpot?: () => Promise<boolean>;
  /**
   * Aborted when the task gets SIGTERM. The job keeps running (task protection
   * should keep a busy task alive), but if the stop is Spot-driven the Hub is
   * told right away so the loss is classified as a Spot reclaim.
   */
  shutdown?: AbortSignal;
  /** Why the task is stopping; defaults to {@link stopIsSpotDriven}. Injectable for tests. */
  checkStopIsSpot?: () => Promise<boolean>;
  /**
   * Retry knobs for critical-message delivery (step-result / finish posts).
   * Injectable so tests exercise the retry loop without real backoff waits.
   */
  delivery?: { attempts?: number; baseDelayMs?: number };
}): Promise<{ stepExits: Array<{ stepIndex: number; exitCode: number | null }> }> {
  const { jobId, spec, transport, docker } = args;
  const protection = args.protection ?? noopTaskProtection();
  const checkSpot = args.checkSpot ?? (async () => (await checkSpotInterruption()).pending);
  // Sticky: once IMDS reports a reclaim notice it never un-reports, and the Hub
  // stamp is one-way, so we keep telling the Hub on every heartbeat until the
  // instance dies. Avoids a race where one report is lost to a transient blip.
  let spotInterruption = false;
  // Shield this ECS task from deployment / scale-in termination while it owns the
  // job. A killed agent strands the shard (lease expires → reaper marks it `lost`)
  // and hangs the waiting session; protection makes a rolling deploy wait for the
  // job instead of SIGKILLing it. Best-effort — protection errors must NEVER fail
  // the job (a non-ECS host returns a no-op; a transient API blip retries below).
  void protection.set(true).catch(() => {});
  const unref = (t: ReturnType<typeof setInterval>): void => {
    if (typeof (t as { unref?: () => void }).unref === 'function') {
      (t as { unref: () => void }).unref();
    }
  };
  // Background heartbeat for the WHOLE job — through worktree materialize, DinD
  // startup, and long/silent steps — so the Hub's lease never expires under a
  // live agent (which would let the reaper mark it lost and the scaler kill it).
  // The same tick re-arms task protection before its bounded expiry lapses. It
  // reports the latest sticky spot flag but NEVER awaits the IMDS probe: lease
  // renewal must not ride on a metadata round-trip that could stall and trigger
  // the spurious reaping this whole path exists to avoid.
  // Set once a heartbeat comes back 410. The step in flight (if any) is killed
  // through its AbortController and the directive loop exits, so a shard the
  // Hub already requeued elsewhere doesn't keep running beside its replacement.
  let jobGone = false;
  let currentStep: AbortController | null = null;
  const sendHeartbeat = (spot: boolean): void => {
    void transport
      .heartbeat(jobId, spot)
      .then((r) => {
        if (!r || !r.gone || jobGone) return;
        jobGone = true;
        console.log(`[runner-agent] Hub reports job ${jobId} is no longer live — stopping it`);
        currentStep?.abort();
      })
      .catch(() => {});
  };
  const heartbeat = setInterval(() => {
    sendHeartbeat(spotInterruption);
    void protection.set(true).catch(() => {});
  }, args.heartbeatMs ?? 30_000);
  unref(heartbeat);
  // IMDS Spot-interruption probe on its OWN, faster cadence. Decoupling it from
  // the heartbeat gives many more detection chances inside the 2-minute reclaim
  // window even when the slower heartbeat tick is stretched by heavy step-log
  // streaming. On the FIRST detection we set the sticky flag AND fire an
  // out-of-band heartbeat carrying it, so the Hub stamps `spot_interruption_at`
  // immediately — and can later classify the lost lease as `spot_reclaimed`
  // (the generous retry-generation cap) — instead of waiting up to a full
  // heartbeat interval the reclaimed instance may not have left. Sticky: once
  // detected we stop probing (the heartbeat keeps re-reporting the flag).
  //
  // In-flight guard: a slow or hung IMDS round-trip can outlast `spotProbeMs`,
  // so skip any tick while a previous probe is still pending. Without this, a
  // stalled metadata service would let ticks pile up unbounded pending
  // `checkSpot()` calls for the lifetime of a long job — the exact resource leak
  // that decoupling the probe from the heartbeat could otherwise introduce.
  let probeInFlight = false;
  const spotProbe = setInterval(() => {
    if (spotInterruption || probeInFlight) return;
    probeInFlight = true;
    void checkSpot()
      .then((pending) => {
        if (!pending || spotInterruption) return;
        spotInterruption = true;
        sendHeartbeat(true);
      })
      .catch(() => {})
      .finally(() => {
        probeInFlight = false;
      });
  }, args.spotProbeMs ?? 5_000);
  unref(spotProbe);
  const onShutdown = (): void => {
    if (spotInterruption) return;
    void (args.checkStopIsSpot ?? stopIsSpotDriven)()
      .then((spot) => {
        if (!spot || spotInterruption) return;
        console.log(
          `[runner-agent] stopping for a Spot reclaim; reporting job ${jobId} as reclaimed`,
        );
        spotInterruption = true;
        sendHeartbeat(true);
      })
      .catch(() => {});
  };
  if (args.shutdown?.aborted) onShutdown();
  else args.shutdown?.addEventListener('abort', onShutdown, { once: true });
  // Host resource sampler runs for the WHOLE job (materialize, DinD startup,
  // every step). Because the fleet reserves ~the whole box per task (one job
  // per host), host memory == job memory — see job-resource-sampler.ts.
  const sampler: RunningSampler = (args.startSampler ?? startHostSampler)();
  const stepExits: Array<{ stepIndex: number; exitCode: number | null }> = [];
  try {
    // Materialize + run in a SUBDIR of the shared workspace, never the workspace
    // root itself: that root (/finalize-ws) is a bind-mount point — it can't be
    // rmdir'd, and materializeWorktree clears its dest before cloning.
    const jobWorkspace = path.join(args.workspaceDir, 'repo');
    const bringupDeadlineMs = args.bringupDeadlineMs ?? readBringupDeadlineMs();
    const bringup: AgentBringupTimings = {};
    const containerName = await withBringupDeadline(bringupDeadlineMs, async () => {
      // Prior jobs leave other-uid / root files under /finalize-ws/repo; wipe with
      // sudo first so materialize's fs.rm cannot EACCES and strand the shard.
      await timePhase(bringup, 'clear_workspace', () =>
        (args.clearJobWorktreeDest ?? clearWorktreeDestForRematerialize)(jobWorkspace),
      );
      if (spec.worktreeRef && args.materialize) {
        const materialize = args.materialize;
        await timePhase(bringup, 'materialize', () => materialize(spec, jobWorkspace));
        // Agent image and job image can disagree on `runner`'s uid during a
        // rollout (agent on :main → 1001, job on a pinned build → 1000). Without
        // this, npm ci / venv mkdir EACCES across every shard. Only chown when we
        // just materialized the tree: `clear` already `sudo rm -rf`'d the dest, so
        // if materialize was skipped the path does not exist and `sudo chown -R`
        // hard-errors ("No such file or directory"), marking the shard agent_lost
        // instead of letting startContainer surface a real error.
        //
        // DinD only: this aligns bind-mount ownership with the container's
        // `runner` uid. A NATIVE (macOS) runner runs steps in-place as its own
        // user — there is no container uid to match, and chowning to uid 1000
        // would be wrong on macOS — so skip it.
        if (!spec.native) {
          await timePhase(bringup, 'chown', () =>
            (args.ensureJobWorktreeOwnership ?? chownWorktreeForJobRunner)(jobWorkspace),
          );
        }
      }
      return timePhase(bringup, 'container_start', () => docker.startContainer(spec, jobWorkspace));
    });
    if (transport.postBringup) {
      await transport.postBringup(jobId, bringup).catch(() => {});
    }
    let seq = 0;
    try {
      for (;;) {
        if (jobGone) break;
        const d = await transport.poll(jobId);
        if (d.type === 'idle') continue;
        if (d.type === 'finish' || d.type === 'gone') break;
        if (d.type === 'cancel') continue; // no step in flight here; nothing to cancel
        // run_step: exec under a LOCAL hard deadline, streaming logs (batched),
        // then report the exit code.
        const buffer: AgentLogFrame[] = [];
        const flush = async (): Promise<void> => {
          if (buffer.length === 0) return;
          await transport.postLogs(jobId, buffer.splice(0));
        };
        const timer = setInterval(() => void flush(), args.logFlushMs ?? 200);

        // The step MUST be stoppable from outside its own exit: this agent is the
        // ONLY machine that can kill the container. Without a local deadline a hung
        // or runaway step pins us in execStep forever while the background
        // heartbeat keeps the lease fresh — so the Hub's lease reaper never fires
        // and the whole run hangs indefinitely. The Hub-side per-step timeout only
        // QUEUES a `cancel` directive, which the agent can't read mid-step (it
        // isn't polling while a step runs), so it can't stop a remote step on its
        // own. Enforcing the SAME budget-derived deadline here is what finally makes
        // the per-step ceiling effective for remote jobs. The AbortController is the
        // kill switch; execStep kills the exec child when it trips.
        const ac = new AbortController();
        currentStep = ac;
        if (jobGone) ac.abort();
        const deadlineMs =
          d.deadlineMs && d.deadlineMs > 0 ? d.deadlineMs : DEFAULT_STEP_DEADLINE_MS;
        let deadlineHit = false;
        const deadline = setTimeout(() => {
          deadlineHit = true;
          ac.abort();
        }, deadlineMs);
        unref(deadline);

        const shown = maskedOutput(secretValuesFromEnv(d.env), (stream, data) => {
          buffer.push({ seq: seq++, stepIndex: d.stepIndex, stream, data });
        });
        let exitCode: number | null;
        try {
          exitCode = await docker.execStep(containerName, d.run, d.env, shown.write, ac.signal);
        } finally {
          currentStep = null;
          clearTimeout(deadline);
          clearInterval(timer);
          shown.end();
          await flush();
        }
        // The Hub dropped the job mid-step: nobody is waiting on this result,
        // so skip the step-result retries and go straight to teardown.
        if (jobGone) {
          stepExits.push({ stepIndex: d.stepIndex, exitCode });
          break;
        }
        // A killed step reports a deterministic terminal code so the Hub's
        // runSingleStep resolves on the reported exit (instead of waiting on one
        // that never comes) and the failure is classified as a timeout, not a
        // generic non-zero exit.
        if (deadlineHit) {
          buffer.push({
            seq: seq++,
            stepIndex: d.stepIndex,
            stream: 'stderr',
            data: `\n[runner-agent] step ${d.stepIndex} exceeded its ${Math.round(
              deadlineMs / 1000,
            )}s deadline — killed\n`,
          });
          await flush();
          exitCode = STEP_DEADLINE_EXIT_CODE;
        }
        stepExits.push({ stepIndex: d.stepIndex, exitCode });
        // Critical delivery: retried with backoff, throws when exhausted. The
        // throw aborts the job loop (heartbeats stop → lease expires → the
        // Hub's lease reaper settles the step) instead of silently continuing
        // with the Hub still awaiting a result that will never arrive.
        await deliverCritical(
          `step-result (job=${jobId} step=${d.stepIndex})`,
          () => transport.postStepResult(jobId, d.stepIndex, exitCode),
          args.delivery,
        );
      }
    } finally {
      await docker.stopContainer(containerName);
      const summary = sampler.stop();
      if (summary) logJobResourceSummary(jobId, spec, summary);
      // Finish is the Hub's straggler-settling signal (channel.onFinish exits
      // any step still pending), so it gets the same retried delivery. But we
      // are in a finally: throwing here would mask the original step error, so
      // an exhausted retry only logs — the stopped heartbeat + lease reaper is
      // the backstop that surfaces the loss Hub-side either way.
      try {
        await deliverCritical(
          `finish (job=${jobId})`,
          () => transport.postFinish(jobId, 0, summary),
          args.delivery,
        );
      } catch (err) {
        console.error(
          `[runner-agent] ${err instanceof Error ? err.message : String(err)} — ` +
            'job teardown continues; the Hub lease reaper will settle any pending steps',
        );
      }
    }
  } finally {
    // Cleanup-safe: if the container never started (inner finally skipped),
    // this clears the sampler's timer. Double-stop is harmless.
    sampler.stop();
    clearInterval(heartbeat);
    clearInterval(spotProbe);
    args.shutdown?.removeEventListener('abort', onShutdown);
    // Job done (or failed): release protection so deploys / scale-to-zero can
    // replace this now-idle task. Awaited so the next claim can't race a deploy
    // that's waiting on this task to drain. Still best-effort — expiry is the
    // backstop if the clear can't reach the control plane.
    await protection.set(false).catch(() => {});
  }
  return { stepExits };
}

/**
 * Greppable one-line summary, mirrored on the Hub side by the finish route's
 * `[finalize-job-resources]` log. Runner-side copy lands in the fleet task logs.
 */
function logJobResourceSummary(
  jobId: string,
  spec: RunnerJobWireSpec,
  s: JobResourceSummary,
): void {
  const gb = (b: number): string => (b / 1024 / 1024 / 1024).toFixed(2);
  const cpu = (n: number | null): string => (n === null ? '?' : String(n));
  console.log(
    `[finalize-job-resources] queueJob=${jobId} run=${spec.runId} job=${spec.jobId} ` +
      `matrix=${spec.matrixKey} peak_mem=${gb(s.peakMemBytes)}GB/${gb(s.memTotalBytes)}GB ` +
      `peak_cpu=${cpu(s.peakCpuPercent)}% avg_cpu=${cpu(s.avgCpuPercent)}% ` +
      `samples=${s.samples} dur=${Math.round(s.durationMs / 1000)}s`,
  );
}

// Production implementations

const JOB_LABELS = (spec: RunnerJobWireSpec): Record<string, string> => ({
  'agent-hub.finalize.run_id': spec.runId,
  'agent-hub.finalize.job_id': spec.jobId,
  'agent-hub.finalize.matrix_key': spec.matrixKey,
});

export function realDockerOps(): AgentDocker {
  return {
    async startContainer(spec, workspaceMount) {
      const containerName = sanitizeJobContainerName(spec.runId, spec.jobId, spec.matrixKey);
      await startJobContainer({
        containerName,
        image: spec.image,
        worktreePath: workspaceMount,
        workspaceMount,
        composeProjectName: spec.composeProjectName,
        env: spec.env,
        labels: JOB_LABELS(spec),
        visibility: spec.visibility,
        resourceProfile: spec.resourceProfile,
        // Deploy jobs (minimalEnv) never seed the container from the fleet box's
        // process.env. The per-step exec (buildExecJobStep) already builds
        // env from only the delivered step env, so the remote path matches the
        // local backend's baseEnvOnly isolation end-to-end.
        baseEnvOnly: spec.minimalEnv,
      });
      return containerName;
    },
    execStep(containerName, run, env, onLog, signal) {
      return runExecStepChild({
        ...buildExecJobStep({ containerName, run, env }),
        onLog,
        signal,
      });
    },
    async stopContainer(containerName) {
      await stopJobContainer(containerName);
    },
  };
}

/**
 * Env-name PREFIXES stripped from the host env before a NATIVE step runs.
 *
 *   - `FINALIZE_RUNNER_` / `FINALIZE_FLEET_` / `FINALIZE_WORKTREE_` — the agent's
 *     control-plane config, including `FINALIZE_RUNNER_FLEET_TOKEN` and
 *     `FINALIZE_RUNNER_TOKEN_SECRET`. A repository step must NEVER see these: the
 *     fleet token would let a malicious step register rogue agents and claim other
 *     tenants' jobs. (The DinD path is isolated by the container; a native step
 *     runs in the agent's own process env, so it must be scrubbed explicitly.)
 *   - `AWS_` — the agent host's ambient cloud credentials. A job that genuinely
 *     needs AWS access receives scoped creds through its OWN delivered step env
 *     (project secrets), which is merged AFTER this and wins.
 */
export const NATIVE_ENV_BLOCK_PREFIXES = [
  'FINALIZE_RUNNER_',
  'FINALIZE_FLEET_',
  'FINALIZE_WORKTREE_',
  'AWS_',
] as const;

/** Exact env names (ambient host credentials) stripped before a native step. */
export const NATIVE_ENV_BLOCK_EXACT = new Set<string>([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
]);

/**
 * Build the environment for a NATIVE step: the agent host env with runner-control
 * and host-credential variables removed, then the job's own (trusted, Hub-
 * delivered) step env merged over it.
 *
 * Native steps run directly in the agent's process environment — there is no
 * container boundary — so without this scrub any repository step could read the
 * fleet token / host cloud keys and exfiltrate them. The step env is delivered by
 * the Hub (project secrets, matrix vars) and is the intended, auditable channel
 * for anything a job legitimately needs, so it is applied last and wins.
 */
export function sanitizeNativeStepEnv(
  base: NodeJS.ProcessEnv,
  stepEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (NATIVE_ENV_BLOCK_EXACT.has(key)) continue;
    if (NATIVE_ENV_BLOCK_PREFIXES.some((p) => key.startsWith(p))) continue;
    out[key] = value;
  }
  for (const [key, value] of Object.entries(stepEnv)) out[key] = value;
  return out;
}

/**
 * Secrets removed from the AGENT'S OWN `process.env` at startup.
 *
 * ROOT CAUSE (why the per-step child scrub isn't enough): native steps run under
 * the same OS user as this long-lived agent, so they can read the PARENT's
 * environment (`ps eww -p $PPID`, `/proc/<ppid>/environ`) and recover the fleet
 * token even though the child's env was sanitized. The only durable fix is to
 * not keep the secret in this process's environment at all — capture what we
 * need into locals at startup, then delete it here.
 *
 * Prefixes: `AWS_` (host cloud creds — the agent never needs them; it fetches
 * worktrees via presigned URLs). Exacts: the fleet token + token secret, plus the
 * ambient host tokens in {@link NATIVE_ENV_BLOCK_EXACT}.
 */
const AGENT_SECRET_ENV_PREFIXES = ['AWS_'] as const;
const AGENT_SECRET_ENV_EXACT = new Set<string>([
  'FINALIZE_RUNNER_FLEET_TOKEN',
  'FINALIZE_RUNNER_TOKEN_SECRET',
  ...NATIVE_ENV_BLOCK_EXACT,
]);

/**
 * Delete the fleet token + host credentials from the agent process environment.
 * Idempotent; safe to call once at startup AFTER {@link resolveFleetToken} has
 * captured the token into a local. Exported for tests.
 */
export function scrubAgentProcessEnvSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (
      AGENT_SECRET_ENV_EXACT.has(key) ||
      AGENT_SECRET_ENV_PREFIXES.some((p) => key.startsWith(p))
    ) {
      delete env[key];
    }
  }
}

/**
 * Resolve the shared fleet token for registration.
 *
 * Prefer `FINALIZE_RUNNER_FLEET_TOKEN_FILE` (a path to a file holding the token):
 * a file-delivered secret is never placed in the process environment block, so it
 * cannot be recovered from `ps eww` / `/proc/<pid>/environ` at all — the strongest
 * form of the fix, recommended for the native macOS runner. Falls back to the
 * `FINALIZE_RUNNER_FLEET_TOKEN` env var (scrubbed from `process.env` right after
 * this returns) for back-compat. Exported for tests.
 */
export function resolveFleetToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.FINALIZE_RUNNER_FLEET_TOKEN_FILE?.trim();
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim() || undefined;
    } catch (err) {
      throw new Error(
        `failed to read FINALIZE_RUNNER_FLEET_TOKEN_FILE (${file}): ${(err as Error).message}`,
      );
    }
  }
  return env.FINALIZE_RUNNER_FLEET_TOKEN;
}

/**
 * The NATIVE runner executor — the actual "Mac Finalize Runner".
 *
 * A macOS runner-agent cannot use DinD (Xcode/iOS toolchains don't run in a
 * Linux container, and Docker Desktop on macOS can't run macOS containers). So
 * instead of starting a job container and `docker exec`-ing steps into it, this
 * executor runs each step DIRECTLY on the agent host, in the materialized
 * worktree, inheriting the runner's toolchain environment. It satisfies the same
 * `AgentDocker` seam so the whole claim → poll → run_step → report agent loop is
 * reused unchanged; only how a step is executed differs.
 *
 *   - `startContainer` is a no-op that returns the workspace path (used as the
 *     step cwd — the "container name" slot carries the working directory).
 *   - `execStep` runs `bash -euo pipefail -c <run>` in that cwd with the host
 *     env folded under the step env (so `xcodebuild`, `xcrun`, `fastlane`, and
 *     Node are found on PATH), reusing `runExecStepChild` for streaming, the
 *     local deadline abort, and process-group kill.
 *   - `stopContainer` is a no-op — there is nothing to tear down.
 *
 * `spawnFn` is injectable so tests exercise the executor without spawning.
 */
export function nativeHostOps(opts?: { spawnFn?: typeof spawn }): AgentDocker {
  return {
    async startContainer(_spec, workspaceMount) {
      return workspaceMount;
    },
    execStep(cwd, run, env, onLog, signal) {
      return runExecStepChild({
        argv: ['bash', '-euo', 'pipefail', '-c', withJunitDirPrepare(run, env)],
        cwd,
        // Host toolchain env (PATH to Xcode, Homebrew, Node) MINUS runner-control
        // and host-credential vars (fleet token, AWS keys, …), then the job's own
        // delivered step env merged over it. Without the scrub a repository step
        // could read the fleet token and register rogue agents — there is no
        // container boundary on the native path. See sanitizeNativeStepEnv.
        env: sanitizeNativeStepEnv(process.env, env),
        onLog,
        ...(signal ? { signal } : {}),
        ...(opts?.spawnFn ? { spawnFn: opts.spawnFn } : {}),
      });
    },
    async stopContainer() {
      // No container to remove — native steps ran directly in the worktree.
    },
  };
}

/**
 * Grace (ms) after a step's process EXITS before we stop waiting for its stdio
 * to flush. We resolve on process exit, not on stdout `close`: a leftover child
 * that inherited the exec's stdout/stderr can hold those pipes open long after
 * the step's main command exited, and waiting on `close` would hang us there
 * (GHA reaps such leftovers at job teardown rather than blocking the step). We
 * take the exit code, give the streams this brief window to drain buffered
 * output, then proceed regardless — anything still alive is reclaimed when the
 * job container is force-removed.
 */
export const STEP_EXIT_DRAIN_GRACE_MS = 2_000;

/** Grace (ms) between SIGTERM and SIGKILL when force-killing a step. */
export const STEP_KILL_GRACE_MS = 2_000;

/**
 * Run a step's child process to completion, returning its exit code.
 *
 * Two GHA-parity behaviors live here:
 *   1. **Resolve on process exit, not stdio close** (see STEP_EXIT_DRAIN_GRACE_MS)
 *      so a lingering pipe-holder can't wedge a step whose command already exited.
 *   2. **Process-GROUP termination on abort** — the child is spawned `detached`
 *      so it leads its own group; an abort SIGTERMs (then SIGKILLs) the whole
 *      group, killing the `docker exec` client plus anything it forked, rather
 *      than signalling only the leader.
 *
 * `spawnFn` is injectable for unit tests (defaults to the real `child_process`
 * spawn); tests pass a fake child so no real process is spawned.
 */
export function runExecStepChild(args: {
  argv: string[];
  onLog: (stream: 'stdout' | 'stderr', data: string) => void;
  signal?: AbortSignal;
  spawnFn?: typeof spawn;
  exitDrainGraceMs?: number;
  killGraceMs?: number;
  /**
   * Working directory / environment for the spawned child. Unused by the DinD
   * path (cwd + env live INSIDE the container via `docker exec` flags), set by
   * the NATIVE executor so a macOS step runs in the materialized worktree with
   * the runner's toolchain env.
   */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<number> {
  const spawnFn = args.spawnFn ?? spawn;
  const exitDrainGraceMs = args.exitDrainGraceMs ?? STEP_EXIT_DRAIN_GRACE_MS;
  const killGraceMs = args.killGraceMs ?? STEP_KILL_GRACE_MS;
  return new Promise<number>((resolve, reject) => {
    const child = spawnFn(args.argv[0], args.argv.slice(1), {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      ...(args.cwd ? { cwd: args.cwd } : {}),
      ...(args.env ? { env: args.env } : {}),
    });
    child.stdout?.on('data', (d) => args.onLog('stdout', d.toString()));
    child.stderr?.on('data', (d) => args.onLog('stderr', d.toString()));

    let settled = false;
    const cleanupSignal = (): void => {
      if (args.signal) args.signal.removeEventListener('abort', onAbort);
    };
    const done = (code: number): void => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(code);
    };
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    });
    // Exit fires when the process terminates; close fires after its stdio drains.
    // Prefer close (full output) but never wait past the grace window for it.
    child.on('exit', (code) => {
      const exit = code ?? -1;
      let drained = false;
      const finish = (): void => {
        if (drained) return;
        drained = true;
        done(exit);
      };
      child.once('close', finish);
      setTimeout(finish, exitDrainGraceMs).unref?.();
    });

    const killGroup = (sig: NodeJS.Signals): void => {
      try {
        // Negative pid → signal the whole process group (child is group leader
        // because it was spawned detached). Falls back to the bare child if the
        // group send fails (pid already gone, or no group on this platform).
        if (typeof child.pid === 'number') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* best-effort: the process/group is already gone */
        }
      }
    };
    const onAbort = (): void => {
      killGroup('SIGTERM');
      setTimeout(() => {
        if (!settled) killGroup('SIGKILL');
      }, killGraceMs).unref?.();
    };
    if (args.signal) {
      if (args.signal.aborted) onAbort();
      else args.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export type HttpAgentTransport = AgentTransport &
  EnvironmentTransport &
  ProductionHostTransport &
  ObservationTransport & {
    /** Use the token of a new registration from now on. */
    setToken(token: string): void;
    /** Report environment jobs that left nothing on this host. Throws unless accepted. */
    postEnvironmentsCleaned(jobIds: string[]): Promise<void>;
  };

export function httpTransport(hubUrl: string, token: string): HttpAgentTransport {
  const base = hubUrl.replace(/\/$/, '');
  const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return {
    setToken(next) {
      auth.Authorization = `Bearer ${next}`;
    },
    async postEnvironmentsCleaned(jobIds) {
      const res = await fetch(`${base}/api/runners/environments/cleaned`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ jobIds }),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      // 404: this Hub is older than the route and has no use for the report.
      if (!res.ok && res.status !== 404) {
        throw new Error(`environments cleaned post failed: ${res.status}`);
      }
    },
    async postProductionResult(jobId, result) {
      const res = await fetch(`${base}/api/runners/jobs/${jobId}/production-result`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify(result),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`production result post failed: ${res.status}`);
    },
    async postProductionReport(report) {
      const res = await fetch(`${base}/api/runners/production/report`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`the Hub answered ${res.status}`);
      return (await res.json()) as { remove: string[] };
    },
    async postProductionOutput(batch) {
      const res = await fetch(`${base}/api/runners/production/output`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`the Hub answered ${res.status}`);
      return (await res.json()) as { after: string | null };
    },
    async postProductionUsage(apps) {
      const res = await fetch(`${base}/api/runners/production/usage`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ apps }),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`the Hub answered ${res.status}`);
    },
    async claim() {
      const res = await fetch(`${base}/api/runners/claim`, {
        method: 'POST',
        headers: auth,
        body: '{}',
      });
      if (res.status === 204) return null;
      if (res.status === 401) throw new AgentTokenRejectedError('claim');
      if (!res.ok) throw new Error(`claim failed: ${res.status}`);
      return (await res.json()) as { jobId: string; spec: RunnerJobWireSpec };
    },
    async poll(jobId) {
      const res = await fetch(`${base}/api/runners/jobs/${jobId}/poll`, {
        method: 'POST',
        headers: auth,
        body: '{}',
      });
      if (res.status === 410) return { type: 'gone' };
      if (!res.ok) throw new Error(`poll failed: ${res.status}`);
      return (await res.json()) as AgentPollResult;
    },
    async postLogs(jobId, frames) {
      await fetch(`${base}/api/runners/jobs/${jobId}/logs`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ frames }),
      });
    },
    async postStepResult(jobId, stepIndex, exitCode) {
      // The step result is THE message the Hub's step promise settles on — a
      // silent loss here leaves the run's step row `running` until a Hub-side
      // timeout backstop fires (observed: 44 min on run 0e803638). Unlike the
      // other best-effort posts, this one must fail LOUDLY: bounded per-attempt
      // timeout (a hung fetch is a loss too) and a thrown error on non-2xx so
      // the caller's delivery-retry loop can re-send it.
      const res = await fetch(`${base}/api/runners/jobs/${jobId}/step-result`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ stepIndex, exitCode }),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`step-result post failed: ${res.status}`);
    },
    async postBringup(jobId, timings) {
      await fetch(`${base}/api/runners/jobs/${jobId}/bringup`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ timings }),
        signal: AbortSignal.timeout(BRINGUP_POST_TIMEOUT_MS),
      });
    },
    async postFinish(jobId, exitCode, resourceSummary, opts) {
      // Finish settles any straggler steps Hub-side (channel.onFinish), so it
      // is the second chance for a lost step result — same loud-failure
      // contract as postStepResult.
      const res = await fetch(`${base}/api/runners/jobs/${jobId}/finish`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          exitCode,
          resourceSummary: resourceSummary ?? null,
          ...(opts?.cleanupConfirmed ? { cleanupConfirmed: true } : {}),
        }),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`finish post failed: ${res.status}`);
    },
    async heartbeat(jobId, spotInterruption) {
      const res = await fetch(`${base}/api/runners/jobs/${jobId}/heartbeat`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify(spotInterruption ? { spotInterruption: true } : {}),
      });
      if (res.status === 410) return { gone: true };
      return res.ok ? { gone: false } : { gone: false, refused: true };
    },
    async postEnvironment(jobId, report) {
      const res = await fetch(`${base}/api/runners/jobs/${jobId}/environment`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
      if (res.status === 410) return { gone: true };
      if (!res.ok) throw new Error(`environment post failed: ${res.status}`);
      if (res.status === 204) return { gone: false };
      const body = (await res.json().catch(() => ({}))) as { layerCacheSaveUrl?: unknown };
      return {
        gone: false,
        ...(typeof body.layerCacheSaveUrl === 'string'
          ? { layerCacheSaveUrl: body.layerCacheSaveUrl }
          : {}),
      };
    },
    async reportError(jobId, detail, opts) {
      await fetch(`${base}/api/runners/jobs/${jobId}/error`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          detail,
          ...(opts?.returnedBeforeStart ? { returnedBeforeStart: true } : {}),
        }),
        signal: AbortSignal.timeout(CRITICAL_POST_TIMEOUT_MS),
      });
    },
  };
}

/** Bound the ECS metadata probe so a hung endpoint can't block registration. */
export const ECS_METADATA_TIMEOUT_MS = 2000;

/**
 * Best-effort resolve this task's ECS task ARN from the ECS container metadata
 * endpoint ($ECS_CONTAINER_METADATA_URI_V4/task → TaskARN). Reported at
 * registration so the Hub can arm scale-in protection on THIS exact task. Returns
 * null off-ECS or on any failure (the Hub-side protection then no-ops).
 *
 * The fetch is bounded by a short AbortSignal.timeout: registerAgent awaits this
 * before contacting the Hub, so a hung or mis-set metadata endpoint must fail
 * CLOSED to null rather than take the runner out of service.
 */
export async function resolveEcsTaskArn(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const base = process.env.ECS_CONTAINER_METADATA_URI_V4?.trim();
  if (!base) return null;
  try {
    const res = await fetchImpl(`${base.replace(/\/$/, '')}/task`, {
      signal: AbortSignal.timeout(ECS_METADATA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { TaskARN?: unknown };
    return typeof body.TaskARN === 'string' ? body.TaskARN : null;
  } catch {
    return null;
  }
}

export async function registerAgent(
  hubUrl: string,
  fleetToken: string,
  orgScope: string,
  runnerClass?: string,
  capabilities: string[] = [],
  hostCapacity?: unknown,
): Promise<{ agentId: string; token: string }> {
  const ecsTaskArn = await resolveEcsTaskArn();
  const res = await fetch(`${hubUrl.replace(/\/$/, '')}/api/runners/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fleetToken,
      orgScope,
      ...(runnerClass ? { runnerClass } : {}),
      ...(ecsTaskArn ? { ecsTaskArn } : {}),
      ...(capabilities.length ? { capabilities } : {}),
      ...(hostCapacity ? { hostCapacity } : {}),
    }),
  });
  if (!res.ok) throw new Error(`register failed: ${res.status}`);
  return (await res.json()) as { agentId: string; token: string };
}

/**
 * Resolve this runner-agent's execution mode from env. A macOS runner
 * (`FINALIZE_RUNNER_NATIVE=1`, or `FINALIZE_RUNNER_CLASS=macos`) runs steps
 * natively on the host; everything else uses the Linux DinD container executor.
 */
export function resolveAgentMode(env: NodeJS.ProcessEnv = process.env): {
  runnerClass: string;
  native: boolean;
} {
  const runnerClass = (env.FINALIZE_RUNNER_CLASS || 'default').trim().toLowerCase();
  const nativeFlag = /^(1|true|on)$/i.test((env.FINALIZE_RUNNER_NATIVE || '').trim());
  const native = nativeFlag || runnerClass === 'macos';
  return { runnerClass, native };
}

/**
 * Enforce the single-tenant trust boundary for NATIVE execution.
 *
 * Native steps run as the long-lived agent user with no sandbox or disposable
 * execution boundary, so a job can persist (modify startup files, daemonize,
 * touch the keychain) and observe a LATER job's secrets. That is only acceptable
 * within ONE tenant's own jobs — the self-hosted-runner trust model. A `shared`
 * (multi-tenant) native agent would let one tenant's job compromise the next
 * tenant, so it is refused: a native runner must be pinned to a dedicated org
 * scope. Throws with actionable guidance; returns void when the config is safe.
 *
 * (The Hub enforces the matching invariant server-side — a native runner class
 * may only register with an org-scoped token — so this is fail-fast local
 * guidance, not the sole gate.)
 */
export function assertNativeRunnerTenancy(native: boolean, orgScope: string): void {
  if (native && (!orgScope || orgScope === 'shared')) {
    throw new Error(
      'native runner refused: a macOS/native runner runs job code as the agent user with no ' +
        'sandbox, so it must be SINGLE-TENANT. Set FINALIZE_RUNNER_ORG_SCOPE to a dedicated org ' +
        'and register with an org-scoped token (FINALIZE_RUNNER_ORG_FLEET_TOKENS). Running native ' +
        'jobs on the shared multi-tenant pool would let one tenant compromise the next.',
    );
  }
}

/**
 * Should the agent stop claiming new work because its instance is draining?
 * True once IMDS reports either a pending EC2 Spot interruption (2-minute
 * notice) or a rebalance recommendation (elevated interruption risk, often
 * minutes earlier). Without this guard the claim loop happily picks up a fresh
 * job on a box that is about to be reclaimed — a 20-minute shard that is then
 * lost mid-run, burning a retry and the run's wall clock for nothing. The
 * agent finishes the job it already holds (a rebalance recommendation is a
 * risk signal, not a deadline); it just takes no new one. Probe failures
 * (off-EC2, IMDS blip) report "not draining" so a healthy fleet never idles on
 * a false positive. Injectable for tests; the real probes are fast no-ops off
 * EC2.
 */
export async function agentIsDraining(
  checkSpot: () => Promise<boolean> = async () => (await checkSpotInterruption()).pending,
  checkRebalance: () => Promise<boolean> = async () =>
    drainOnRebalanceEnabled() && (await checkRebalanceRecommendation()).recommended,
): Promise<boolean> {
  const safe = async (probe: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await probe();
    } catch {
      return false;
    }
  };
  const [interrupted, rebalance] = await Promise.all([safe(checkSpot), safe(checkRebalance)]);
  return interrupted || rebalance;
}

/**
 * Loss detail when an agent returns a job it claimed while shutting down. The
 * Hub requeues it (see runner-job-return.ts); keep "before the job started" in
 * the text, which Hubs that predate the structured flag match on.
 */
export const AGENT_SHUTDOWN_DETAIL =
  'runner task stopping (SIGTERM) before the job started; requeued on another runner';

/**
 * Is this instance stopping because of Spot: an interruption notice, or a
 * rebalance recommendation (Capacity Rebalancing terminates the instance once
 * its replacement is up)? Read when SIGTERM lands mid-job, so a running job the
 * task is about to lose is reported as a Spot reclaim, which earns the generous
 * retry cap. Unlike {@link agentIsDraining} this ignores the drain-on-rebalance
 * switch: that decides whether to stop claiming, not why the task is stopping.
 */
export async function stopIsSpotDriven(
  checkSpot: () => Promise<boolean> = async () => (await checkSpotInterruption()).pending,
  checkRebalance: () => Promise<boolean> = async () =>
    (await checkRebalanceRecommendation()).recommended,
): Promise<boolean> {
  const safe = (probe: () => Promise<boolean>): Promise<boolean> => probe().catch(() => false);
  const [interrupted, rebalance] = await Promise.all([safe(checkSpot), safe(checkRebalance)]);
  return interrupted || rebalance;
}

/**
 * Turn SIGTERM / SIGINT into an abort signal for the claim loop. The agent runs
 * as PID 1 in its container (`exec node` in the entrypoint), and PID 1 ignores
 * any signal it has no handler for. Without this, an ECS scale-in's SIGTERM did
 * nothing: the idle agent kept claiming jobs (PR environments included) until
 * the stop timeout SIGKILLed it, and each such job sat until its lease expired.
 *
 * The loop stops claiming and returns, so the process exits. It does not exit
 * from the handler: a claim long-poll in flight may already hold a job on the
 * Hub, and the loop hands that job back. A job already running keeps running;
 * ECS task protection is what keeps busy tasks alive.
 */
export function installShutdownSignals(proc: Pick<NodeJS.Process, 'once'> = process): AbortSignal {
  const ctl = new AbortController();
  const onSignal = (sig: string) => {
    if (ctl.signal.aborted) return;
    console.log(`[runner-agent] ${sig} received; finishing up without claiming new work`);
    ctl.abort();
  };
  proc.once('SIGTERM', () => onSignal('SIGTERM'));
  proc.once('SIGINT', () => onSignal('SIGINT'));
  return ctl.signal;
}

/**
 * Claim and run one job at a time. Exported so the fatal-timeout guarantee is
 * regression-testable without booting a real HTTP transport or Docker daemon.
 */
export async function runAgentClaimLoop(args: {
  transport: AgentTransport;
  runJob: (job: { jobId: string; spec: RunnerJobWireSpec }) => Promise<unknown>;
  isDraining?: () => Promise<boolean>;
  pauseAfterClaimError?: () => Promise<void>;
  /**
   * Runs before every claim, while the agent holds no job. Nothing is claimed
   * until it reports ready. Must not throw.
   */
  beforeClaim?: () => Promise<AgentPreparation>;
  /** Wait before asking an agent that was not ready again. */
  pauseUntilReady?: () => Promise<void>;
  /** Get a new token after the Hub rejected this one. */
  reregister?: () => Promise<void>;
  /** Aborted when the task is being stopped (SIGTERM from an ECS scale-in or deploy). */
  shutdown?: AbortSignal;
}): Promise<void> {
  const isDraining = args.isDraining ?? agentIsDraining;
  const pauseAfterClaimError =
    args.pauseAfterClaimError ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 2_000)));
  const pauseUntilReady =
    args.pauseUntilReady ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 5_000)));
  let notReady: string | null = null;
  for (;;) {
    if (args.shutdown?.aborted) {
      console.log('[runner-agent] shutting down; not claiming new work');
      return;
    }
    // A draining instance (Spot interruption notice or rebalance
    // recommendation) must NOT claim new work — a job it picks up now is likely
    // to be lost mid-run. Exit instead;
    // the queued job stays `queued` for a healthy agent and the fleet scaler
    // replaces this task.
    if (await isDraining()) {
      console.log(
        '[runner-agent] EC2 Spot interruption notice or rebalance recommendation — draining instead of claiming new work',
      );
      return;
    }
    const prepared = (await args.beforeClaim?.()) ?? { ready: true };
    if (!prepared.ready) {
      if (prepared.reason !== notReady) {
        console.error(`[runner-agent] not claiming work: ${prepared.reason}`);
      }
      notReady = prepared.reason;
      await pauseUntilReady();
      continue;
    }
    if (notReady) console.log('[runner-agent] workspace is ready; claiming work again');
    notReady = null;
    let claimed: { jobId: string; spec: RunnerJobWireSpec } | null = null;
    try {
      claimed = await args.transport.claim();
    } catch (err) {
      console.error(`[runner-agent] claim error: ${(err as Error).message}`);
      if (err instanceof AgentTokenRejectedError && args.reregister) {
        // Tokens last a day, and a job can hold an agent for longer. Without a
        // new one this agent could never take work again.
        await args
          .reregister()
          .then(() => console.log('[runner-agent] registered again'))
          .catch((e: unknown) =>
            console.error(`[runner-agent] registering again failed: ${(e as Error).message}`),
          );
      }
      await pauseAfterClaimError();
      continue;
    }
    if (!claimed) continue;
    // The claim long-poll can hand out a job after SIGTERM arrived. The task is
    // about to be killed, so give the job back now instead of starting it and
    // leaving the Hub to wait out the lease.
    if (args.shutdown?.aborted) {
      console.log(`[runner-agent] shutting down; returning claimed job ${claimed.jobId}`);
      await args.transport
        .reportError(claimed.jobId, AGENT_SHUTDOWN_DETAIL, { returnedBeforeStart: true })
        .catch(() => {});
      return;
    }
    console.log(`[runner-agent] claimed job ${claimed.jobId} (${claimed.spec.jobId})`);
    await runClaimedJobWithRecovery(args.transport, claimed.jobId, () => args.runJob(claimed));
  }
}

/** Apps a production host may start at the same time, so one slow start holds up no other. */
const PRODUCTION_HOST_CLAIMS = 3;

/**
 * What an agent does on a production host, in place of everything below it in
 * {@link runAgentMain}: it holds no container executor that could start a CI job.
 */
export async function runProductionHostAgent(args: {
  transport: AgentTransport & ProductionHostTransport & ObservationTransport;
  reregister: () => Promise<void>;
  shutdown: AbortSignal;
  host?: ReturnType<typeof createProductionHost>;
  docker?: ProductionDocker;
}): Promise<void> {
  const { transport, shutdown } = args;
  const docker = args.docker ?? realProductionDocker();
  const host =
    args.host ??
    createProductionHost({
      docker,
      address: process.env.AGENT_HUB_PRODUCTION_HOST_ADDRESS?.trim() || null,
    });
  let registering: Promise<void> | null = null;
  const reregister = () =>
    (registering ??= args.reregister().finally(() => {
      registering = null;
    }));
  const claims = Array.from({ length: PRODUCTION_HOST_CLAIMS }, () =>
    runAgentClaimLoop({
      transport,
      shutdown,
      reregister,
      // On-demand machines that hold live apps: nothing to drain for.
      isDraining: async () => false,
      runJob: ({ jobId, spec }) => runProductionHostJob({ jobId, spec, host, transport }),
    }),
  );
  await Promise.all([
    ...claims,
    superviseProductionHost(host, transport, shutdown),
    observeProductionHost(createProductionObserver({ docker, transport }), shutdown),
  ]);
}

/** CLI entry: register, then claim → run → repeat (one job at a time). */
export async function runAgentMain(): Promise<void> {
  const hubUrl =
    process.env.FINALIZE_RUNNER_HUB_URL || process.env.AGENT_HUB_URL || 'http://127.0.0.1:3051';
  const fleetToken = resolveFleetToken();
  const orgScope = process.env.FINALIZE_RUNNER_ORG_SCOPE || 'shared';
  const workspaceDir = process.env.FINALIZE_RUNNER_WORKSPACE_DIR || '/github/workspace';
  const bundleDir = process.env.FINALIZE_RUNNER_BUNDLE_DIR;
  if (!fleetToken) {
    throw new Error(
      'FINALIZE_RUNNER_FLEET_TOKEN (or FINALIZE_RUNNER_FLEET_TOKEN_FILE) is required',
    );
  }

  const { runnerClass, native } = resolveAgentMode();
  // Refuse an unsafe native config before doing anything else: a native runner
  // must be single-tenant (dedicated org scope). See assertNativeRunnerTenancy.
  assertNativeRunnerTenancy(native, orgScope);
  // Root-cause secret isolation: now that the fleet token is captured in a local,
  // delete it (and host creds) from THIS process's environment so a co-user
  // repository step can't recover it by inspecting the parent (`ps eww -p $PPID`,
  // /proc/<ppid>/environ). Must happen BEFORE the claim loop runs any step. Native
  // runners should prefer FINALIZE_RUNNER_FLEET_TOKEN_FILE so the token never
  // enters the env block in the first place.
  scrubAgentProcessEnvSecrets();
  // Only DinD agents can host a PR environment (see runJob below).
  const capabilities =
    native || isProductionHostClass(runnerClass)
      ? []
      : [ENVIRONMENT_CAPABILITY, DEV_SERVER_ENVIRONMENT_CAPABILITY, PRODUCTION_BUILD_CAPABILITY];
  // What the machine offers apps, from the same Terraform apply that made it.
  const hostCapacity = isProductionHostClass(runnerClass)
    ? parseProductionResources(process.env.AGENT_HUB_PRODUCTION_HOST_CAPACITY)
    : null;
  const register = () =>
    registerAgent(hubUrl, fleetToken, orgScope, runnerClass, capabilities, hostCapacity);
  const { token } = await register();
  const transport = httpTransport(hubUrl, token);
  if (isProductionHostClass(runnerClass)) {
    console.log(`[runner-agent] registered; running production apps for ${hubUrl}`);
    await runProductionHostAgent({
      transport,
      reregister: async () => transport.setToken((await register()).token),
      shutdown: installShutdownSignals(),
    });
    return;
  }
  // A native (macOS) runner runs steps directly on the host; a default runner
  // uses the Linux DinD container executor.
  const docker = native ? nativeHostOps() : realDockerOps();
  // Under ECS this protects the task from being killed mid-job by a deploy or
  // scale-in; off-ECS (local 2a fleet) $ECS_AGENT_URI is unset → no-op.
  const protection = ecsTaskProtection();
  // Cross-host fleet: the wire spec carries a presigned getUrl, so materialize
  // fetches credential-free (store stays null, no AWS SDK in this bundle).
  // Same-host 2a: no getUrl, so fall back to the local-dir store.
  const store: BundleStore | undefined = bundleDir ? new LocalDirBundleStore(bundleDir) : undefined;
  const materialize = (spec: RunnerJobWireSpec, dest: string) =>
    materializeWorktree({ ref: spec.worktreeRef!, store, destPath: dest, rev: spec.headSha });
  const environmentDocker = native ? null : realEnvironmentDockerOps();
  const leftovers = environmentDocker
    ? createAgentLeftovers({
        workspaceDir,
        lock: createWorkspaceLock(workspaceDir),
        run: runDockerCommand,
        docker: environmentDocker,
        clearWorkspace: (dir) => clearWorktreeDestForRematerialize(dir),
        reportCleaned: (jobIds) => transport.postEnvironmentsCleaned(jobIds),
      })
    : null;

  console.log(`[runner-agent] registered; polling ${hubUrl} (scope=${orgScope})`);
  const shutdown = installShutdownSignals();
  await runAgentClaimLoop({
    transport,
    shutdown,
    ...(leftovers ? { beforeClaim: () => leftovers.prepare() } : {}),
    reregister: async () => transport.setToken((await register()).token),
    runJob: (job) => {
      if (job.spec.kind === 'production_app') {
        throw new Error('production apps run on production hosts only');
      }
      if (job.spec.kind === 'production_build') {
        if (!environmentDocker || !job.spec.productionBuild) {
          throw new Error('building a production app needs a DinD (non-native) runner');
        }
        return runAgentProductionBuild({
          jobId: job.jobId,
          spec: job.spec,
          build: job.spec.productionBuild,
          workspaceDir,
          transport,
          docker: environmentDocker,
          materialize,
          protection,
          ...(leftovers ? { leftovers } : {}),
        });
      }
      // A PR environment holds this agent until the Hub stops it.
      if (job.spec.kind === 'environment') {
        if (!environmentDocker) {
          throw new Error('environment jobs need a DinD (non-native) runner');
        }
        return runAgentEnvironment({
          jobId: job.jobId,
          spec: job.spec,
          workspaceDir,
          transport,
          docker: environmentDocker,
          materialize,
          protection,
          ...(leftovers ? { leftovers } : {}),
        });
      }
      return runAgentJob({
        jobId: job.jobId,
        spec: job.spec,
        workspaceDir,
        transport,
        docker,
        materialize,
        protection,
        shutdown,
      });
    },
  });
}

/**
 * Run one claimed job to completion; on a thrown failure, report the loss to the
 * Hub so its channel fails immediately and the job retries on a fresh agent.
 * Ordinary failures are swallowed after the best-effort report so this agent can
 * continue. A RunnerBringupTimeoutError is rethrown after reporting because the
 * timed-out work cannot be cancelled; the CLI force-exits and the fleet replaces
 * the task before another claim can overlap that stale work. The lease reaper
 * remains the backstop when the report itself fails. Exported for tests.
 */
export async function runClaimedJobWithRecovery(
  transport: AgentTransport,
  jobId: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    const recycleAgent = err instanceof RunnerBringupTimeoutError;
    const detail = (err as Error).message;
    console.error(`[runner-agent] job ${jobId} failed: ${detail}`);
    try {
      await transport.reportError(jobId, detail);
    } catch (reportErr) {
      console.error(
        `[runner-agent] reportError for job ${jobId} failed: ${(reportErr as Error).message}`,
      );
    }
    // Promise.race only rejects this caller; the underlying bring-up can still
    // mutate the workspace or start a container. Escape runAgentMain so its CLI
    // entrypoint force-exits this process and the fleet replaces the task. That
    // guarantees no subsequent claim overlaps the stale bring-up.
    if (recycleAgent) throw err;
  }
}
