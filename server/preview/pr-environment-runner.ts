/**
 * Where a PR or Finalize QA environment runs.
 *
 *   - remote: an `environment` job on the runner fleet queue. The agent boots
 *     and holds the stack; the queue row (state + endpoint) is the durable
 *     record, so status survives a Hub restart.
 *   - local:  a DinD container on the Hub host (single-host and dev
 *     installs), driven by the same bring-up code the agent runs. Status is
 *     read back from docker after a restart.
 *
 * Both are addressed by an opaque `ref` stored as the row's `runner_ref`.
 *
 * `stop` asks for a stack to go away. `teardown` also says whether it is gone:
 *
 *   - local: docker reports no such container and no such graph volume, and
 *     the checkout directory does not exist.
 *   - remote: the Hub cannot look at the runner box. Confirmed means the
 *     claiming agent checked that all three are gone and said so
 *     (`spec.verifyTeardown`; it keeps the job and retries until they are), no
 *     runner ever received the job, or the host itself is gone (a reclaimed
 *     Spot instance gone silent, or an agent retired as dead). An agent that
 *     stops answering, or finishes without that statement, confirms nothing.
 *
 * Neither depends on the Hub to end a stack: `spec.maxLifetimeMs` is enforced
 * by the fleet agent and, on both, by the container itself. Local containers,
 * volumes and checkouts carry the Hub's identity so `environment-reaper.ts` can
 * remove the ones whose record is gone.
 */
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import type { Project } from '../types.js';
import {
  CAPTURED_CONTAINER_LOG_TAIL,
  ENVIRONMENT_GATEWAY_PORT,
  ENVIRONMENT_LABEL,
  ENVIRONMENT_READY_MARKER,
  containerLifetimeSeconds,
  environmentContainerName,
  environmentDiagnosticsCommand,
  environmentContainerEnv,
  environmentExecEnv,
  environmentTeardownCommand,
  runEnvironmentBringup,
  type RunnerEnvironmentSpec,
} from '../finalize/runner-environment.js';
import {
  CONTAINER_STOPPED_DURING_BRINGUP,
  containerConfirmedDown,
  createEnvironmentExec,
  realEnvironmentDockerOps,
  type EnvironmentDocker,
} from '../finalize/runner-agent-environment.js';
import { newEnvironmentBoot, type EnvironmentBoot } from '../finalize/environment-boot.js';
import type { EnvironmentBootEvent } from '../finalize/environment-boot-metrics.js';
import { saveEnvironmentLayers } from '../finalize/environment-layer-cache.js';
import type { EnvironmentLayerCacheStore } from '../finalize/environment-layer-cache-store.js';
import { timePhase } from '../finalize/job-startup.js';
import {
  ENVIRONMENT_CREATED_LABEL,
  ENVIRONMENT_EXPIRES_LABEL,
  ENVIRONMENT_HUB_LABEL,
  ENVIRONMENT_ORG_LABEL,
} from '../finalize/environment-resources.js';
import { startJobContainer, type JobContainerOptions } from '../finalize/job-container.js';
import {
  cancelRunnerJob,
  enqueueRunnerJob,
  getRunnerJobStatus,
  readRunnerJobLogs,
  runnerJobCleanupEvidence,
} from '../finalize/runner-queue.js';
import { reconcileFleetCapacity } from '../finalize/runner-fleet-scaler.js';
import { resolveEnvironmentRunnerClass, resolveRunsOnImage } from '../finalize/runner-images.js';
import { resolveHostMountPath, sanitizeVolumeName } from '../finalize/runner-exec-args.js';
import type { RunnerJobWireSpec } from '../finalize/runner-backend-remote.js';
import {
  createWorktreeBundle,
  worktreeBundleKey,
  type BundleStore,
  type WorktreeRef,
} from '../finalize/worktree-bundle.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import { WORKSPACES_ROOT } from '../workspaces-root.js';

const execFileAsync = promisify(execFile);

/** Image every environment runs in (the GitHub-parity Finalize runner image). */
export const ENVIRONMENT_RUNS_ON = 'ubuntu-24.04';

export type EnvironmentRunnerState =
  | 'pending' // waiting for a runner
  | 'starting' // bring-up in progress
  | 'ready'
  | 'failed' // bring-up failed (a config/app problem, not infra)
  | 'lost' // the runner or container died
  | 'stopped';

export interface EnvironmentUpstream {
  host: string;
  port: number;
}

export interface EnvironmentRunnerStatus {
  state: EnvironmentRunnerState;
  upstream: EnvironmentUpstream | null;
  detail: string | null;
  /**
   * Set on a `failed` whose cause is known not to be the app: docker did not
   * answer, or the host could not publish the port.
   */
  infrastructure?: boolean;
}

export interface EnvironmentStartRequest {
  /** Unique per build; names the container and runner job. */
  key: string;
  orgId: string;
  project: Project;
  /** Names the queue job, e.g. `pr-12`. */
  label: string;
  headSha: string;
  spec: RunnerEnvironmentSpec;
  /** Resolved preview secrets. */
  env: Record<string, string>;
  /**
   * Take the commit from this worktree instead of the project workspace, for a
   * commit that has not been pushed. Its uncommitted edits are never included.
   */
  sourcePath?: string;
  /** Ref from `allocateRef`, for callers that record it before anything exists. */
  ref?: string;
  /** Fleet queue class; defaults to the PR environment class. */
  runnerClass?: string;
  /** Aborting before the stack exists makes `start` clean up and reject. */
  signal?: AbortSignal;
}

export interface EnvironmentRunner {
  readonly kind: 'local' | 'remote';
  /** Start (or enqueue) a build. Returns the ref to persist. */
  start(req: EnvironmentStartRequest): Promise<string>;
  status(ref: string): Promise<EnvironmentRunnerStatus>;
  /** Idempotent. Resolves once the stack is stopped or its stop is recorded. */
  stop(ref: string): Promise<void>;
  /** New log lines after `cursor`. */
  readLogs(ref: string, cursor: number): Promise<{ lines: string[]; cursor: number }>;
}

export interface EnvironmentTeardownResult {
  /** Container, volume and checkout are gone (see the module comment). */
  confirmed: boolean;
  /** What is still there, when not confirmed. */
  detail: string | null;
}

/** A runner for callers that own the environment's record and its cleanup. */
export interface ManagedEnvironmentRunner extends EnvironmentRunner {
  /** The ref `start` will use for `key`, so it can be recorded first. */
  allocateRef(key: string): string;
  /**
   * Recent output of the stack's containers. Empty on the fleet, where the
   * agent adds it to the environment log itself before it tears down.
   */
  captureContainerLogs(ref: string): Promise<string[]>;
  /**
   * Stop and check. Idempotent, and valid for a ref that was never started.
   * Throws when the answer could not be obtained.
   */
  teardown(ref: string): Promise<EnvironmentTeardownResult>;
}

/** Silence after a Spot interruption notice that proves the host is gone (EC2 allows two minutes). */
export const SPOT_RECLAIM_GRACE_MS = 5 * 60_000;

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('The environment was stopped before it started.');
}

/** The spec to boot, with the project's layer cache when there is one. */
async function withLayerCache(
  req: EnvironmentStartRequest,
  store: EnvironmentLayerCacheStore | undefined,
): Promise<RunnerEnvironmentSpec> {
  if (!store || req.spec.kind === 'dev_server') return req.spec;
  const layerCache = await store.open(req.orgId, req.project.id);
  return layerCache ? { ...req.spec, layerCache } : req.spec;
}

/** Lets the inner Docker pull base images through the Hub's mirror, like CI jobs do. */
function registryMirrorEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const mirror = env.FINALIZE_REGISTRY_MIRROR?.trim();
  return mirror ? { FINALIZE_REGISTRY_MIRROR: mirror } : {};
}

function splitLines(chunks: string[]): string[] {
  return chunks
    .join('')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.length > 0);
}

// Remote (runner fleet)

export interface RemoteEnvironmentRunnerDeps {
  store: BundleStore | null;
  prepareCheckout?: typeof prepareDeploymentCheckout;
  createBundle?: typeof createWorktreeBundle;
  removeDir?: (dir: string) => Promise<void>;
  scale?: () => void;
  now?: () => number;
  image?: string;
  layerCache?: EnvironmentLayerCacheStore;
  env?: NodeJS.ProcessEnv;
}

export function createRemoteEnvironmentRunner(
  deps: RemoteEnvironmentRunnerDeps,
): ManagedEnvironmentRunner {
  const prepareCheckout = deps.prepareCheckout ?? prepareDeploymentCheckout;
  const createBundle = deps.createBundle ?? createWorktreeBundle;
  const removeDir = deps.removeDir ?? ((dir) => rm(dir, { recursive: true, force: true }));
  const scale = deps.scale ?? (() => void reconcileFleetCapacity());
  const now = deps.now ?? Date.now;

  return {
    kind: 'remote',
    async start(req) {
      const store = deps.store;
      if (!store) {
        throw new Error(
          'The runner fleet has no worktree store (set FINALIZE_WORKTREE_BUCKET or FINALIZE_RUNNER_BUNDLE_DIR), so an environment cannot ship its code.',
        );
      }
      const runId = `prenv-${req.key}`;
      // A bundle only carries commits, so a session worktree can be read as is.
      const checkout = req.sourcePath
        ? null
        : await prepareCheckout({ project: req.project, ref: req.headSha });
      let worktreeRef: WorktreeRef;
      try {
        const base = await createBundle({
          worktreePath: checkout?.worktreePath ?? req.sourcePath!,
          key: worktreeBundleKey(req.orgId, runId, req.headSha),
          store,
          rev: req.headSha,
        });
        const getUrl = store.presignGet ? await store.presignGet(base.key) : null;
        worktreeRef = getUrl ? { ...base, getUrl } : base;
      } finally {
        if (checkout) await removeDir(checkout.worktreePath).catch(() => {});
      }
      assertNotAborted(req.signal);
      const environment = await withLayerCache(req, deps.layerCache);
      assertNotAborted(req.signal);
      const image = deps.image ?? resolveRunsOnImage(ENVIRONMENT_RUNS_ON) ?? '';
      const wire: RunnerJobWireSpec = {
        orgId: req.orgId,
        projectId: req.project.id,
        runId,
        jobId: req.label,
        matrixKey: 'environment',
        image,
        runsOn: ENVIRONMENT_RUNS_ON,
        composeProjectName: req.spec.composeProject,
        env: { ...registryMirrorEnv(deps.env ?? process.env), ...req.env },
        // A PR environment is what testers click: run it at full host size,
        // not under the GitHub-parity gate caps.
        resourceProfile: 'unconstrained',
        minimalEnv: true,
        worktreeRef,
        kind: 'environment',
        environment,
        headSha: req.headSha,
      };
      const ref = enqueueRunnerJob({
        id: req.ref,
        orgId: req.orgId || 'default',
        projectId: req.project.id,
        runId,
        jobId: wire.jobId,
        matrixKey: wire.matrixKey,
        image,
        runnerClass: req.runnerClass ?? resolveEnvironmentRunnerClass(),
        kind: 'environment',
        specJson: JSON.stringify(wire),
        now: now(),
      });
      scale();
      return ref;
    },
    async status(ref) {
      const row = getRunnerJobStatus(ref);
      if (!row) return { state: 'lost', upstream: null, detail: 'runner job record is gone' };
      switch (row.state) {
        case 'queued':
          return { state: 'pending', upstream: null, detail: null };
        case 'claimed':
        case 'running':
          return row.endpoint
            ? { state: 'ready', upstream: row.endpoint, detail: null }
            : { state: 'starting', upstream: null, detail: null };
        case 'failed':
          return { state: 'failed', upstream: null, detail: row.detail };
        case 'lost':
          return { state: 'lost', upstream: null, detail: row.detail ?? 'runner lost' };
        default:
          return { state: 'stopped', upstream: null, detail: row.detail };
      }
    },
    async stop(ref) {
      // The agent sees 410 on its next heartbeat and tears the stack down;
      // its DinD container takes the whole inner graph with it.
      if (cancelRunnerJob({ jobId: ref, detail: 'PR environment stopped', now: now() })) scale();
    },
    async readLogs(ref, cursor) {
      const frames = readRunnerJobLogs({ jobId: ref, afterSeq: cursor });
      if (!frames.length) return { lines: [], cursor };
      return {
        lines: splitLines(frames.map((f) => f.data)),
        cursor: frames[frames.length - 1].seq,
      };
    },
    allocateRef: () => randomUUID(),
    captureContainerLogs: async () => [],
    async teardown(ref) {
      if (cancelRunnerJob({ jobId: ref, detail: 'environment stopped', now: now() })) scale();
      const job = runnerJobCleanupEvidence(ref);
      if (!job?.claimedBy || job.confirmedAt !== null || job.agentState === 'dead') {
        return { confirmed: true, detail: null };
      }
      const lastSeen = job.agentLastSeenAt ?? 0;
      if (
        job.spotInterruptionAt !== null &&
        now() - Math.max(lastSeen, job.spotInterruptionAt) >= SPOT_RECLAIM_GRACE_MS
      ) {
        return { confirmed: true, detail: null };
      }
      const seconds = Math.max(0, Math.round((now() - lastSeen) / 1000));
      return {
        confirmed: false,
        detail: `the runner has not confirmed its teardown (last heard from ${seconds}s ago)`,
      };
    },
  };
}

// Local (DinD on the Hub host)

export interface LocalEnvironmentDocker extends EnvironmentDocker {
  start(opts: JobContainerOptions): Promise<void>;
  /** True when `file` exists inside the container. Throws when docker could not be asked. */
  hasFile(name: string, file: string): Promise<boolean>;
  /**
   * Empty a checkout as root. A stack's own containers can write root-owned
   * files into it, which the Hub's user cannot delete.
   */
  emptyDirAsRoot(dir: string, image: string): Promise<void>;
}

const EMPTY_DIR_TIMEOUT_MS = 5 * 60_000;

export function realLocalEnvironmentDocker(): LocalEnvironmentDocker {
  const base = realEnvironmentDockerOps();
  return {
    ...base,
    start: (opts) => startJobContainer(opts),
    async hasFile(name, file) {
      try {
        await execFileAsync('docker', ['exec', name, 'test', '-f', file]);
        return true;
      } catch (err) {
        // `test -f` exits 1 silently; anything on stderr is docker failing.
        const e = err as { code?: unknown; stderr?: unknown };
        if (e.code === 1 && !String(e.stderr ?? '').trim()) return false;
        throw err;
      }
    },
    async emptyDirAsRoot(dir, image) {
      await execFileAsync(
        'docker',
        [
          'run',
          '--rm',
          '--network=none',
          '--user=0',
          '--entrypoint=find',
          '-v',
          `${resolveHostMountPath(dir)}:/target`,
          image,
          '/target',
          '-mindepth',
          '1',
          '-delete',
        ],
        { timeout: EMPTY_DIR_TIMEOUT_MS },
      );
    },
  };
}

/** Where local environment checkouts live (host-translatable, like `.finalize-source`). */
export function localEnvironmentRoot(workspacesRoot: string = WORKSPACES_ROOT): string {
  return path.join(workspacesRoot, '.pr-environments');
}

/** Who a checkout belongs to, kept beside it because a directory has no labels. */
export interface EnvironmentCheckoutOwner {
  hub: string;
  org: string;
  createdAt: number;
  /** By when its container has ended itself. */
  expiresAt: number;
}

const OWNERS_DIR = '.owners';

const ownerFile = (root: string, ref: string) => path.join(root, OWNERS_DIR, `${ref}.json`);

export interface EnvironmentCheckout {
  ref: string;
  /** Null for a directory without an owner file. */
  owner: EnvironmentCheckoutOwner | null;
}

function parseOwner(raw: string): EnvironmentCheckoutOwner | null {
  try {
    const v = JSON.parse(raw) as Partial<EnvironmentCheckoutOwner>;
    return typeof v.hub === 'string' &&
      typeof v.org === 'string' &&
      typeof v.createdAt === 'number' &&
      typeof v.expiresAt === 'number'
      ? { hub: v.hub, org: v.org, createdAt: v.createdAt, expiresAt: v.expiresAt }
      : null;
  } catch {
    return null;
  }
}

/**
 * Local environment checkouts and owner files under `root`; an owner file whose
 * directory is gone counts too. Throws when the directory cannot be read.
 */
export async function listEnvironmentCheckouts(
  root: string = localEnvironmentRoot(),
): Promise<EnvironmentCheckout[]> {
  const names = async (dir: string): Promise<string[]> => {
    try {
      return await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  };
  const refs = new Set((await names(root)).filter((n) => !n.startsWith('.')));
  for (const file of await names(path.join(root, OWNERS_DIR))) {
    if (file.endsWith('.json')) refs.add(file.slice(0, -'.json'.length));
  }
  return Promise.all(
    [...refs].map(async (ref) => {
      try {
        return { ref, owner: parseOwner(await readFile(ownerFile(root, ref), 'utf8')) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ref, owner: null };
        throw err;
      }
    }),
  );
}

/** Refs whose local start has not returned, or did so a moment ago (then until when). */
const localStarts = new Map<string, number>();
/** Time for the caller of `start` to record the ref it got back. */
const START_SETTLE_MS = 60_000;

/** Whether this process is starting `ref`. Its record may not name the ref yet. */
export function localEnvironmentStarting(ref: string, now = Date.now()): boolean {
  const until = localStarts.get(ref);
  if (until === undefined) return false;
  if (now < until) return true;
  localStarts.delete(ref);
  return false;
}

export interface LocalEnvironmentRunnerDeps {
  /**
   * Identity stamped on everything created, which lets the sweep remove
   * leftovers. Without it nothing is stamped and nothing is ever swept.
   */
  hubId?: () => string;
  now?: () => number;
  docker?: LocalEnvironmentDocker;
  prepareCheckout?: typeof prepareDeploymentCheckout;
  removeDir?: (dir: string) => Promise<void>;
  /** Whether a path still exists. Throws when that could not be determined. */
  dirExists?: (dir: string) => Promise<boolean>;
  root?: string;
  image?: string;
  env?: NodeJS.ProcessEnv;
  /** Delay between container checks after a failed bring-up. */
  containerCheckRetryMs?: number;
  /** Health-probe / ready-marker retry interval (tests). */
  healthPollMs?: number;
  layerCache?: EnvironmentLayerCacheStore;
  /** Called once per environment that came up or failed to. Must not throw. */
  onBoot?: (event: EnvironmentBootEvent) => void;
}

interface LocalRecord {
  status: EnvironmentRunnerStatus;
  logs: string[];
  /** Absolute index of `logs[0]`. */
  logBase: number;
  abort: AbortController;
}

const LOCAL_LOG_KEEP = 500;

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function createLocalEnvironmentRunner(
  deps: LocalEnvironmentRunnerDeps = {},
): ManagedEnvironmentRunner {
  const docker = deps.docker ?? realLocalEnvironmentDocker();
  const prepareCheckout = deps.prepareCheckout ?? prepareDeploymentCheckout;
  const removeDir = deps.removeDir ?? ((dir) => rm(dir, { recursive: true, force: true }));
  const dirExists = deps.dirExists ?? pathExists;
  const root = deps.root ?? localEnvironmentRoot();
  const image = () => deps.image ?? resolveRunsOnImage(ENVIRONMENT_RUNS_ON) ?? '';
  const env = deps.env ?? process.env;
  // Loopback unless the Hub reaches containers through a docker-host gateway.
  const gatewayHost = env.AGENT_HUB_PREVIEW_HEALTH_HOST?.trim() || '127.0.0.1';
  const publishHost =
    env.FINALIZE_ENV_PUBLISH_HOST?.trim() ||
    (env.AGENT_HUB_PREVIEW_HEALTH_HOST?.trim() ? undefined : '127.0.0.1');
  const records = new Map<string, LocalRecord>();

  const now = deps.now ?? Date.now;

  const dirFor = (ref: string) => path.join(root, ref);

  /** Remove a checkout and then its owner file, which must outlive a failure. */
  async function removeCheckout(ref: string): Promise<void> {
    await removeDir(dirFor(ref));
    if (deps.hubId) await rm(ownerFile(root, ref), { force: true });
  }

  /** For paths that cannot wait: what stays is logged and left to the sweep. */
  async function tryRemoveCheckout(ref: string): Promise<void> {
    await removeCheckout(ref).catch((err: unknown) =>
      console.warn(
        `[pr-env] could not remove checkout ${dirFor(ref)}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  /** Label values for what `start` creates, after writing the checkout's owner file. */
  async function stamp(
    ref: string,
    orgId: string,
    lifetimeSeconds: number,
  ): Promise<Record<string, string>> {
    if (!deps.hubId) return {};
    const createdAt = now();
    const owner: EnvironmentCheckoutOwner = {
      hub: deps.hubId(),
      org: orgId,
      createdAt,
      expiresAt: createdAt + lifetimeSeconds * 1000,
    };
    const file = ownerFile(root, ref);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(owner));
    return {
      [ENVIRONMENT_HUB_LABEL]: owner.hub,
      [ENVIRONMENT_ORG_LABEL]: owner.org,
      [ENVIRONMENT_CREATED_LABEL]: String(owner.createdAt),
      [ENVIRONMENT_EXPIRES_LABEL]: String(owner.expiresAt),
    };
  }

  function append(rec: LocalRecord, chunk: string): void {
    for (const line of splitLines([chunk])) rec.logs.push(line);
    const excess = rec.logs.length - LOCAL_LOG_KEEP;
    if (excess > 0) {
      rec.logs.splice(0, excess);
      rec.logBase += excess;
    }
  }

  async function bringUp(
    ref: string,
    req: EnvironmentStartRequest,
    rec: LocalRecord,
    boot: EnvironmentBoot,
    booted: (outcome: EnvironmentBootEvent['outcome']) => void,
  ) {
    const name = environmentContainerName(ref);
    const exec = createEnvironmentExec(docker, name, (_phase, _stream, data) => append(rec, data));
    const result = await runEnvironmentBringup({
      spec: req.spec,
      env: req.env,
      exec,
      log: (line) => append(rec, line),
      signal: rec.abort.signal,
      healthPollMs: deps.healthPollMs,
      boot,
    });
    if (rec.abort.signal.aborted) return;
    if (!result.ok) {
      // Same rule as the fleet agent: a container that died under bring-up
      // is a loss (requeued), not an app failure.
      if (await containerConfirmedDown(docker, name, { delayMs: deps.containerCheckRetryMs })) {
        append(rec, `!! ${CONTAINER_STOPPED_DURING_BRINGUP}`);
        rec.status = { state: 'lost', upstream: null, detail: CONTAINER_STOPPED_DURING_BRINGUP };
        booted('lost');
        return;
      }
      append(rec, `!! ${result.error}`);
      const dockerAnswers = await docker.isRunning(name).then(
        () => true,
        () => false,
      );
      rec.status = {
        state: 'failed',
        upstream: null,
        detail: result.error,
        ...(dockerAnswers ? {} : { infrastructure: true }),
      };
      booted('failed');
      return;
    }
    const port = await docker.hostPort(name, ENVIRONMENT_GATEWAY_PORT);
    rec.status = { state: 'ready', upstream: { host: gatewayHost, port }, detail: null };
    booted('ready');
    if (req.spec.kind === 'dev_server' || !req.spec.layerCache) return;
    const url = await deps.layerCache?.saveUrl(req.orgId, req.project.id);
    if (!url || rec.abort.signal.aborted) return;
    await saveEnvironmentLayers({
      exec,
      env: { ...req.env, ...environmentExecEnv(req.spec) },
      secrets: req.env,
      url,
      phase: 0,
      log: (line) => append(rec, line),
      signal: rec.abort.signal,
    });
  }

  async function stopContainer(ref: string, spec: RunnerEnvironmentSpec | null): Promise<void> {
    const name = environmentContainerName(ref);
    // Unknown (docker error) still attempts `compose down`; it is best-effort.
    if (spec && (await docker.isRunning(name).catch(() => true))) {
      const exec = createEnvironmentExec(docker, name, () => {});
      await exec(environmentTeardownCommand(spec), {
        env: environmentExecEnv(spec),
        phase: 0,
        deadlineMs: 120_000,
        quiet: true,
      }).catch(() => undefined);
    }
    // Removing the DinD container drops its inner graph (and so the stack).
    await docker.stopContainer(name);
  }

  const specs = new Map<string, RunnerEnvironmentSpec>();

  return {
    kind: 'local',
    async start(req) {
      const ref = req.ref ?? req.key;
      const dir = dirFor(ref);
      for (const [other, until] of localStarts) if (until <= now()) localStarts.delete(other);
      localStarts.set(ref, Infinity);
      const rec: LocalRecord = {
        status: { state: 'starting', upstream: null, detail: null },
        logs: [],
        logBase: 0,
        abort: new AbortController(),
      };
      records.set(ref, rec);
      specs.set(ref, req.spec);
      const boot = newEnvironmentBoot();
      let reported = false;
      /** Once per environment, and not for one somebody stopped. */
      const booted = (outcome: EnvironmentBootEvent['outcome']): void => {
        if (reported || req.signal?.aborted || rec.abort.signal.aborted) return;
        reported = true;
        deps.onBoot?.({
          orgId: req.orgId,
          projectId: req.project.id,
          label: req.label,
          backend: 'local',
          outcome,
          boot,
        });
      };
      let spec = req.spec;
      append(rec, `==> checking out ${req.headSha.slice(0, 12)}`);
      try {
        await tryRemoveCheckout(ref);
        const maxLifetimeSeconds = containerLifetimeSeconds(req.spec);
        const owner = await stamp(ref, req.orgId, maxLifetimeSeconds);
        const labels = { [ENVIRONMENT_LABEL]: ref, ...owner };
        await timePhase(
          boot.phases,
          'checkout',
          () =>
            prepareCheckout({
              project: req.project,
              ref: req.headSha,
              destDir: dir,
              ...(req.sourcePath ? { sourcePath: req.sourcePath } : {}),
            }),
          now,
        );
        spec = await withLayerCache(req, deps.layerCache);
        assertNotAborted(req.signal);
        append(rec, '==> starting environment container');
        const container: JobContainerOptions = {
          containerName: environmentContainerName(ref),
          image: image(),
          worktreePath: dir,
          composeProjectName: spec.composeProject,
          env: { ...registryMirrorEnv(env), ...req.env, ...environmentContainerEnv(spec) },
          labels,
          graphVolumeLabels: labels,
          maxLifetimeSeconds,
          resourceProfile: 'unconstrained',
          baseEnvOnly: true,
          publish: [{ containerPort: ENVIRONMENT_GATEWAY_PORT, hostIp: publishHost }],
        };
        await timePhase(boot.phases, 'container', () => docker.start(container), now);
      } catch (err) {
        booted('failed');
        await tryRemoveCheckout(ref);
        records.delete(ref);
        specs.delete(ref);
        throw err;
      } finally {
        localStarts.set(ref, now() + START_SETTLE_MS);
      }
      void bringUp(ref, { ...req, spec }, rec, boot, booted).catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        append(rec, `!! ${detail}`);
        rec.status = { state: 'failed', upstream: null, detail, infrastructure: true };
        booted('failed');
      });
      return ref;
    },
    async status(ref) {
      const name = environmentContainerName(ref);
      const rec = records.get(ref);
      if (rec) {
        if (rec.status.state !== 'ready') return rec.status;
        // A ready stack is only as alive as its container. A docker error
        // propagates (status unknown) rather than reading as a loss.
        if (await docker.isRunning(name)) return rec.status;
        rec.status = {
          state: 'lost',
          upstream: null,
          detail: 'the environment container stopped',
        };
        return rec.status;
      }
      // Not started by this process: read it back from docker.
      const running = await docker.isRunning(name);
      if (running === null) {
        return { state: 'lost', upstream: null, detail: 'the environment container is gone' };
      }
      if (!running || !(await docker.hasFile(name, ENVIRONMENT_READY_MARKER))) {
        return {
          state: 'lost',
          upstream: null,
          detail: running
            ? 'bring-up was interrupted by a Hub restart'
            : 'the environment container stopped',
        };
      }
      const port = await docker.hostPort(name, ENVIRONMENT_GATEWAY_PORT);
      const status: EnvironmentRunnerStatus = {
        state: 'ready',
        upstream: { host: gatewayHost, port },
        detail: null,
      };
      records.set(ref, {
        status,
        logs: [],
        logBase: 0,
        abort: new AbortController(),
      });
      return status;
    },
    async stop(ref) {
      const rec = records.get(ref);
      rec?.abort.abort();
      // The compose project name is only needed for `compose down`; removing
      // the container removes the stack either way.
      await stopContainer(ref, specs.get(ref) ?? null);
      await tryRemoveCheckout(ref);
      if (rec) rec.status = { state: 'stopped', upstream: null, detail: null };
      specs.delete(ref);
    },
    async readLogs(ref, cursor) {
      const rec = records.get(ref);
      if (!rec) return { lines: [], cursor };
      const end = rec.logBase + rec.logs.length;
      if (cursor >= end) return { lines: [], cursor };
      const from = Math.max(cursor, rec.logBase) - rec.logBase;
      return { lines: rec.logs.slice(from), cursor: end };
    },
    allocateRef: (key) => key,
    async captureContainerLogs(ref) {
      const name = environmentContainerName(ref);
      if ((await docker.isRunning(name)) !== true) return [];
      const spec = specs.get(ref) ?? null;
      const chunks: string[] = [];
      const exec = createEnvironmentExec(docker, name, (_p, _s, data) => chunks.push(data));
      await exec(environmentDiagnosticsCommand(spec, CAPTURED_CONTAINER_LOG_TAIL), {
        // After a Hub restart the spec is unknown; the container still carries
        // the compose project name, which is all `ps` and `logs` need.
        env: spec ? environmentExecEnv(spec) : {},
        phase: 0,
        deadlineMs: 60_000,
      });
      return splitLines(chunks);
    },
    async teardown(ref) {
      const name = environmentContainerName(ref);
      const dir = dirFor(ref);
      records.get(ref)?.abort.abort();
      await stopContainer(ref, specs.get(ref) ?? null);
      const left: string[] = [];
      if ((await docker.isRunning(name)) !== null) left.push(`container ${name}`);
      const volume = sanitizeVolumeName(name);
      if (await docker.volumeExists(volume)) left.push(`volume ${volume}`);
      try {
        await removeCheckout(ref);
      } catch {
        await docker.emptyDirAsRoot(dir, image());
        await removeCheckout(ref);
      }
      if (await dirExists(dir)) left.push(`checkout ${dir}`);
      if (left.length) return { confirmed: false, detail: `still present: ${left.join(', ')}` };
      records.delete(ref);
      specs.delete(ref);
      return { confirmed: true, detail: null };
    },
  };
}
