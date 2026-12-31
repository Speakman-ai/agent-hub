/**
 * Runner-agent side of a PR environment job (`spec.kind === 'environment'`).
 *
 * Unlike a Finalize job, nothing is pushed over the Hub's in-process channel:
 * the agent boots the stack itself (materialize → DinD with the gateway port
 * published → compose up → seed steps → health,
 * or the dev-server commands), reports the reachable
 * `host:port`, then holds the stack until a heartbeat comes back 410 (the Hub
 * cancelled the row: stop, rebuild, or the job was declared lost).
 *
 * The agent also ends the stack by itself, whatever the Hub is doing: when the
 * job's lifetime is over, and when no Hub answer has come for the spec's
 * contact limit. The limit is long enough for a Hub restart. Both are measured
 * on this machine's monotonic clock from the moment the job was taken.
 */
import os from 'os';
import path from 'path';
import { execDocker } from '../docker-cli.js';
import { maskedOutput, secretValuesFromEnv } from '../secret-env.js';
import { sleepUnlessAborted } from './abortable-sleep.js';
import { newEnvironmentBoot, type EnvironmentBoot } from './environment-boot.js';
import { saveEnvironmentLayers } from './environment-layer-cache.js';
import { timePhase } from './job-startup.js';
import { buildExecJobStep, sanitizeVolumeName } from './runner-exec-args.js';
import { untilDone } from './until-done.js';
import { startJobContainer, stopJobContainer } from './job-container.js';
import {
  CAPTURED_CONTAINER_LOG_TAIL,
  DEFAULT_ENVIRONMENT_MAX_LIFETIME_MS,
  ENVIRONMENT_GATEWAY_PORT,
  ENVIRONMENT_LABEL,
  PR_HUB_CONTACT_TIMEOUT_MS,
  containerLifetimeSeconds,
  environmentContainerEnv,
  environmentContainerName,
  environmentDiagnosticsCommand,
  environmentExecEnv,
  environmentTeardownCommand,
  parseDockerPortOutput,
  runEnvironmentBringup,
  type EnvironmentExec,
} from './runner-environment.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';
import type { AgentDocker, AgentLogFrame, AgentTransport } from './runner-agent.js';
import { RunnerBringupTimeoutError, deliverCritical, runExecStepChild } from './runner-agent.js';
import type { AgentLeftovers } from './runner-agent-leftovers.js';
import { noopTaskProtection, type TaskProtection } from './ecs-task-protection.js';
import { checkSpotInterruption, getImdsMetadata, spotReclaimDetail } from './spot-interruption.js';
import {
  chownWorktreeForJobRunner,
  clearWorktreeDestForRematerialize,
} from './worktree-job-ownership.js';

export type EnvironmentReport =
  | { status: 'ready'; host: string; port: number; boot?: EnvironmentBoot }
  | { status: 'failed'; detail: string; boot?: EnvironmentBoot }
  /** The runner or stack died. `boot` is set when it was never ready. */
  | { status: 'lost'; detail: string; boot?: EnvironmentBoot };

export interface EnvironmentTransport extends Pick<
  AgentTransport,
  'postLogs' | 'postFinish' | 'heartbeat'
> {
  /**
   * Throws on a non-2xx so delivery is retried. `gone` (HTTP 410) means the
   * row is no longer live: the Hub stopped this environment meanwhile. The
   * answer to `ready` can carry an upload URL for the layer cache.
   */
  postEnvironment(
    jobId: string,
    report: EnvironmentReport,
  ): Promise<{ gone: boolean; layerCacheSaveUrl?: string }>;
}

export interface EnvironmentDocker {
  startContainer(
    spec: RunnerJobWireSpec,
    workspaceMount: string,
    name: string,
    opts: { labels: Record<string, string>; maxLifetimeSeconds: number },
  ): Promise<void>;
  execStep: AgentDocker['execStep'];
  /**
   * True / false for an existing container, null when docker confirms it
   * does not exist. Throws when docker could not be asked (daemon or API
   * error), which callers must not read as "gone".
   */
  isRunning(name: string): Promise<boolean | null>;
  /** Host port the container's `containerPort` is published on. */
  hostPort(name: string, containerPort: number): Promise<number>;
  stopContainer(name: string): Promise<void>;
  /** False only when docker confirms there is no such volume. Throws when it could not be asked. */
  volumeExists(name: string): Promise<boolean>;
}

const DOCKER_CHECK_TIMEOUT_MS = 30_000;
const LOG_FLUSH_TIMEOUT_MS = 15_000;
const STUCK_STEP_GRACE_MS = 5 * 60_000;

/**
 * Address the Hub can reach this box on: `FINALIZE_RUNNER_ADVERTISE_HOST`, else
 * the EC2 private IP from IMDS, else the first non-internal IPv4 interface.
 */
export async function resolveAdvertiseHost(
  env: NodeJS.ProcessEnv = process.env,
  imds: (p: string) => Promise<string | null> = (p) => getImdsMetadata(p),
  interfaces: () => ReturnType<typeof os.networkInterfaces> = os.networkInterfaces,
): Promise<string> {
  const explicit = env.FINALIZE_RUNNER_ADVERTISE_HOST?.trim();
  if (explicit) return explicit;
  const fromImds = await imds('local-ipv4').catch(() => null);
  if (fromImds && /^\d+\.\d+\.\d+\.\d+$/.test(fromImds)) return fromImds;
  for (const list of Object.values(interfaces())) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return '127.0.0.1';
}

/**
 * After a failed bring-up: did the environment container die under it? Only
 * a confirmed answer counts (stopped, or docker says it does not exist). A
 * docker error is retried a few times and then reads as "not confirmed", so
 * the failure stays an application failure.
 */
export async function containerConfirmedDown(
  docker: Pick<EnvironmentDocker, 'isRunning'>,
  name: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? 3;
  for (let i = 0; i < attempts; i++) {
    try {
      return (await docker.isRunning(name)) !== true;
    } catch {
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, opts.delayMs ?? 1_000));
    }
  }
  return false;
}

/** Detail recorded when the container died during bring-up. */
export const CONTAINER_STOPPED_DURING_BRINGUP = 'the environment container stopped during bring-up';

/**
 * Detail recorded when bring-up failed on a host with a pending EC2 Spot
 * reclaim. The reclaim SIGTERMs the environment container while the container
 * is still running, so compose exits 1 ("context canceled") before the
 * container reads as stopped.
 */
export const SPOT_RECLAIMED_DURING_BRINGUP = spotReclaimDetail(
  'the runner host was reclaimed (EC2 Spot interruption) during bring-up',
);

/** `docker inspect`/`exec` failed because the container does not exist. */
export function isNoSuchContainerError(err: unknown): boolean {
  const stderr = String((err as { stderr?: unknown })?.stderr ?? '');
  return /no such (object|container)/i.test(stderr);
}

export function realEnvironmentDockerOps(env: NodeJS.ProcessEnv = process.env): EnvironmentDocker {
  return {
    async startContainer(spec, workspaceMount, name, { labels, maxLifetimeSeconds }) {
      await startJobContainer({
        containerName: name,
        image: spec.image,
        worktreePath: workspaceMount,
        workspaceMount,
        composeProjectName: spec.composeProjectName,
        env: {
          ...spec.env,
          ...(spec.environment ? environmentContainerEnv(spec.environment) : {}),
        },
        labels: { [ENVIRONMENT_LABEL]: spec.runId, ...labels },
        graphVolumeLabels: { [ENVIRONMENT_LABEL]: spec.runId, ...labels },
        maxLifetimeSeconds,
        resourceProfile: spec.resourceProfile,
        baseEnvOnly: true,
        publish: [
          {
            containerPort: ENVIRONMENT_GATEWAY_PORT,
            hostIp: env.FINALIZE_ENV_PUBLISH_HOST?.trim() || undefined,
          },
        ],
      });
    },
    execStep(containerName, run, stepEnv, onLog, signal) {
      return runExecStepChild({
        ...buildExecJobStep({ containerName, run, env: stepEnv }),
        onLog,
        signal,
      });
    },
    async isRunning(name) {
      try {
        const { stdout } = await execDocker(['inspect', '-f', '{{.State.Running}}', name]);
        return stdout.trim() === 'true';
      } catch (err) {
        if (isNoSuchContainerError(err)) return null;
        throw err;
      }
    },
    async hostPort(name, containerPort) {
      const { stdout } = await execDocker(['port', name, String(containerPort)]);
      const port = parseDockerPortOutput(stdout);
      if (!port) throw new Error(`no host port published for ${name}:${containerPort}`);
      return port;
    },
    async stopContainer(name) {
      await stopJobContainer(name);
    },
    async volumeExists(name) {
      try {
        await execDocker(['volume', 'inspect', name], {
          timeout: DOCKER_CHECK_TIMEOUT_MS,
        });
        return true;
      } catch (err) {
        const stderr = String((err as { stderr?: unknown }).stderr ?? '');
        if (/no such volume/i.test(stderr)) return false;
        throw err;
      }
    },
  };
}

/**
 * Adapt `execStep` to the bring-up driver: a per-command deadline, stdout
 * captured for the health probe, and output streamed to the environment log
 * without the secrets the command was given.
 */
export function createEnvironmentExec(
  docker: Pick<EnvironmentDocker, 'execStep'>,
  containerName: string,
  onLog: (phase: number, stream: 'stdout' | 'stderr', data: string) => void,
): EnvironmentExec {
  return async (run, opts) => {
    const ac = new AbortController();
    const abort = (): void => ac.abort();
    if (opts.signal?.aborted) ac.abort();
    opts.signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, opts.deadlineMs);
    let stdout = '';
    const shown = maskedOutput(secretValuesFromEnv(opts.env), (stream, data) =>
      onLog(opts.phase, stream, data),
    );
    try {
      const exitCode = await docker.execStep(
        containerName,
        run,
        opts.env,
        (stream, data) => {
          if (stream === 'stdout') stdout = (stdout + data).slice(-4096);
          if (!opts.quiet) shown.write(stream, data);
        },
        ac.signal,
      );
      return { exitCode, stdout, timedOut };
    } finally {
      shown.end();
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
    }
  };
}

/**
 * Poll the container while the stack is held. `dead` resolves after two
 * consecutive reads find it stopped or gone (one failed `docker inspect` is
 * not proof).
 */
function watchContainer(
  docker: Pick<EnvironmentDocker, 'isRunning'>,
  name: string,
  stopSignal: AbortSignal,
  everyMs = 15_000,
): { dead: Promise<void>; isDead: () => boolean; cancel: () => void } {
  let misses = 0;
  let dead = false;
  let markDead!: () => void;
  const deadP = new Promise<void>((r) => (markDead = r));
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight || dead || stopSignal.aborted) return;
    inFlight = true;
    void docker
      .isRunning(name)
      .then((running) => {
        misses = running === true ? 0 : misses + 1;
        if (misses >= 2 && !dead) {
          dead = true;
          markDead();
        }
      })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  }, everyMs);
  (timer as { unref?: () => void }).unref?.();
  return { dead: deadP, isDead: () => dead, cancel: () => clearInterval(timer) };
}

/**
 * Deliver the ready report until it lands. Unlike a step result, there is no
 * attempt limit: giving up would tear down a healthy stack the Hub can still
 * adopt once it is back.
 */
async function deliverReady(
  post: () => Promise<{ gone: boolean }>,
  stopSignal: AbortSignal,
  dead: Promise<void>,
  firstDelayMs = 1_000,
): Promise<'delivered' | 'gone' | 'stopped' | 'dead'> {
  let isDead = false;
  void dead.then(() => {
    isDead = true;
  });
  let delay = firstDelayMs;
  for (let attempt = 1; ; attempt++) {
    if (stopSignal.aborted) return 'stopped';
    if (isDead) return 'dead';
    try {
      return (await post()).gone ? 'gone' : 'delivered';
    } catch (err) {
      console.error(
        `[runner-agent] environment ready report failed (attempt ${attempt}): ${
          err instanceof Error ? err.message : String(err)
        } — retrying in ${delay}ms`,
      );
    }
    await Promise.race([sleepUnlessAborted(delay, stopSignal), dead]);
    delay = Math.min(delay * 2, 30_000);
  }
}

/**
 * Boot and hold one environment until the Hub stops it. Resolves after the
 * stack is torn down. Throws only for bring-up infrastructure failures before
 * the container exists (the caller reports those as a lost job).
 */
export async function runAgentEnvironment(args: {
  jobId: string;
  spec: RunnerJobWireSpec;
  workspaceDir: string;
  transport: EnvironmentTransport;
  docker: EnvironmentDocker;
  materialize?: (spec: RunnerJobWireSpec, destPath: string) => Promise<void>;
  clearJobWorktreeDest?: (destPath: string) => Promise<void>;
  ensureJobWorktreeOwnership?: (destPath: string) => Promise<void>;
  resolveHost?: () => Promise<string>;
  protection?: TaskProtection;
  heartbeatMs?: number;
  logFlushMs?: number;
  delivery?: { attempts?: number; baseDelayMs?: number };
  sleep?: (ms: number) => Promise<void>;
  healthPollMs?: number;
  /** How often a ready stack's container is checked. */
  livenessMs?: number;
  /** First delay between ready-report attempts (doubles, capped at 30s). */
  readyRetryMs?: number;
  /** Delay between container checks after a failed bring-up. */
  containerCheckRetryMs?: number;
  /** First delay between verified-teardown retries (doubles, capped at a minute). */
  cleanupRetryMs?: number;
  /** IMDS Spot interruption probe (tests inject; off EC2 it is a fast no-op). */
  checkSpot?: () => Promise<boolean>;
  spotProbeMs?: number;
  /** Lets a later agent on this host find what this job creates. */
  leftovers?: Pick<AgentLeftovers, 'labels' | 'claimCheckout' | 'releaseCheckout' | 'owesReport'>;
  /** Monotonic clock in ms. */
  monotonicNow?: () => number;
  /** Longest wait for a step that cannot be interrupted once the stack must go. */
  stuckStepGraceMs?: number;
}): Promise<{ ready: boolean; error: string | null }> {
  const { jobId, spec, transport, docker } = args;
  const envSpec = spec.environment;
  if (!envSpec) throw new Error(`environment job ${jobId} has no environment spec`);
  const protection = args.protection ?? noopTaskProtection();
  void protection.set(true).catch(() => {});

  // Stop signal: the Hub answers a heartbeat with 410 once the row is no
  // longer live. Failed heartbeats (Hub restarting) are not a stop.
  const stop = new AbortController();
  const stopped = new Promise<void>((resolve) =>
    stop.signal.addEventListener('abort', () => resolve(), { once: true }),
  );
  // Sticky Spot flag, reported on every heartbeat so the Hub stamps
  // `spot_interruption_at`. A reclaim kills the stack mid bring-up, and without
  // it that reads as an app failure the user has to Retry by hand.
  const checkSpot = args.checkSpot ?? (async () => (await checkSpotInterruption()).pending);
  let spotInterruption = false;
  const clock = args.monotonicNow ?? (() => performance.now());
  const startedAt = clock();
  const maxLifetimeMs = envSpec.maxLifetimeMs ?? DEFAULT_ENVIRONMENT_MAX_LIFETIME_MS;
  const contactTimeoutMs = envSpec.hubContactTimeoutMs ?? PR_HUB_CONTACT_TIMEOUT_MS;
  let lastContactAt = startedAt;
  /** Set when this agent, not the Hub, decided to end the stack. */
  let selfStop: string | null = null;
  let selfStopReport: Promise<unknown> = Promise.resolve();
  /** Everything is gone from this host, so the task may be stopped. */
  let released = false;
  const checkLimits = (): void => {
    if (stop.signal.aborted) return;
    const minutes = (ms: number): number => Math.round(ms / 60_000);
    if (clock() - startedAt >= maxLifetimeMs) {
      selfStop = `the environment reached its time limit of ${minutes(maxLifetimeMs)} minutes`;
    } else if (clock() - lastContactAt >= contactTimeoutMs) {
      selfStop = `the runner had no answer from the Hub for ${minutes(contactTimeoutMs)} minutes`;
    } else return;
    console.error(`[runner-agent] environment ${jobId}: ${selfStop}; tearing it down`);
    log(`!! ${selfStop}`);
    stop.abort();
    // Beside the teardown, never ahead of it: the Hub may be unreachable.
    const detail = selfStop;
    selfStopReport = deliverCritical(
      `environment lost (job=${jobId})`,
      async () => {
        await transport.postEnvironment(jobId, { status: 'lost', detail });
      },
      args.delivery,
    ).catch(() => {});
  };
  const sendHeartbeat = (): void => {
    void transport
      .heartbeat(jobId, spotInterruption || undefined)
      .then((r) => {
        // Only an answer about this job counts: a proxy's 502 or an expired
        // token leaves this agent as alone as no answer does.
        if (r?.refused) return;
        lastContactAt = clock();
        if (r && r.gone && !stop.signal.aborted) {
          console.log(`[runner-agent] environment ${jobId} stopped by the Hub`);
          stop.abort();
        }
      })
      .catch(() => {});
  };
  const heartbeat = setInterval(() => {
    checkLimits();
    sendHeartbeat();
    if (!released) void protection.set(true).catch(() => {});
  }, args.heartbeatMs ?? 30_000);
  // Left ref'd on purpose: once bring-up's docker children exit, this is the
  // only handle keeping the agent process alive while it holds the stack. If
  // it were unref'd, Node would exit right after the ready report and the Hub
  // would see the lease expire and rebuild the environment. Cleared in `finally`.
  let probeInFlight = false;
  const spotProbe = setInterval(() => {
    if (spotInterruption || probeInFlight) return;
    probeInFlight = true;
    void checkSpot()
      .then((pending) => {
        if (!pending || spotInterruption) return;
        spotInterruption = true;
        console.log(`[runner-agent] environment ${jobId}: EC2 Spot interruption notice`);
        sendHeartbeat();
      })
      .catch(() => {})
      .finally(() => {
        probeInFlight = false;
      });
  }, args.spotProbeMs ?? 5_000);
  (spotProbe as { unref?: () => void }).unref?.();

  let seq = 0;
  const buffer: AgentLogFrame[] = [];
  const flush = async (): Promise<void> => {
    if (!buffer.length) return;
    // Bounded: a Hub that accepts the connection and never answers must not
    // hold up a teardown.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      transport.postLogs(jobId, buffer.splice(0)).catch(() => {}),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, LOG_FLUSH_TIMEOUT_MS))),
    ]);
    clearTimeout(timer);
  };
  const flusher = setInterval(() => void flush(), args.logFlushMs ?? 500);
  (flusher as { unref?: () => void }).unref?.();
  const log = (line: string): void => {
    buffer.push({ seq: seq++, stepIndex: 0, stream: 'stdout', data: `${line}\n` });
  };

  const name = environmentContainerName(spec.runId);
  const workspace = path.join(args.workspaceDir, 'repo');
  const clearWorkspace = args.clearJobWorktreeDest ?? clearWorktreeDestForRematerialize;
  /**
   * Await a step that ignores the stop signal. Once the stack has to go it gets
   * a little longer, then this agent gives up on it and restarts itself, since
   * the step may still be writing to the workspace.
   */
  const interruptible = async <T>(step: Promise<T>): Promise<T> => {
    const graceMs = args.stuckStepGraceMs ?? STUCK_STEP_GRACE_MS;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const stuck = new Promise<never>((_, reject) => {
      void stopped.then(() => {
        if (settled) return;
        timer = setTimeout(() => reject(new RunnerBringupTimeoutError(graceMs)), graceMs);
      });
    });
    try {
      return await Promise.race([step, stuck]);
    } finally {
      settled = true;
      clearTimeout(timer);
    }
  };
  /** Whether `docker run` was attempted: one that throws can still leave a container. */
  let containerStarted = false;
  const boot = newEnvironmentBoot();
  /** Ends a layer cache save, which must never outlast the stack. */
  const saving = new AbortController();
  let ready = false;
  let error: string | null = null;
  try {
    await args.leftovers?.claimCheckout(jobId);
    const checkOut = async (): Promise<void> => {
      await clearWorkspace(workspace);
      if (spec.worktreeRef && args.materialize) {
        await interruptible(args.materialize(spec, workspace));
        await (args.ensureJobWorktreeOwnership ?? chownWorktreeForJobRunner)(workspace);
      }
    };
    await timePhase(boot.phases, 'checkout', checkOut, clock);
    if (!stop.signal.aborted) {
      log('==> starting environment container');
      containerStarted = true;
      const start = (): Promise<void> =>
        interruptible(
          docker.startContainer(spec, workspace, name, {
            labels: args.leftovers?.labels(jobId) ?? {},
            maxLifetimeSeconds: containerLifetimeSeconds(envSpec, clock() - startedAt),
          }),
        );
      await timePhase(boot.phases, 'container', start, clock);
    }

    const exec = createEnvironmentExec(docker, name, (phase, stream, data) => {
      buffer.push({ seq: seq++, stepIndex: phase, stream, data });
    });
    const result = await runEnvironmentBringup({
      spec: envSpec,
      env: spec.env,
      exec,
      log,
      signal: stop.signal,
      sleep: args.sleep,
      healthPollMs: args.healthPollMs,
      boot,
    });
    if (stop.signal.aborted) {
      error = selfStop ?? 'stopped';
    } else if (!result.ok) {
      // A dead container makes every phase fail; that is a runner loss (the
      // Hub requeues it), not a broken app (terminal until Retry).
      // Probe once more: the failure can land between two probe ticks.
      const reclaimed = spotInterruption || (await checkSpot().catch(() => false));
      if (reclaimed && !spotInterruption) {
        spotInterruption = true;
        sendHeartbeat();
      }
      const lost =
        reclaimed ||
        (await containerConfirmedDown(docker, name, {
          delayMs: args.containerCheckRetryMs,
        }));
      error = reclaimed
        ? SPOT_RECLAIMED_DURING_BRINGUP
        : lost
          ? CONTAINER_STOPPED_DURING_BRINGUP
          : result.error;
      log(`!! ${error}`);
      await flush();
      const report: EnvironmentReport = lost
        ? { status: 'lost', detail: error, boot }
        : { status: 'failed', detail: error, boot };
      await deliverCritical(
        `environment ${report.status} (job=${jobId})`,
        async () => {
          await transport.postEnvironment(jobId, report);
        },
        args.delivery,
      ).catch(() => {});
    } else {
      const port = await docker.hostPort(name, ENVIRONMENT_GATEWAY_PORT);
      const host = await (args.resolveHost ?? (() => resolveAdvertiseHost()))();
      log(`==> serving on ${host}:${port}`);
      await flush();
      // The ready report is retried for as long as the stack is worth
      // reporting: a Hub that is restarting must find the stack still up
      // (and adopt it) rather than a stack torn down because delivery ran
      // out of attempts. It ends on delivery, a 410, a stop, or a dead
      // container.
      const liveness = watchContainer(docker, name, stop.signal, args.livenessMs);
      let saveUrl: string | undefined;
      const outcome = await deliverReady(
        async () => {
          const answer = await transport.postEnvironment(jobId, {
            status: 'ready',
            host,
            port,
            boot,
          });
          saveUrl = answer.layerCacheSaveUrl;
          return answer;
        },
        stop.signal,
        liveness.dead,
        args.readyRetryMs,
      );
      if (outcome === 'delivered') {
        ready = true;
        if (saveUrl) {
          // Not awaited: the stack is in use, and may be stopped at any time.
          void saveEnvironmentLayers({
            exec,
            env: { ...spec.env, ...environmentExecEnv(envSpec) },
            secrets: spec.env,
            url: saveUrl,
            phase: 0,
            log,
            signal: saving.signal,
          });
        }
        await Promise.race([stopped, liveness.dead]);
      }
      saving.abort();
      liveness.cancel();
      if (outcome === 'gone' || outcome === 'stopped') {
        error = selfStop ?? 'stopped';
      } else if (selfStop) {
        error = selfStop;
        ready = false;
      } else if (!stop.signal.aborted && liveness.isDead()) {
        error = 'the environment container stopped';
        log(`!! ${error}`);
        ready = false;
        // The Hub would otherwise keep routing to the stored endpoint.
        await deliverCritical(
          `environment lost (job=${jobId})`,
          async () => {
            await transport.postEnvironment(jobId, { status: 'lost', detail: error! });
          },
          args.delivery,
        ).catch(() => {});
      }
    }
  } catch (err) {
    // Report the cause before `finish` below: a finish with no report reads as
    // a silent runner exit and the real error is lost. `lost` keeps the Hub's
    // requeue-and-cap behavior for what is usually a runner-side failure.
    error = err instanceof Error ? err.message : String(err);
    log(`!! ${error}`);
    await flush();
    await deliverCritical(
      `environment lost (job=${jobId})`,
      async () => {
        await transport.postEnvironment(jobId, { status: 'lost', detail: error!, boot });
      },
      args.delivery,
    ).catch(() => {});
    throw err;
  } finally {
    saving.abort();
    clearInterval(flusher);
    await flush();
    // A verified teardown can take a while; the Hub should see this agent alive.
    if (!envSpec.verifyTeardown) clearInterval(heartbeat);
    clearInterval(spotProbe);
    if (containerStarted) {
      if (ready && envSpec.captureContainerLogs) {
        const capture = createEnvironmentExec(docker, name, (phase, stream, data) => {
          buffer.push({ seq: seq++, stepIndex: phase, stream, data });
        });
        await capture(environmentDiagnosticsCommand(envSpec, CAPTURED_CONTAINER_LOG_TAIL), {
          env: { ...spec.env, ...environmentExecEnv(envSpec) },
          phase: 0,
          deadlineMs: 60_000,
        }).catch(() => undefined);
        await flush();
      }
      const exec = createEnvironmentExec(docker, name, () => {});
      await exec(environmentTeardownCommand(envSpec), {
        env: { ...spec.env, ...environmentExecEnv(envSpec) },
        phase: 0,
        deadlineMs: 120_000,
        quiet: true,
      }).catch(() => undefined);
      await docker.stopContainer(name).catch(() => {});
    }
    if (envSpec.verifyTeardown) {
      // Runs even when the start failed: `docker run` may have left a
      // container behind before it threw.
      const report = (line: string): void => {
        log(`!! ${line}`);
        void flush();
      };
      const retryMs = args.cleanupRetryMs ?? 2_000;
      await untilDone(
        `removing environment ${name}`,
        async () => {
          await docker.stopContainer(name);
          if ((await docker.isRunning(name)) !== null)
            throw new Error('the container still exists');
          if (await docker.volumeExists(sanitizeVolumeName(name))) {
            throw new Error('the volume still exists');
          }
          await clearWorkspace(workspace);
          await args.leftovers?.releaseCheckout();
        },
        retryMs,
        60_000,
        { report },
      );
      // Nothing left to protect; the Hub may be away for a long time yet.
      released = true;
      await protection.set(false).catch(() => {});
      await selfStopReport;
      await untilDone(
        `finish (job=${jobId})`,
        async () => {
          try {
            await transport.postFinish(jobId, ready ? 0 : 1, null, { cleanupConfirmed: true });
          } catch (err) {
            const status = /finish post failed: (\d+)/.exec((err as Error).message)?.[1];
            // The Hub no longer knows this job as ours; asking again cannot help.
            if (status === '403' || status === '404') return;
            // Neither can an expired token, but the agent's next one can.
            if (status === '401' && args.leftovers) return args.leftovers.owesReport(jobId);
            throw err;
          }
        },
        retryMs,
        60_000,
      );
      clearInterval(heartbeat);
    } else {
      await selfStopReport;
      await deliverCritical(
        `finish (job=${jobId})`,
        () => transport.postFinish(jobId, ready ? 0 : 1, null),
        args.delivery,
      ).catch((err: unknown) =>
        console.error(`[runner-agent] ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    await protection.set(false).catch(() => {});
  }
  return { ready, error };
}
