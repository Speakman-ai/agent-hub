/**
 * Job-scoped DinD runner lifecycle (Hub-local backend).
 *
 * One privileged runner container per ci.yaml job instance (matrix shard).
 * Steps run via `docker exec`; inner compose uses the runner's own dockerd.
 *
 * The pure argv/env construction lives in `runner-exec-args.ts` (shared with the
 * remote runner-agent for parity); this file owns only the runtime that spawns
 * and execs against the local Docker daemon.
 */
import { spawn, type ChildProcess } from 'child_process';
import type { SpawnedStep, SpawnStepArgs, SpawnStepFn } from './step-runner.js';
import {
  RUNNER_USER,
  buildCreateGraphVolumeArgv,
  buildExecJobStep,
  buildRemoveGraphVolumeArgv,
  buildStartJobContainer,
  buildStopJobContainerArgv,
  finalizeRunnerEnv,
  type ExecJobStepOptions,
  type JobContainerOptions,
} from './runner-exec-args.js';
import { withoutHubSettings } from '../child-env.js';
import { execDocker } from '../docker-cli.js';
import { envRedactor } from '../secret-env.js';

// Re-export the shared pure builders/env/constants so existing importers
// (job-runner, tests) keep their `./job-container.js` import path unchanged.
export {
  FINALIZE_IMAGE_CACHE_VOLUME,
  FINALIZE_IMAGE_CACHE_PATH,
  finalizeRunnerEnv,
  sanitizeJobContainerName,
  buildStartJobContainer,
  buildExecJobStep,
  buildStopJobContainerArgv,
  buildRemoveGraphVolumeArgv,
} from './runner-exec-args.js';
export type { JobContainerOptions, ExecJobStepOptions } from './runner-exec-args.js';

const DOCKERD_READY_TIMEOUT_MS = 120_000;
// Poll sub-second: a healthy inner dockerd is usually ready in a few seconds, so
// a 1s gap (plus waiting a full interval before the first check) wasted ~1s of
// dead time on every runner cold start. Each probe is a cheap `docker info`.
const DOCKERD_POLL_MS = 400;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function isInnerDockerReady(containerName: string): Promise<boolean> {
  try {
    await execDocker(['exec', '-u', RUNNER_USER, containerName, 'docker', 'info']);
    return true;
  } catch {
    return false;
  }
}

/** Start a job-scoped DinD runner and wait for inner dockerd. */
export async function startJobContainer(opts: JobContainerOptions): Promise<void> {
  const { argv, env } = buildStartJobContainer(opts);
  const redact = envRedactor({ ...env, ...opts.env });
  try {
    if (opts.graphVolumeLabels) {
      const volume = buildCreateGraphVolumeArgv(opts.containerName, opts.graphVolumeLabels);
      await execDocker(volume.slice(1), { redact });
    }
    await execDocker(argv.slice(1), { env, redact });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`failed to start job container ${opts.containerName}: ${msg}`);
  }

  const deadline = Date.now() + DOCKERD_READY_TIMEOUT_MS;
  // Check once up front to short-circuit the common case, then poll every interval.
  if (await isInnerDockerReady(opts.containerName)) {
    return;
  }
  while (Date.now() < deadline) {
    await sleep(DOCKERD_POLL_MS);
    if (await isInnerDockerReady(opts.containerName)) {
      return;
    }
  }
  throw new Error(
    `job container ${opts.containerName}: inner dockerd not ready within ${DOCKERD_READY_TIMEOUT_MS / 1000}s`,
  );
}

/** A removal that failed because there is nothing to remove needs no mention. */
function warnUnlessGone(what: string, err: unknown): void {
  const stderr = String((err as { stderr?: unknown })?.stderr ?? '').trim();
  if (/no such (container|volume)/i.test(stderr)) return;
  console.warn(`[job-container] removing ${what} failed: ${stderr || (err as Error).message}`);
}

/**
 * Stop and remove a job-scoped runner (including its named inner graph volume).
 * A failure is logged, not thrown: callers that must know check afterwards.
 */
export async function stopJobContainer(containerName: string): Promise<void> {
  const argv = buildStopJobContainerArgv(containerName);
  try {
    await execDocker(argv.slice(1));
  } catch (err) {
    warnUnlessGone(`container ${containerName}`, err);
  }
  // `docker rm -v` only removes anonymous volumes; the graph volume is named, so
  // remove it explicitly or it leaks one per job. (The finalize-reaper sweeps any
  // that survive a hard kill where this never runs.)
  const volArgv = buildRemoveGraphVolumeArgv(containerName);
  try {
    await execDocker(volArgv.slice(1));
  } catch (err) {
    warnUnlessGone(`the graph volume of ${containerName}`, err);
  }
}

function wrapChild(child: ChildProcess): SpawnedStep {
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    on(event: 'close' | 'exit' | 'error', listener: (arg: never) => void) {
      child.on(event, listener as never);
      return child;
    },
    kill(signal?: NodeJS.Signals) {
      return child.kill(signal);
    },
  };
}

/** Spawn a step via `docker exec` into a running job container. */
export function execJobStep(opts: ExecJobStepOptions): SpawnedStep {
  const { argv, env } = buildExecJobStep(opts);
  const child: ChildProcess = spawn(argv[0], argv.slice(1), {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return wrapChild(child);
}

/** Factory: all steps in a job instance exec into the same DinD runner. */
export function createJobScopedSpawnStep(options: {
  containerName: string;
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * When true, steps exec from ONLY `baseEnv` (+ the runner basics
   * `finalizeRunnerEnv` always sets), WITHOUT folding the Hub's `process.env`.
   * Deploy jobs set this so arbitrary `deploy.yaml` commands never see the Hub
   * server's own environment (its app/API keys, infra creds). Finalize gate
   * jobs leave it unset: folding `process.env`, without the Hub's own settings,
   * gives the trusted gate the host toolchain env it relies on. Default false (legacy behaviour preserved).
   */
  baseEnvOnly?: boolean;
}): SpawnStepFn {
  return ({ step, env }: SpawnStepArgs): SpawnedStep => {
    const stepEnv = options.baseEnvOnly
      ? finalizeRunnerEnv({ ...options.baseEnv, ...env })
      : finalizeRunnerEnv(withoutHubSettings(), { ...options.baseEnv, ...env });
    return execJobStep({
      containerName: options.containerName,
      run: step.run,
      env: stepEnv,
    });
  };
}
