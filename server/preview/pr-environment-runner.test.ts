import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import type { Project } from '../types.js';
import { getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import {
  claimRunnerJob,
  getRunnerJobStatus,
  markRunnerJobCleanupConfirmed,
  markRunnerJobSpotInterruption,
  reapExpiredRunnerLeases,
  reportRunnerJob,
  setRunnerEnvironmentEndpoint,
} from '../finalize/runner-queue.js';
import type { BundleStore } from '../finalize/worktree-bundle.js';
import {
  ENVIRONMENT_GATEWAY_PORT,
  ENVIRONMENT_READY_MARKER,
} from '../finalize/runner-environment.js';
import { createRunnerPrEnvironmentRuntime } from './pr-environment-runner-runtime.js';
import type { PrEnvironmentDto } from './pr-environments.js';
import { isNoSuchContainerError } from '../finalize/runner-agent-environment.js';
import {
  createLocalEnvironmentRunner,
  SPOT_RECLAIM_GRACE_MS,
  createRemoteEnvironmentRunner,
  type EnvironmentStartRequest,
  type LocalEnvironmentDocker,
} from './pr-environment-runner.js';

const PROJECT = { id: 'p1' } as Project;
const SHA = 'c'.repeat(40);

const request = (key = 'env-1-aaaa'): EnvironmentStartRequest => ({
  key,
  orgId: 'org-1',
  project: PROJECT,
  label: 'pr-5',
  headSha: SHA,
  spec: {
    composeProject: 'pr-5',
    composeFile: 'compose.yml',
    service: 'web',
    port: 8080,
    health: '/',
    steps: [],
  },
  env: { TOKEN: 't' },
});

describe('remote environment runner', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'prenv-remote-'));
    setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
    initOrgsDb();
  });
  afterEach(() => {
    setOrgsDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  const store = { put: vi.fn(), get: vi.fn() } as unknown as BundleStore;

  function make() {
    const removeDir = vi.fn(async () => {});
    const scale = vi.fn();
    const runner = createRemoteEnvironmentRunner({
      store,
      image: 'runner:img',
      prepareCheckout: async () => ({ worktreePath: '/tmp/co', resolvedRef: SHA }),
      createBundle: async (a) => ({ key: a.key, sha256: 'abc', sizeBytes: 1 }),
      removeDir,
      scale,
      now: () => 1_000,
    });
    return { runner, removeDir, scale };
  }

  it('enqueues an environment job pinned to the head commit and scales the fleet', async () => {
    const { runner, removeDir, scale } = make();
    const ref = await runner.start(request());
    expect(removeDir).toHaveBeenCalledWith('/tmp/co');
    expect(scale).toHaveBeenCalled();
    expect(getRunnerJobStatus(ref)).toMatchObject({ kind: 'environment', state: 'queued' });
    const claimed = claimRunnerJob({ agentId: 'a1', leaseMs: 60_000, now: 2_000 });
    const spec = JSON.parse(claimed!.specJson);
    expect(spec).toMatchObject({
      kind: 'environment',
      headSha: SHA,
      composeProjectName: 'pr-5',
      env: { TOKEN: 't' },
      resourceProfile: 'unconstrained',
      minimalEnv: true,
      environment: { service: 'web', port: 8080 },
      worktreeRef: { sha256: 'abc' },
    });
    expect(await runner.status(ref)).toMatchObject({ state: 'starting' });
    setRunnerEnvironmentEndpoint({
      jobId: ref,
      agentId: 'a1',
      endpoint: { host: '10.0.0.4', port: 32111 },
      now: 3_000,
    });
    expect(await runner.status(ref)).toEqual({
      state: 'ready',
      upstream: { host: '10.0.0.4', port: 32111 },
      detail: null,
    });
  });

  it('ships the layer cache and registry mirror, but no cache for a dev server', async () => {
    const open = vi.fn(async () => ({ restoreUrl: 'https://down' }));
    const start = async (req: EnvironmentStartRequest) => {
      await createRemoteEnvironmentRunner({
        store,
        image: 'runner:img',
        prepareCheckout: async () => ({ worktreePath: '/tmp/co', resolvedRef: SHA }),
        createBundle: async (a) => ({ key: a.key, sha256: 'abc', sizeBytes: 1 }),
        removeDir: async () => {},
        scale: () => {},
        layerCache: { open, saveUrl: async () => null },
        env: { FINALIZE_REGISTRY_MIRROR: 'http://mirror:5000' },
      }).start(req);
      return JSON.parse(claimRunnerJob({ agentId: 'a1', leaseMs: 1, now: 2_000 })!.specJson);
    };
    const wire = await start(request());
    expect(open).toHaveBeenCalledWith('org-1', 'p1');
    expect(wire.environment.layerCache).toEqual({ restoreUrl: 'https://down' });
    expect(wire.env).toEqual({ TOKEN: 't', FINALIZE_REGISTRY_MIRROR: 'http://mirror:5000' });

    const devServer = await start({
      ...request('env-2'),
      spec: {
        kind: 'dev_server',
        composeProject: 'qa-1',
        startCommand: 'npm start',
        ports: [{ port: 3000, label: 'web' }],
        health: '/',
      },
    });
    expect(devServer.environment.layerCache).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('queues on the on-demand class when an on-demand pool is configured', async () => {
    vi.stubEnv('FINALIZE_FLEET_ECS_CLUSTER', 'c');
    vi.stubEnv('FINALIZE_FLEET_ONDEMAND_ECS_SERVICE', 'svc-od');
    try {
      const { runner } = make();
      const ref = await runner.start(request());
      expect(getRunnerJobStatus(ref)).toMatchObject({ runnerClass: 'ondemand' });
      // A Spot (default-class) agent must not pick it up.
      expect(claimRunnerJob({ agentId: 'spot', leaseMs: 60_000, now: 2_000 })).toBeNull();
      expect(
        claimRunnerJob({ agentId: 'od', runnerClass: 'ondemand', leaseMs: 60_000, now: 2_000 }),
      ).toMatchObject({ id: ref });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an agent-reported loss during bring-up is requeued by the runtime', async () => {
    const { runner } = make();
    const rt = createRunnerPrEnvironmentRuntime({
      runner,
      readPreviewConfig: async () => ({
        compose: 'compose.yml',
        service: 'web',
        port: 8080,
        health: '/',
        healthTimeoutMinutes: 5,
        steps: [],
        secrets: [],
      }),
      resolveSecrets: () => ({}),
      orgId: () => 'org-1',
      startTimer: () => ({ stop: () => {} }),
      log: () => {},
    });
    const r = { building: vi.fn(), ready: vi.fn(), failed: vi.fn(), lost: vi.fn(), log: vi.fn() };
    await rt.build({
      project: PROJECT,
      env: { id: 'env-1', prNumber: 5, headSha: SHA } as PrEnvironmentDto,
      reporter: r,
    });
    const ref = r.building.mock.calls[0][0] as string;
    claimRunnerJob({ agentId: 'a1', leaseMs: 60_000, now: 2_000 });
    // What POST /environment {status:'lost'} records.
    reportRunnerJob({
      jobId: ref,
      state: 'lost',
      detail: 'the environment container stopped during bring-up',
      now: 3_000,
    });
    await rt.tick();
    expect(r.failed).not.toHaveBeenCalled();
    expect(r.lost).toHaveBeenCalledWith(expect.stringContaining('stopped during bring-up'), {
      requeue: true,
    });
  });

  it('a reaped lease reads as lost; stop cancels idempotently', async () => {
    const { runner } = make();
    const ref = await runner.start(request());
    claimRunnerJob({ agentId: 'a1', leaseMs: 1_000, now: 2_000 });
    reapExpiredRunnerLeases(10_000);
    expect(await runner.status(ref)).toMatchObject({ state: 'lost' });

    const other = await runner.start(request('env-2-bbbb'));
    await runner.stop(other);
    await runner.stop(other);
    expect(await runner.status(other)).toMatchObject({ state: 'stopped' });
  });

  it('names the queue job after the request label', async () => {
    const { runner } = make();
    await runner.start(request());
    expect(claimRunnerJob({ agentId: 'a1', leaseMs: 60_000, now: 2_000 })).toMatchObject({
      jobId: 'pr-5',
      runId: 'prenv-env-1-aaaa',
    });
  });

  it('bundles an unpushed commit straight from the source worktree, under the recorded ref', async () => {
    const prepareCheckout = vi.fn();
    const createBundle = vi.fn(async (a: { key: string }) => ({
      key: a.key,
      sha256: 'abc',
      sizeBytes: 1,
    }));
    const removeDir = vi.fn(async () => {});
    const runner = createRemoteEnvironmentRunner({
      store,
      image: 'runner:img',
      prepareCheckout,
      createBundle,
      removeDir,
      scale: vi.fn(),
      now: () => 1_000,
    });
    const ref = runner.allocateRef('k');
    await runner.start({ ...request(), ref, sourcePath: '/ws/session', runnerClass: 'default' });
    expect(createBundle).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: '/ws/session', rev: SHA }),
    );
    expect(prepareCheckout).not.toHaveBeenCalled();
    // The source is the session's own worktree and must survive.
    expect(removeDir).not.toHaveBeenCalled();
    expect(getRunnerJobStatus(ref)).toMatchObject({ state: 'queued', runnerClass: 'default' });
  });

  it('never enqueues a start that was aborted while bundling', async () => {
    const abort = new AbortController();
    const scale = vi.fn();
    const runner = createRemoteEnvironmentRunner({
      store,
      image: 'runner:img',
      createBundle: async (a) => {
        abort.abort();
        return { key: a.key, sha256: 'abc', sizeBytes: 1 };
      },
      scale,
    });
    const ref = runner.allocateRef('k');
    await expect(
      runner.start({ ...request(), ref, sourcePath: '/ws/session', signal: abort.signal }),
    ).rejects.toThrow(/stopped before it started/);
    expect(getRunnerJobStatus(ref)).toBeNull();
    expect(scale).not.toHaveBeenCalled();
  });

  describe('teardown confirmation', () => {
    let clock = 0;
    const managed = () =>
      createRemoteEnvironmentRunner({
        store,
        image: 'runner:img',
        createBundle: async (a) => ({ key: a.key, sha256: 'abc', sizeBytes: 1 }),
        scale: vi.fn(),
        now: () => clock,
      });
    const agent = (jobId: string | null, state = 'busy', lastSeen = 2_000) =>
      getOrgsDb()
        .prepare(
          `INSERT OR REPLACE INTO runner_agents
             (id, org_scope, state, current_job_id, registered_at, last_seen_at)
           VALUES ('a1', 'shared', ?, ?, 1, ?)`,
        )
        .run(state, jobId, lastSeen);
    const claimed = async () => {
      clock = 1_000;
      const runner = managed();
      const ref = await runner.start({ ...request(), sourcePath: '/ws/s' });
      claimRunnerJob({ agentId: 'a1', leaseMs: 60_000, now: 2_000 });
      agent(ref);
      return { runner, ref };
    };

    it('is immediate for a job no runner claimed, or that never existed', async () => {
      const runner = managed();
      const ref = await runner.start({ ...request(), sourcePath: '/ws/s' });
      expect(await runner.teardown(ref)).toEqual({ confirmed: true, detail: null });
      expect(claimRunnerJob({ agentId: 'a1', leaseMs: 1, now: 2_000 })).toBeNull();
      expect(await runner.teardown('never-enqueued')).toMatchObject({ confirmed: true });
    });

    it('waits for the runner to confirm; silence or a bare finish confirms nothing', async () => {
      const { runner, ref } = await claimed();
      clock = 62_000;
      expect(await runner.teardown(ref)).toEqual({
        confirmed: false,
        detail: 'the runner has not confirmed its teardown (last heard from 60s ago)',
      });
      clock = 24 * 60 * 60_000;
      expect(await runner.teardown(ref)).toMatchObject({ confirmed: false });
      // Finished and moved on without saying the box is clean.
      agent(null, 'idle');
      expect(await runner.teardown(ref)).toMatchObject({ confirmed: false });
      markRunnerJobCleanupConfirmed(ref, 5_000);
      expect(await runner.teardown(ref)).toMatchObject({ confirmed: true });
    });

    it('accepts a reclaimed Spot host once it has gone silent, and a retired agent', async () => {
      const { runner, ref } = await claimed();
      markRunnerJobSpotInterruption({ jobId: ref, agentId: 'a1', now: 3_000 });
      clock = 3_000 + SPOT_RECLAIM_GRACE_MS - 1;
      expect(await runner.teardown(ref)).toMatchObject({ confirmed: false });
      clock += 1;
      expect(await runner.teardown(ref)).toMatchObject({ confirmed: true });

      clock = 3_000;
      agent(ref, 'dead');
      expect(await runner.teardown(ref)).toMatchObject({ confirmed: true });
    });
  });

  it('refuses to start without a worktree store', async () => {
    const runner = createRemoteEnvironmentRunner({ store: null });
    await expect(runner.start(request())).rejects.toThrow(/no worktree store/);
  });
});

function fakeDocker(state: {
  running: boolean | null;
  ready: boolean;
  inspectErrors?: number;
  killDuring?: string;
  volume?: boolean;
}) {
  const execs: string[] = [];
  const docker: LocalEnvironmentDocker & { start: ReturnType<typeof vi.fn> } = {
    start: vi.fn(async () => {
      state.running = true;
    }),
    startContainer: vi.fn(),
    async execStep(_name, run, _env, onLog) {
      execs.push(run);
      if (state.killDuring && run.startsWith(state.killDuring)) {
        state.running = false;
        return 137;
      }
      if (run.startsWith('curl')) onLog('stdout', '200');
      if (run.startsWith('touch')) state.ready = true;
      return 0;
    },
    hostPort: vi.fn(async () => 40001),
    stopContainer: vi.fn(async () => {
      state.running = null;
    }),
    isRunning: async () => {
      if (state.inspectErrors) {
        state.inspectErrors -= 1;
        throw Object.assign(new Error('Cannot connect to the Docker daemon'), { stderr: 'x' });
      }
      return state.running;
    },
    hasFile: async (_n, f) => f === ENVIRONMENT_READY_MARKER && state.ready,
    volumeExists: async () => state.volume === true,
    emptyDirAsRoot: vi.fn(async () => {}),
  };
  return { docker, execs };
}

const settle = async (cond: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('condition not reached');
};

describe('local environment runner', () => {
  const base = (docker: LocalEnvironmentDocker, env: NodeJS.ProcessEnv = {}) =>
    createLocalEnvironmentRunner({
      docker,
      env,
      root: '/ws/.pr-environments',
      image: 'runner:img',
      prepareCheckout: vi.fn(async () => ({ worktreePath: 'x', resolvedRef: SHA })),
      removeDir: async () => {},
      containerCheckRetryMs: 1,
      healthPollMs: 1,
    });

  it('boots the stack in a DinD container with the gateway published on loopback', async () => {
    const state = { running: null as boolean | null, ready: false };
    const { docker, execs } = fakeDocker(state);
    const runner = base(docker);
    const ref = await runner.start(request());
    expect(docker.start).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: 'prenv-env-1-aaaa',
        worktreePath: '/ws/.pr-environments/env-1-aaaa',
        publish: [{ containerPort: ENVIRONMENT_GATEWAY_PORT, hostIp: '127.0.0.1' }],
        baseEnvOnly: true,
      }),
    );
    await settle(async () => (await runner.status(ref)).state === 'ready');
    expect(await runner.status(ref)).toMatchObject({
      upstream: { host: '127.0.0.1', port: 40001 },
    });
    expect(execs).toContain('docker compose up -d --no-build --remove-orphans');
    const logs = await runner.readLogs(ref, -1);
    expect(logs.lines).toContain('==> environment is healthy');
  });

  it('reports the boot, and saves its layers in the background until it is stopped', async () => {
    const { docker, execs } = fakeDocker({ running: null, ready: false });
    const exec = docker.execStep;
    let saveAborted = false;
    docker.execStep = (name, run, env, onLog, signal) => {
      if (!run.includes('buildx bake')) return exec(name, run, env, onLog, signal);
      execs.push(`save to ${env.AH_LAYER_CACHE_URL}`);
      return new Promise((resolve) =>
        signal?.addEventListener('abort', () => {
          saveAborted = true;
          resolve(137);
        }),
      );
    };
    const onBoot = vi.fn();
    const runner = createLocalEnvironmentRunner({
      docker,
      env: {},
      root: '/ws/.pr-environments',
      image: 'runner:img',
      prepareCheckout: vi.fn(async () => ({ worktreePath: 'x', resolvedRef: SHA })),
      removeDir: async () => {},
      dirExists: async () => false,
      healthPollMs: 1,
      onBoot,
      layerCache: {
        open: async () => ({ restoreUrl: null }),
        saveUrl: async (org, project) => `https://up/${org}/${project}`,
      },
    });
    const ref = await runner.start(request());
    expect(docker.start.mock.calls[0][0].env).toEqual({
      TOKEN: 't',
      AGENT_HUB_RUNNER_IMAGE_STORE: 'containerd',
    });
    await settle(async () => execs.includes('save to https://up/org-1/p1'));
    expect(await runner.status(ref)).toMatchObject({ state: 'ready' });
    expect(onBoot.mock.calls).toEqual([
      [
        {
          orgId: 'org-1',
          projectId: 'p1',
          label: 'pr-5',
          backend: 'local',
          outcome: 'ready',
          boot: {
            layerCache: 'miss',
            phases: expect.objectContaining({
              checkout: expect.any(Number),
              container: expect.any(Number),
              build: expect.any(Number),
            }),
          },
        },
      ],
    ]);
    expect(await runner.teardown(ref)).toEqual({ confirmed: true, detail: null });
    expect(saveAborted).toBe(true);
  });

  it.each([
    ['the checkout', 'failed', ['checkout']],
    ['the container start', 'failed', ['checkout', 'container']],
    ['bring-up', 'failed', ['checkout', 'container', 'build', 'start', 'health']],
    ['the container during bring-up', 'lost', ['checkout', 'container', 'build', 'start']],
  ])('reports what was measured, once, when %s fails', async (what, outcome, phases) => {
    const { docker } = fakeDocker({
      running: null,
      ready: false,
      ...(outcome === 'lost' ? { killDuring: 'docker compose up' } : {}),
    });
    const boom = async (): Promise<never> => {
      throw new Error('boom');
    };
    if (what === 'the container start') docker.start.mockImplementation(boom);
    if (what === 'bring-up') docker.hostPort = boom;
    const onBoot = vi.fn();
    const runner = createLocalEnvironmentRunner({
      docker,
      env: {},
      root: '/ws/.pr-environments',
      image: 'runner:img',
      prepareCheckout:
        what === 'the checkout' ? boom : async () => ({ worktreePath: 'x', resolvedRef: SHA }),
      removeDir: async () => {},
      containerCheckRetryMs: 1,
      healthPollMs: 1,
      onBoot,
    });
    const started = runner.start(request());
    if (what === 'the checkout' || what === 'the container start') {
      await expect(started).rejects.toThrow('boom');
    } else {
      const ref = await started;
      await settle(async () => (await runner.status(ref)).state === outcome);
    }
    expect(onBoot).toHaveBeenCalledTimes(1);
    const event = onBoot.mock.calls[0][0];
    expect(event.outcome).toBe(outcome);
    expect(Object.keys(event.boot.phases)).toEqual(phases);
  });

  it('after a Hub restart reads a healthy stack back from docker, and an interrupted one as lost', async () => {
    const state = { running: true as boolean | null, ready: true };
    const { docker } = fakeDocker(state);
    const fresh = base(docker, { AGENT_HUB_PREVIEW_HEALTH_HOST: 'host.docker.internal' });
    expect(await fresh.status('env-1-aaaa')).toEqual({
      state: 'ready',
      upstream: { host: 'host.docker.internal', port: 40001 },
      detail: null,
    });
    state.ready = false;
    expect(await base(docker).status('env-1-aaaa')).toMatchObject({
      state: 'lost',
      detail: 'bring-up was interrupted by a Hub restart',
    });
    state.running = null;
    expect(await base(docker).status('env-1-aaaa')).toMatchObject({ state: 'lost' });
  });

  it('a container that dies during a seed step is lost (requeued), not failed', async () => {
    const state = {
      running: null as boolean | null,
      ready: false,
      killDuring: 'docker compose up',
    };
    const { docker } = fakeDocker(state);
    const runner = base(docker);
    const rt = createRunnerPrEnvironmentRuntime({
      runner,
      readPreviewConfig: async () => ({
        compose: 'compose.yml',
        service: 'web',
        port: 8080,
        health: '/',
        healthTimeoutMinutes: 5,
        steps: [],
        secrets: [],
      }),
      resolveSecrets: () => ({}),
      orgId: () => 'o',
      startTimer: () => ({ stop: () => {} }),
      log: () => {},
    });
    const r = { building: vi.fn(), ready: vi.fn(), failed: vi.fn(), lost: vi.fn(), log: vi.fn() };
    await rt.build({
      project: PROJECT,
      env: { id: 'env-1', prNumber: 5, headSha: SHA } as PrEnvironmentDto,
      reporter: r,
    });
    const ref = r.building.mock.calls[0][0] as string;
    await settle(async () => (await runner.status(ref)).state !== 'starting');
    expect(await runner.status(ref)).toMatchObject({
      state: 'lost',
      detail: 'the environment container stopped during bring-up',
    });
    await rt.tick();
    expect(r.failed).not.toHaveBeenCalled();
    expect(r.lost).toHaveBeenCalledWith(expect.any(String), { requeue: true });
  });

  it('is never ready when the ready marker could not be written', async () => {
    const state = { running: null as boolean | null, ready: false };
    const { docker } = fakeDocker(state);
    const exec = docker.execStep;
    docker.execStep = async (n, run, e, onLog, sig) =>
      run.startsWith('touch') ? 1 : exec(n, run, e, onLog, sig);
    const runner = base(docker);
    const ref = await runner.start(request());
    await settle(async () => (await runner.status(ref)).state !== 'starting');
    expect(await runner.status(ref)).toMatchObject({
      state: 'failed',
      detail: 'Could not record the environment as ready (exit 1).',
    });
  });

  it('a bring-up failure with the container still up stays failed', async () => {
    const state = { running: null as boolean | null, ready: false };
    const { docker } = fakeDocker(state);
    docker.execStep = async (_n, run) => (run.startsWith('docker compose up') ? 1 : 0);
    const runner = base(docker);
    const ref = await runner.start(request());
    await settle(async () => (await runner.status(ref)).state !== 'starting');
    expect(await runner.status(ref)).toMatchObject({ state: 'failed' });
  });

  it('detects a ready container that died, and stop is idempotent', async () => {
    const state = { running: null as boolean | null, ready: false };
    const { docker, execs } = fakeDocker(state);
    const runner = base(docker);
    const ref = await runner.start(request());
    await settle(async () => (await runner.status(ref)).state === 'ready');
    state.running = false;
    expect(await runner.status(ref)).toMatchObject({ state: 'lost' });
    state.running = true;
    await runner.stop(ref);
    await runner.stop(ref);
    expect(execs.filter((r) => r.startsWith('docker compose down'))).toHaveLength(1);
    expect(docker.stopContainer).toHaveBeenCalledTimes(2);
    expect(await runner.status(ref)).toMatchObject({ state: 'stopped' });
  });

  it('flags a boot failure as infrastructure when docker cannot say how the container is', async () => {
    const state = { running: null as boolean | null, ready: false, inspectErrors: 0 };
    const { docker } = fakeDocker(state);
    docker.execStep = async (_n, run) => {
      if (!run.startsWith('docker compose up')) return 0;
      state.inspectErrors = 10;
      return 1;
    };
    const runner = base(docker);
    const ref = await runner.start(request());
    await settle(async () => (await runner.status(ref)).state !== 'starting');
    expect(await runner.status(ref)).toMatchObject({ state: 'failed', infrastructure: true });
  });

  it('clones the source worktree, and an abort during the clone starts no container', async () => {
    const { docker } = fakeDocker({ running: null, ready: false });
    const abort = new AbortController();
    const prepareCheckout = vi.fn(async () => {
      abort.abort();
      return { worktreePath: 'x', resolvedRef: SHA };
    });
    const removeDir = vi.fn(async () => {});
    const runner = createLocalEnvironmentRunner({
      docker,
      env: {},
      root: '/ws/.pr-environments',
      image: 'runner:img',
      prepareCheckout,
      removeDir,
    });
    await expect(
      runner.start({ ...request(), sourcePath: '/ws/session', signal: abort.signal }),
    ).rejects.toThrow(/stopped before it started/);
    expect(prepareCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ sourcePath: '/ws/session', ref: SHA }),
    );
    expect(docker.start).not.toHaveBeenCalled();
    expect(removeDir).toHaveBeenLastCalledWith('/ws/.pr-environments/env-1-aaaa');
  });

  describe('teardown confirmation', () => {
    const setup = (state: Parameters<typeof fakeDocker>[0], dir = { exists: true }) => {
      const { docker } = fakeDocker(state);
      const removeDir = vi.fn(async () => {
        dir.exists = false;
      });
      const runner = createLocalEnvironmentRunner({
        docker,
        env: {},
        root: '/ws/.pr-environments',
        image: 'runner:img',
        removeDir,
        dirExists: async () => dir.exists,
      });
      return { docker, runner, removeDir };
    };

    it('needs the container, the volume and the checkout gone, and repeats safely', async () => {
      const state = { running: true as boolean | null, ready: true, volume: true };
      const { docker, runner } = setup(state);
      docker.stopContainer = vi.fn(async () => {});
      expect(await runner.teardown('env-1')).toEqual({
        confirmed: false,
        detail: 'still present: container prenv-env-1, volume prenv-env-1-graph',
      });
      state.running = null;
      expect(await runner.teardown('env-1')).toMatchObject({ confirmed: false });
      state.volume = false;
      expect(await runner.teardown('env-1')).toEqual({ confirmed: true, detail: null });
      expect(await runner.teardown('env-1')).toEqual({ confirmed: true, detail: null });
    });

    it('does not confirm when docker cannot be asked', async () => {
      const { runner } = setup({ running: null, ready: false, inspectErrors: 1 });
      await expect(runner.teardown('env-1')).rejects.toThrow(/Docker daemon/);
    });

    it('empties a checkout holding root-owned files through a container', async () => {
      const { docker, runner, removeDir } = setup({ running: null, ready: false });
      removeDir.mockRejectedValueOnce(new Error('EACCES'));
      expect(await runner.teardown('env-1')).toMatchObject({ confirmed: true });
      expect(docker.emptyDirAsRoot).toHaveBeenCalledWith(
        '/ws/.pr-environments/env-1',
        'runner:img',
      );
    });
  });

  describe('a docker error is not a lost environment', () => {
    const reporter = () => ({
      building: vi.fn(),
      ready: vi.fn(),
      failed: vi.fn(),
      lost: vi.fn(),
      log: vi.fn(),
    });
    const runtimeFor = (runner: ReturnType<typeof base>) =>
      createRunnerPrEnvironmentRuntime({
        runner,
        readPreviewConfig: async () => null,
        resolveSecrets: () => ({}),
        orgId: () => 'o',
        startTimer: () => ({ stop: () => {} }),
        log: () => {},
      });
    const dto = { id: 'env-1', runnerRef: 'env-1-aaaa', status: 'ready' } as PrEnvironmentDto;

    it('keeps a ready environment through one failed inspection', async () => {
      const state = { running: null as boolean | null, ready: false, inspectErrors: 0 };
      const { docker } = fakeDocker(state);
      const runner = base(docker);
      const ref = await runner.start(request());
      await settle(async () => (await runner.status(ref)).state === 'ready');
      state.inspectErrors = 1;
      await expect(runner.status(ref)).rejects.toThrow(/Docker daemon/);
      expect(await runner.status(ref)).toMatchObject({ state: 'ready' });

      // Through the runtime: the failed poll is skipped, not reported.
      const rt = runtimeFor(runner);
      const r = reporter();
      expect(
        await rt.reattach!({ project: PROJECT, env: { ...dto, runnerRef: ref }, reporter: r }),
      ).toBe(true);
      state.inspectErrors = 1;
      await rt.tick();
      await rt.tick();
      expect(r.lost).not.toHaveBeenCalled();
      expect(rt.watched()).toEqual([ref]);
      expect(docker.stopContainer).not.toHaveBeenCalled();
    });

    it('adopts a healthy stack after a restart even when the first inspection fails', async () => {
      const state = { running: true as boolean | null, ready: true, inspectErrors: 1 };
      const { docker } = fakeDocker(state);
      const rt = runtimeFor(base(docker));
      const r = reporter();
      expect(await rt.reattach!({ project: PROJECT, env: dto, reporter: r })).toBe(true);
      expect(r.lost).not.toHaveBeenCalled();
      await rt.tick();
      expect(r.ready).toHaveBeenCalledWith('http://127.0.0.1:40001');
      expect(r.lost).not.toHaveBeenCalled();
      expect(docker.stopContainer).not.toHaveBeenCalled();
    });

    it('a confirmed missing container is still lost', async () => {
      expect(isNoSuchContainerError({ stderr: 'Error: No such object: prenv-x' })).toBe(true);
      expect(isNoSuchContainerError({ stderr: 'Cannot connect to the Docker daemon' })).toBe(false);
      const { docker } = fakeDocker({ running: null, ready: false });
      expect(await base(docker).status('env-1-aaaa')).toMatchObject({ state: 'lost' });
    });
  });
});
