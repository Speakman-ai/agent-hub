import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  SPOT_RECLAIMED_DURING_BRINGUP,
  createEnvironmentExec,
  resolveAdvertiseHost,
  runAgentEnvironment,
  type EnvironmentDocker,
  type EnvironmentReport,
  type EnvironmentTransport,
} from './runner-agent-environment.js';
import { ENVIRONMENT_GATEWAY_PORT } from './runner-environment.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';
import { RunnerBringupTimeoutError } from './runner-agent.js';

const SPEC: RunnerJobWireSpec = {
  orgId: 'o',
  projectId: 'p',
  runId: 'prenv-env1-abc',
  jobId: 'pr-7',
  matrixKey: 'environment',
  image: 'runner:img',
  composeProjectName: 'pr-7',
  env: { SECRET: 'v' },
  kind: 'environment',
  environment: {
    composeProject: 'pr-7',
    composeFile: 'compose.yml',
    service: 'web',
    port: 8000,
    health: '/',
    steps: [],
  },
};

const BOOT = { layerCache: 'off', phases: expect.any(Object) };

function harness(opts: { healthy?: boolean; onExec?: (run: string) => number | undefined } = {}) {
  const reports: EnvironmentReport[] = [];
  let stopRequested = false;
  let hubDown = false;
  let containerRunning: boolean | null = true;
  const heartbeats: string[] = [];
  const spotFlags: boolean[] = [];
  const transport: EnvironmentTransport = {
    postLogs: vi.fn(async () => {}),
    postFinish: vi.fn(async () => {}),
    async heartbeat(_jobId, spotInterruption) {
      spotFlags.push(spotInterruption === true);
      if (hubDown) {
        heartbeats.push('error');
        throw new Error('ECONNREFUSED');
      }
      heartbeats.push(stopRequested ? 'gone' : 'ok');
      return { gone: stopRequested };
    },
    async postEnvironment(_id, report) {
      if (hubDown) throw new Error('ECONNREFUSED');
      reports.push(report);
      return { gone: false };
    },
  };
  const execs: string[] = [];
  const docker: EnvironmentDocker = {
    startContainer: vi.fn(async () => {}),
    async execStep(_name, run, _env, onLog) {
      execs.push(run);
      const forced = opts.onExec?.(run);
      if (forced !== undefined) return forced;
      if (run.startsWith('curl')) onLog('stdout', opts.healthy === false ? '000' : '200');
      return 0;
    },
    hostPort: vi.fn(async () => 32801),
    isRunning: async () => containerRunning,
    stopContainer: vi.fn(async () => {}),
    volumeExists: vi.fn(async () => false),
  };
  return {
    transport,
    docker,
    reports,
    execs,
    heartbeats,
    spotFlags,
    stop: () => {
      stopRequested = true;
    },
    setHubDown: (v: boolean) => {
      hubDown = v;
    },
    setContainerRunning: (v: boolean | null) => {
      containerRunning = v;
    },
  };
}

const run = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) =>
  runAgentEnvironment({
    jobId: 'job-1',
    spec: SPEC,
    workspaceDir: '/ws',
    transport: h.transport,
    docker: h.docker,
    clearJobWorktreeDest: async () => {},
    resolveHost: async () => '10.0.3.4',
    heartbeatMs: 5,
    logFlushMs: 5,
    delivery: { attempts: 1, baseDelayMs: 0 },
    sleep: async () => {},
    livenessMs: 5,
    readyRetryMs: 5,
    containerCheckRetryMs: 1,
    checkSpot: async () => false,
    spotProbeMs: 5,
    ...extra,
  });

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

describe('runAgentEnvironment', () => {
  it('reports the reachable upstream and holds the stack through a Hub outage until stopped', async () => {
    const h = harness();
    const done = run(h);
    await waitFor(() => h.reports.length > 0);
    expect(h.reports[0]).toEqual({ status: 'ready', host: '10.0.3.4', port: 32801, boot: BOOT });
    expect(h.docker.hostPort).toHaveBeenCalledWith(
      'prenv-prenv-env1-abc',
      ENVIRONMENT_GATEWAY_PORT,
    );

    // Hub restarts: heartbeats fail, the environment stays up.
    h.setHubDown(true);
    await waitFor(() => h.heartbeats.filter((x) => x === 'error').length >= 3);
    expect(h.docker.stopContainer).not.toHaveBeenCalled();

    // Hub is back and stops it: teardown, container removed, finish posted.
    h.setHubDown(false);
    h.stop();
    await expect(done).resolves.toEqual({ ready: true, error: null });
    expect(h.execs.some((r) => r.startsWith('docker compose down -v'))).toBe(true);
    expect(h.docker.stopContainer).toHaveBeenCalledWith('prenv-prenv-env1-abc');
    expect(h.transport.postFinish).toHaveBeenCalledWith('job-1', 0, null);
  });

  it('sends container output before removing the stack, only when the spec asks for it', async () => {
    for (const captureContainerLogs of [undefined, true]) {
      const h = harness();
      const exec = h.docker.execStep;
      h.docker.execStep = async (name, cmd, env, onLog, signal) => {
        if (cmd.includes('docker compose logs')) onLog('stdout', 'web | GET / 200\n');
        return exec(name, cmd, env, onLog, signal);
      };
      const done = run(h, {
        spec: { ...SPEC, environment: { ...SPEC.environment!, captureContainerLogs } },
      });
      await waitFor(() => h.reports.length > 0);
      h.stop();
      await done;
      const logs = h.execs.findIndex((r) => r.includes('docker compose logs'));
      const down = h.execs.findIndex((r) => r.startsWith('docker compose down'));
      const sent = JSON.stringify(vi.mocked(h.transport.postLogs).mock.calls);
      expect(sent.includes('web | GET / 200')).toBe(captureContainerLogs === true);
      if (captureContainerLogs) expect(logs).toBeLessThan(down);
      else expect(logs).toBe(-1);
      expect(down).toBeGreaterThan(-1);
    }
  });

  describe('layer cache', () => {
    const CACHED = {
      ...SPEC,
      environment: { ...SPEC.environment!, layerCache: { restoreUrl: 'https://down' } },
    };
    /** Answers `ready` with an upload URL. */
    const withUpload = (h: ReturnType<typeof harness>) => {
      const post = h.transport.postEnvironment;
      h.transport.postEnvironment = async (id, report) => ({
        ...(await post(id, report)),
        layerCacheSaveUrl: 'https://up',
      });
    };

    it('reports the boot phases and saves the layers only once the stack is ready', async () => {
      const h = harness();
      withUpload(h);
      const env: Record<string, string>[] = [];
      let readyWhenSaved: boolean | null = null;
      const exec = h.docker.execStep;
      h.docker.execStep = async (name, cmd, stepEnv, onLog, signal) => {
        if (cmd.includes('restore') && cmd.includes('AH_LAYER_CACHE_URL')) {
          onLog('stdout', '[layer cache] restored 5 MiB in 1s\n');
        }
        if (cmd.includes('buildx bake')) {
          readyWhenSaved = h.reports.length === 1;
          env.push(stepEnv);
        }
        return exec(name, cmd, stepEnv, onLog, signal);
      };
      const done = run(h, { spec: CACHED });
      await waitFor(() => env.length > 0);
      h.stop();
      await done;
      expect(readyWhenSaved).toBe(true);
      expect(env[0]).toMatchObject({
        SECRET: 'v',
        AH_LAYER_CACHE_SECRETS: 'SECRET',
        AH_LAYER_CACHE_URL: 'https://up',
      });
      const ready = h.reports[0] as Extract<EnvironmentReport, { status: 'ready' }>;
      expect(ready.boot).toEqual({
        layerCache: 'hit',
        phases: {
          checkout: expect.any(Number),
          container: expect.any(Number),
          cache: expect.any(Number),
          build: expect.any(Number),
          start: expect.any(Number),
          health: expect.any(Number),
        },
      });
    });

    it('does not wait for a save when the stack has to go', async () => {
      const h = harness();
      withUpload(h);
      let aborted = false;
      const exec = h.docker.execStep;
      h.docker.execStep = (name, cmd, stepEnv, onLog, signal) =>
        cmd.includes('buildx bake')
          ? new Promise(() => signal?.addEventListener('abort', () => (aborted = true)))
          : exec(name, cmd, stepEnv, onLog, signal);
      const done = run(h, { spec: CACHED });
      await waitFor(() => h.reports.length > 0);
      h.stop();
      await expect(done).resolves.toEqual({ ready: true, error: null });
      expect(aborted).toBe(true);
      expect(h.docker.stopContainer).toHaveBeenCalled();
    });

    it('saves nothing when the Hub gives no upload URL', async () => {
      const h = harness();
      const done = run(h, { spec: CACHED });
      await waitFor(() => h.reports.length > 0);
      h.stop();
      await done;
      expect(h.execs.some((c) => c.includes('buildx bake'))).toBe(false);
    });
  });

  it('boots a dev-server spec, and tears it down with its stop command', async () => {
    const h = harness();
    const exec = h.docker.execStep;
    h.docker.execStep = async (name, cmd, env, onLog, signal) => {
      if (cmd.includes('%{http_code}')) onLog('stdout', '-\n200\n');
      return exec(name, cmd, env, onLog, signal);
    };
    const done = run(h, {
      spec: {
        ...SPEC,
        environment: {
          kind: 'dev_server',
          composeProject: 'qa-1',
          startCommand: 'npm run dev',
          stopCommand: 'make stop',
          ports: [{ port: 3000, label: 'web' }],
          health: '/',
          captureContainerLogs: true,
          verifyTeardown: true,
        },
      },
    });
    await waitFor(() => h.reports.length > 0);
    expect(h.reports[0]).toEqual({ status: 'ready', host: '10.0.3.4', port: 32801, boot: BOOT });
    h.setContainerRunning(null);
    h.stop();
    await done;
    expect(h.execs.at(-1)).toContain('make stop');
    expect(h.execs.at(-2)).toContain("echo '==> app output'");
    expect(h.execs.some((r) => r.includes('docker compose'))).toBe(false);
    expect(h.transport.postFinish).toHaveBeenCalledWith('job-1', expect.any(Number), null, {
      cleanupConfirmed: true,
    });
  });

  describe('verified teardown', () => {
    const VERIFIED = { ...SPEC, environment: { ...SPEC.environment!, verifyTeardown: true } };

    it('holds the job, retrying, until container, volume and checkout are gone', async () => {
      const h = harness();
      let checkoutStuck = true;
      let volume = true;
      h.docker.volumeExists = vi.fn(async () => volume);
      const clear = vi.fn(async () => {
        if (checkoutStuck) throw new Error('rm: cannot remove');
      });
      let first = true;
      const done = run(h, {
        spec: VERIFIED,
        cleanupRetryMs: 1,
        clearJobWorktreeDest: async () => {
          // The wipe before materialize works; only the teardown one is stuck.
          if (first) first = false;
          else await clear();
        },
      });
      await waitFor(() => h.reports.length > 0);
      h.stop();
      const stops = () => vi.mocked(h.docker.stopContainer).mock.calls.length;

      // Docker says it stopped, but the container is still there.
      await waitFor(() => stops() >= 4);
      expect(h.docker.volumeExists).not.toHaveBeenCalled();
      h.setContainerRunning(null);
      await waitFor(() => vi.mocked(h.docker.volumeExists).mock.calls.length >= 2);
      expect(clear).not.toHaveBeenCalled();
      volume = false;
      await waitFor(() => clear.mock.calls.length >= 1);
      expect(h.transport.postFinish).not.toHaveBeenCalled();
      // Still in touch with the Hub meanwhile.
      const beats = h.heartbeats.length;
      await waitFor(() => h.heartbeats.length > beats);

      checkoutStuck = false;
      await done;
      expect(h.transport.postFinish).toHaveBeenCalledTimes(1);
      expect(h.transport.postFinish).toHaveBeenCalledWith('job-1', 0, null, {
        cleanupConfirmed: true,
      });
      expect(JSON.stringify(vi.mocked(h.transport.postLogs).mock.calls)).toContain(
        'the container still exists',
      );
    });

    it('also removes what a failed start left, and resends an undelivered finish', async () => {
      const h = harness();
      h.docker.startContainer = vi.fn(async () => {
        throw new Error('inner dockerd not ready');
      });
      h.docker.stopContainer = vi.fn(async () => h.setContainerRunning(null));
      vi.mocked(h.transport.postFinish).mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(run(h, { spec: VERIFIED, cleanupRetryMs: 1 })).rejects.toThrow(/dockerd/);
      expect(h.docker.stopContainer).toHaveBeenCalled();
      expect(h.transport.postFinish).toHaveBeenCalledTimes(2);
      expect(h.reports[0]).toMatchObject({ status: 'lost' });
    });
  });

  it('keeps a real agent process alive and heartbeating after the ready report', async () => {
    // In-process tests can't see this: vitest keeps the event loop alive. The
    // fleet agent exited (code 0) right after reporting ready because nothing
    // ref'd was left, so its lease expired and the Hub rebuilt the stack.
    const fixture = fileURLToPath(
      new URL('./fixtures/environment-hold-process.ts', import.meta.url),
    );
    const child = spawn(process.execPath, ['--import', 'tsx', fixture], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let exited: number | null | undefined;
    child.on('exit', (code) => (exited = code));
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    try {
      await vi.waitFor(() => expect(out).toContain('ready'), { timeout: 15_000, interval: 20 });
      const before = out.split('\n').filter((l) => l === 'heartbeat').length;
      // Several heartbeat intervals (50ms in the fixture) past the ready report.
      await new Promise((r) => setTimeout(r, 600));
      const after = out.split('\n').filter((l) => l === 'heartbeat').length;
      expect(exited).toBeUndefined();
      expect(after).toBeGreaterThan(before + 3);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  it('keeps a healthy stack up while the Hub is down for the ready report, then reports it', async () => {
    const h = harness();
    h.setHubDown(true);
    const done = run(h);
    // Well past the bounded critical-delivery attempts (1 in this harness).
    await waitFor(() => h.heartbeats.filter((x) => x === 'error').length >= 5);
    expect(h.reports).toEqual([]);
    expect(h.docker.stopContainer).not.toHaveBeenCalled();
    h.setHubDown(false);
    await waitFor(() => h.reports.length > 0);
    expect(h.reports[0]).toEqual({ status: 'ready', host: '10.0.3.4', port: 32801, boot: BOOT });
    expect(h.docker.stopContainer).not.toHaveBeenCalled();
    h.stop();
    await expect(done).resolves.toEqual({ ready: true, error: null });
  });

  it('reports the environment lost when its container dies while heartbeats still succeed', async () => {
    const h = harness();
    const done = run(h);
    await waitFor(() => h.reports.length > 0);
    h.setContainerRunning(false);
    await expect(done).resolves.toEqual({
      ready: false,
      error: 'the environment container stopped',
    });
    expect(h.reports[1]).toEqual({ status: 'lost', detail: 'the environment container stopped' });
    expect(h.heartbeats.every((x) => x === 'ok')).toBe(true);
    expect(h.transport.postFinish).toHaveBeenCalledWith('job-1', 1, null);
  });

  it('one failed container check is not a loss', async () => {
    const h = harness();
    let calls = 0;
    h.docker.isRunning = async () => (++calls === 2 ? null : true);
    const done = run(h);
    await waitFor(() => calls >= 4);
    h.stop();
    await expect(done).resolves.toEqual({ ready: true, error: null });
    expect(h.reports.map((r) => r.status)).toEqual(['ready']);
  });

  it('reports a container that died during compose up as lost, not failed', async () => {
    let h!: ReturnType<typeof harness>;
    h = harness({
      onExec: (run) => {
        if (!run.startsWith('docker compose up')) return undefined;
        h.setContainerRunning(false); // DinD container killed mid-phase
        return 137;
      },
    });
    const res = await run(h);
    expect(res).toEqual({
      ready: false,
      error: 'the environment container stopped during bring-up',
    });
    expect(h.reports).toEqual([
      { boot: BOOT, status: 'lost', detail: 'the environment container stopped during bring-up' },
    ]);
  });

  it('reports compose canceled by a Spot reclaim as lost while the container still reads running', async () => {
    // The reclaim SIGTERMs the DinD container; compose prints "context canceled"
    // and exits 1 before docker shows the container as stopped.
    const h = harness({ onExec: (run) => (run.startsWith('docker compose up') ? 1 : undefined) });
    const res = await run(h, { checkSpot: async () => true, spotProbeMs: 60_000 });
    expect(res).toEqual({ ready: false, error: SPOT_RECLAIMED_DURING_BRINGUP });
    expect(h.reports).toEqual([
      { boot: BOOT, status: 'lost', detail: SPOT_RECLAIMED_DURING_BRINGUP },
    ]);
    expect(SPOT_RECLAIMED_DURING_BRINGUP).toContain('[spot_reclaimed]');
    expect(h.spotFlags).toContain(true);
  });

  it('flags a Spot notice on heartbeats during bring-up and stops when the Hub requeues', async () => {
    let spot = false;
    let h!: ReturnType<typeof harness>;
    h = harness({
      onExec: (run) => {
        if (run.startsWith('curl')) {
          spot = true;
          if (h.spotFlags.includes(true)) h.stop(); // Hub requeued on the first flagged beat
          return 0; // no 2xx yet: keeps polling health
        }
        return undefined;
      },
    });
    const res = await run(h, {
      checkSpot: async () => spot,
      sleep: () => new Promise((r) => setTimeout(r, 2)),
    });
    expect(res).toEqual({ ready: false, error: 'stopped' });
    expect(h.spotFlags).toContain(true);
    expect(h.reports).toEqual([]);
    expect(h.docker.stopContainer).toHaveBeenCalled();
  });

  it('keeps a bring-up failure as failed when docker cannot say whether the container is up', async () => {
    const h = harness({ onExec: (run) => (run.startsWith('docker compose up') ? 1 : undefined) });
    h.docker.isRunning = async () => {
      throw new Error('Cannot connect to the Docker daemon');
    };
    await run(h);
    expect(h.reports).toEqual([
      { status: 'failed', detail: '"compose up" failed (exit 1).', boot: BOOT },
    ]);
  });

  it('reports a failed bring-up and tears down', async () => {
    const h = harness({ healthy: false });
    const res = await run(h, {
      spec: { ...SPEC, environment: { ...SPEC.environment!, healthTimeoutMs: 0 } },
    });
    expect(res.ready).toBe(false);
    expect(h.reports[0]).toMatchObject({ status: 'failed' });
    expect(h.docker.stopContainer).toHaveBeenCalled();
    expect(h.transport.postFinish).toHaveBeenCalledWith('job-1', 1, null);
  });

  it('reports a thrown setup error as lost before finishing, then rethrows', async () => {
    const h = harness();
    const order: string[] = [];
    const post = h.transport.postEnvironment;
    h.transport.postEnvironment = async (id, report) => {
      order.push(`environment:${report.status}`);
      return post(id, report);
    };
    h.transport.postFinish = vi.fn(async () => {
      order.push('finish');
    });
    await expect(
      run(h, {
        materialize: async () => {
          throw new Error('bundle fetch failed: 403');
        },
        spec: { ...SPEC, worktreeRef: { key: 'k' } as RunnerJobWireSpec['worktreeRef'] },
        ensureJobWorktreeOwnership: async () => {},
      }),
    ).rejects.toThrow('bundle fetch failed: 403');
    expect(h.reports).toEqual([{ boot: BOOT, status: 'lost', detail: 'bundle fetch failed: 403' }]);
    expect(order).toEqual(['environment:lost', 'finish']);
    const logged = (h.transport.postLogs as ReturnType<typeof vi.fn>).mock.calls
      .flatMap((c) => c[1] as Array<{ data: string }>)
      .map((f) => f.data)
      .join('');
    expect(logged).toContain('!! bundle fetch failed: 403');
  });

  it('tears down when the Hub already stopped it before the ready report', async () => {
    const h = harness();
    h.transport.postEnvironment = async () => ({ gone: true });
    const res = await run(h);
    expect(res).toEqual({ ready: false, error: 'stopped' });
    expect(h.docker.stopContainer).toHaveBeenCalled();
  });
});

describe('limits enforced without the Hub', () => {
  const MIN = 60_000;
  const limited = (limits: object, verify = true): RunnerJobWireSpec => ({
    ...SPEC,
    environment: { ...SPEC.environment!, ...limits, ...(verify ? { verifyTeardown: true } : {}) },
  });
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});
  /** A real container set, so "gone" means removed and not merely asked for. */
  function hostOf(h: ReturnType<typeof harness>) {
    const left = { container: false, checkout: false };
    h.docker.startContainer = vi.fn(async () => {
      left.container = left.checkout = true;
    });
    h.docker.stopContainer = vi.fn(async () => {
      left.container = false;
    });
    h.docker.isRunning = async () => (left.container ? true : null);
    h.docker.volumeExists = async () => left.container;
    const clearJobWorktreeDest = async () => {
      left.checkout = false;
    };
    return { left, clearJobWorktreeDest };
  }

  it('a Hub that never comes back: the stack goes after the contact limit', async () => {
    quiet();
    const h = harness();
    const { left, clearJobWorktreeDest } = hostOf(h);
    let clock = 0;
    const protection = { set: vi.fn(async () => {}) };
    h.transport.postFinish = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    void run(h, {
      spec: limited({ hubContactTimeoutMs: 10 * MIN }),
      monotonicNow: () => clock,
      clearJobWorktreeDest,
      cleanupRetryMs: 5,
      protection,
    });
    await waitFor(() => h.reports.length > 0);
    h.setHubDown(true);
    const failed = h.heartbeats.length;
    clock = 9 * MIN;
    await waitFor(() => h.heartbeats.length > failed + 3);
    expect(left.container).toBe(true);
    clock = 20 * MIN;
    await waitFor(() => !left.container && !left.checkout);
    // The task may be scaled in although the Hub was never told.
    await waitFor(() => protection.set.mock.lastCall?.[0 as never] === (false as never));
    const calls = protection.set.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(protection.set.mock.calls.length).toBe(calls);
  });

  it('settles the job once the Hub is back, and is then free for other work', async () => {
    quiet();
    const h = harness();
    let clock = 0;
    let hubBack = false;
    h.docker.isRunning = async () =>
      (h.docker.stopContainer as ReturnType<typeof vi.fn>).mock.calls.length ? null : true;
    h.transport.postFinish = vi.fn(async () => {
      if (!hubBack) throw new Error('finish post failed: 503');
    });
    const done = run(h, {
      spec: limited({ hubContactTimeoutMs: MIN }),
      monotonicNow: () => clock,
      cleanupRetryMs: 5,
    });
    await waitFor(() => h.reports.length > 0);
    h.setHubDown(true);
    // The heartbeat in flight may still count as contact.
    await waitFor(() => h.heartbeats.at(-1) === 'error');
    clock = 2 * MIN;
    await waitFor(() => (h.transport.postFinish as ReturnType<typeof vi.fn>).mock.calls.length > 2);
    hubBack = true;
    h.setHubDown(false);
    await expect(done).resolves.toMatchObject({
      error: 'the runner had no answer from the Hub for 1 minutes',
    });
    expect(h.transport.postFinish).toHaveBeenLastCalledWith('job-1', expect.any(Number), null, {
      cleanupConfirmed: true,
    });
  });

  it('an error answer is not contact', async () => {
    quiet();
    const h = harness();
    let clock = 0;
    h.transport.heartbeat = async () => ({ gone: false, refused: true });
    const done = run(h, {
      spec: limited({ hubContactTimeoutMs: MIN }, false),
      monotonicNow: () => clock,
    });
    await waitFor(() => h.reports.length > 0);
    clock = MIN;
    await expect(done).resolves.toMatchObject({ error: expect.stringContaining('no answer') });
    expect(h.docker.stopContainer).toHaveBeenCalled();
  });

  it('ends a stack at its time limit although the Hub answers, and reports the loss', async () => {
    quiet();
    const h = harness();
    const { left, clearJobWorktreeDest } = hostOf(h);
    let clock = 0;
    const done = run(h, {
      spec: limited({ maxLifetimeMs: 120 * MIN }),
      monotonicNow: () => clock,
      clearJobWorktreeDest,
    });
    await waitFor(() => h.reports.length > 0);
    clock = 120 * MIN;
    await done;
    expect(left).toEqual({ container: false, checkout: false });
    const detail = 'the environment reached its time limit of 120 minutes';
    expect(h.reports.at(-1)).toEqual({ status: 'lost', detail });
    // The container's own limit comes ten minutes later.
    expect(h.docker.startContainer).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { labels: {}, maxLifetimeSeconds: 130 * 60 },
    );
  });

  it('also during bring-up', async () => {
    quiet();
    let clock = 0;
    const h = harness({
      onExec: (cmd) => {
        if (cmd.startsWith('curl')) {
          clock = 5 * MIN;
          return 0;
        }
        return undefined;
      },
    });
    const res = await run(h, {
      spec: limited({ maxLifetimeMs: 5 * MIN }, false),
      monotonicNow: () => clock,
      sleep: () => new Promise((r) => setTimeout(r, 2)),
    });
    expect(res).toMatchObject({ ready: false, error: expect.stringContaining('time limit') });
    expect(h.docker.stopContainer).toHaveBeenCalled();
  });

  it('gives up on a step it cannot interrupt, cleans up, and recycles the agent', async () => {
    quiet();
    const h = harness();
    h.docker.startContainer = () => new Promise(() => {});
    let clock = 0;
    const done = run(h, {
      spec: limited({ maxLifetimeMs: MIN }, false),
      monotonicNow: () => clock,
      stuckStepGraceMs: 5,
    });
    done.catch(() => {});
    await waitFor(() => h.heartbeats.length > 0);
    clock = MIN;
    await expect(done).rejects.toBeInstanceOf(RunnerBringupTimeoutError);
    expect(h.docker.stopContainer).toHaveBeenCalled();
  });

  it('removes the container of a start that failed', async () => {
    const h = harness();
    h.docker.startContainer = async () => {
      throw new Error('inner dockerd not ready');
    };
    await expect(run(h)).rejects.toThrow('inner dockerd');
    expect(h.docker.stopContainer).toHaveBeenCalledWith('prenv-prenv-env1-abc');
  });

  it('hands the confirmation on when its token has expired', async () => {
    const h = harness();
    h.docker.isRunning = async () =>
      (h.docker.stopContainer as ReturnType<typeof vi.fn>).mock.calls.length ? null : true;
    h.transport.postFinish = vi.fn(async () => {
      throw new Error('finish post failed: 401');
    });
    const leftovers = {
      labels: () => ({ a: 'b' }),
      claimCheckout: vi.fn(async () => {}),
      releaseCheckout: vi.fn(async () => {}),
      owesReport: vi.fn(),
    };
    const done = run(h, { spec: limited({}), leftovers });
    await waitFor(() => h.reports.length > 0);
    h.stop();
    await done;
    expect(leftovers.claimCheckout).toHaveBeenCalledWith('job-1');
    expect(leftovers.releaseCheckout).toHaveBeenCalled();
    expect(leftovers.owesReport).toHaveBeenCalledWith('job-1');
  });
});

describe('resolveAdvertiseHost', () => {
  it('prefers the explicit override, then the EC2 private IP, then an interface', async () => {
    const none = async () => null;
    const ifaces = () => ({
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [{ address: '172.17.0.9', family: 'IPv4', internal: false }],
    });
    expect(
      await resolveAdvertiseHost({ FINALIZE_RUNNER_ADVERTISE_HOST: 'runner.internal' }, none),
    ).toBe('runner.internal');
    expect(await resolveAdvertiseHost({}, async () => '10.2.3.4', ifaces as never)).toBe(
      '10.2.3.4',
    );
    expect(await resolveAdvertiseHost({}, none, ifaces as never)).toBe('172.17.0.9');
  });
});

describe('createEnvironmentExec deadline', () => {
  const opts = { env: {}, phase: 0, quiet: true };
  const killable: Pick<EnvironmentDocker, 'execStep'> = {
    execStep: (_n, _r, _e, _l, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(1);
        signal?.addEventListener('abort', () => resolve(1), { once: true });
      }),
  };

  it('flags a command killed by its own deadline as timed out', async () => {
    const exec = createEnvironmentExec(killable, 'c', () => {});
    const res = await exec('docker compose up', { ...opts, deadlineMs: 5 });
    expect(res).toMatchObject({ exitCode: 1, timedOut: true });
  });

  it('does not flag a caller stop as a timeout', async () => {
    const exec = createEnvironmentExec(killable, 'c', () => {});
    const ac = new AbortController();
    const p = exec('docker compose up', { ...opts, deadlineMs: 60_000, signal: ac.signal });
    ac.abort();
    expect(await p).toMatchObject({ exitCode: 1, timedOut: false });
  });
});
