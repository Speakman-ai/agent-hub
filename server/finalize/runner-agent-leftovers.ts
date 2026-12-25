/**
 * Leftovers of environment jobs on a fleet host. An agent that is killed cannot
 * tear its stack down, so the next agent there does it before taking work.
 *
 * Fleet hosts are meant to run one agent each, but nothing on the host enforces
 * it (a rolling deploy can overlap two). An agent therefore holds an exclusive
 * `flock` on its workspace directory for as long as it lives. The kernel
 * releases it with the process, however that dies, so holding it proves that no
 * other agent uses this workspace, or anything labelled with it. Without the
 * lock nothing is labelled, nothing is removed, and no job is claimed: every job
 * writes the same checkout.
 *
 * The runner image has `flock`. Where the program is missing nothing can be
 * proven, so such an agent takes work as before but never removes leftovers.
 */
import { spawn as nodeSpawn } from 'child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises';
import path from 'path';
import type { DockerRunFn } from '../preview/docker-run.js';
import {
  ENVIRONMENT_AGENT_LABEL,
  ENVIRONMENT_JOB_LABEL,
  listEnvironmentContainers,
  listEnvironmentVolumes,
} from './environment-resources.js';
import type { EnvironmentDocker } from './runner-agent-environment.js';
import { sanitizeVolumeName } from './runner-exec-args.js';

/** `unsupported`: there is no `flock` here. */
export type WorkspaceLockResult = 'held' | 'busy' | 'unsupported';

export interface WorkspaceLock {
  held(): boolean;
  /** `busy` also when the lock could not be tried. Never waits for another holder. */
  acquire(): Promise<WorkspaceLockResult>;
  release(): void;
}

const LOCK_FILE = '.agent.lock';
const LOCK_TIMEOUT_MS = 10_000;

/**
 * The lock is held by a child that reads a pipe from this process: when this
 * process goes, the pipe closes and the child exits.
 */
export function createWorkspaceLock(
  workspaceDir: string,
  spawnFn: typeof nodeSpawn = nodeSpawn,
): WorkspaceLock {
  let held = false;
  let release = (): void => {};
  return {
    held: () => held,
    release: () => release(),
    async acquire() {
      if (held) return 'held';
      try {
        await mkdir(workspaceDir, { recursive: true });
      } catch {
        return 'busy';
      }
      return new Promise((resolve) => {
        const child = spawnFn(
          'flock',
          ['-n', path.join(workspaceDir, LOCK_FILE), 'sh', '-c', 'echo locked && exec cat'],
          { stdio: ['pipe', 'pipe', 'ignore'] },
        );
        // Closing the pipe is what ends the holder, however far it got.
        release = () => child.stdin?.end();
        const timer = setTimeout(() => {
          release();
          child.kill('SIGKILL');
        }, LOCK_TIMEOUT_MS);
        const lost = (result: WorkspaceLockResult): void => {
          clearTimeout(timer);
          if (held) console.error('[runner-agent] lost the workspace lock');
          held = false;
          resolve(result);
        };
        child.on('error', (err: NodeJS.ErrnoException) =>
          lost(err.code === 'ENOENT' ? 'unsupported' : 'busy'),
        );
        child.on('exit', () => lost('busy'));
        child.stdin?.on('error', () => {});
        child.stdout?.once('data', () => {
          clearTimeout(timer);
          held = true;
          resolve('held');
        });
        child.unref();
      });
    },
  };
}

/** Names the job that writes the checkout. It is wiped before the marker goes. */
const CHECKOUT_MARKER = '.environment-checkout.json';
/** Jobs that left nothing here, kept until the Hub took the report. */
const UNREPORTED_FILE = '.environment-unreported.json';

export interface AgentLeftoverDeps {
  workspaceDir: string;
  lock: WorkspaceLock;
  run: DockerRunFn;
  docker: Pick<EnvironmentDocker, 'stopContainer' | 'isRunning' | 'volumeExists'>;
  clearWorkspace: (dir: string) => Promise<void>;
  /** Tell the Hub that nothing of these jobs is left here. Throws when it did not take it. */
  reportCleaned: (jobIds: string[]) => Promise<void>;
  now?: () => number;
}

export type AgentPreparation = { ready: true } | { ready: false; reason: string };

export interface AgentLeftovers {
  /** Labels for what a job creates; empty while the workspace is not ours alone. */
  labels(jobId: string): Record<string, string>;
  /** Note that `jobId` is about to write the checkout. */
  claimCheckout(jobId: string): Promise<void>;
  /** The checkout was removed. */
  releaseCheckout(): Promise<void>;
  /** The Hub could not be told that this job left nothing behind. */
  owesReport(jobId: string): Promise<void>;
  /**
   * Make the workspace safe for the next job: hold its lock and remove what dead
   * agents left in it. Until that worked the agent must not claim anything, or
   * it would replace a checkout something else still uses. Only call while this
   * agent runs no job. Never throws; call again to retry.
   */
  prepare(): Promise<AgentPreparation>;
}

/** How often an idle agent looks again after a clean sweep. */
const CLEAN_SWEEP_INTERVAL_MS = 5 * 60_000;

export function createAgentLeftovers(deps: AgentLeftoverDeps): AgentLeftovers {
  const { workspaceDir, lock, docker } = deps;
  const now = deps.now ?? Date.now;
  const marker = path.join(workspaceDir, CHECKOUT_MARKER);
  const checkout = path.join(workspaceDir, 'repo');
  const unreportedFile = path.join(workspaceDir, UNREPORTED_FILE);
  const unreported = new Set<string>();
  let unreportedLoaded = false;
  let nextSweepAt = 0;
  let missingFlockLogged = false;

  const warn = (what: string, err: unknown): void =>
    console.error(
      `[runner-agent] leftovers: ${what}: ${err instanceof Error ? err.message : String(err)}`,
    );

  /** Pick up what an earlier agent here could not report. */
  async function loadUnreported(): Promise<void> {
    if (unreportedLoaded) return;
    let raw: string | null = null;
    try {
      raw = await readFile(unreportedFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    unreportedLoaded = true;
    if (raw === null) return;
    try {
      const ids: unknown = JSON.parse(raw);
      if (!Array.isArray(ids)) throw new Error('not a list');
      for (const id of ids) if (typeof id === 'string' && id) unreported.add(id);
    } catch (err) {
      warn(`ignoring ${UNREPORTED_FILE}`, err);
    }
  }

  async function saveUnreported(): Promise<void> {
    if (!unreported.size) return rm(unreportedFile, { force: true });
    const tmp = `${unreportedFile}.tmp`;
    await writeFile(tmp, JSON.stringify([...unreported]));
    await rename(tmp, unreportedFile);
  }

  /** Throws when something found is still there afterwards. */
  async function removeResources(): Promise<void> {
    const mine = [
      ...(await listEnvironmentContainers(deps.run)),
      ...(await listEnvironmentVolumes(deps.run)),
    ].filter((r) => r.agentWorkspace === workspaceDir && r.name.startsWith('prenv-'));
    const byContainer = new Map<string, string>();
    for (const r of mine) byContainer.set(r.name.replace(/-graph$/, ''), r.jobId);
    const failed: string[] = [];
    for (const [name, jobId] of byContainer) {
      try {
        await docker.stopContainer(name);
        if ((await docker.isRunning(name)) !== null) throw new Error('the container still exists');
        if (await docker.volumeExists(sanitizeVolumeName(name))) {
          throw new Error('the volume still exists');
        }
        console.log(`[runner-agent] removed leftover environment ${name} (job ${jobId})`);
        if (jobId) unreported.add(jobId);
      } catch (err) {
        failed.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failed.length) throw new Error(`could not remove ${failed.join(', ')}`);
  }

  async function removeCheckout(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(marker, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    await deps.clearWorkspace(checkout);
    // The marker can be all that is left of a job, so it only goes once the
    // report it stands for is on disk.
    const jobId = raw.trim();
    if (jobId) unreported.add(jobId);
    await saveUnreported();
    await rm(marker, { force: true });
    console.log(`[runner-agent] removed the checkout of leftover environment job ${jobId}`);
  }

  /** The Hub's records can wait; they do not make the workspace less safe. */
  async function report(): Promise<void> {
    if (!unreported.size) return;
    const jobIds = [...unreported];
    try {
      await deps.reportCleaned(jobIds);
      for (const id of jobIds) unreported.delete(id);
      await saveUnreported();
    } catch (err) {
      warn('telling the Hub', err);
    }
  }

  return {
    labels: (jobId): Record<string, string> =>
      lock.held()
        ? { [ENVIRONMENT_AGENT_LABEL]: workspaceDir, [ENVIRONMENT_JOB_LABEL]: jobId }
        : {},
    async claimCheckout(jobId) {
      nextSweepAt = 0;
      if (lock.held()) await writeFile(marker, jobId);
    },
    async releaseCheckout() {
      await rm(marker, { force: true });
    },
    async owesReport(jobId) {
      unreported.add(jobId);
      if (lock.held()) await saveUnreported().catch((err) => warn('noting an owed report', err));
    },
    async prepare() {
      const lockState = await lock.acquire();
      if (lockState === 'busy') {
        return { ready: false, reason: `another agent may be using ${workspaceDir}` };
      }
      if (lockState === 'unsupported') {
        if (!missingFlockLogged) {
          missingFlockLogged = true;
          console.warn('[runner-agent] no flock here; leftovers of dead agents are not removed');
        }
        return { ready: true };
      }
      if (now() >= nextSweepAt) {
        try {
          await loadUnreported();
          await removeResources();
          // Only once no stack has it mounted any more.
          await removeCheckout();
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          return { ready: false, reason: `leftovers in ${workspaceDir}: ${reason}` };
        }
        nextSweepAt = now() + CLEAN_SWEEP_INTERVAL_MS;
      }
      await report();
      return { ready: true };
    },
  };
}
