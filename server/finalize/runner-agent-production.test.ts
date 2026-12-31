/** The executor of a production host, with Docker as a fake that records every call. */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planProductionApp, type ProductionAppPlan } from '../preview/production-app-plan.js';
import { FakeProductionDocker, flagValues } from '../test/fake-production-docker.js';
import type { ProductionStartSpec } from './production-job-wire.js';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  AppStartError,
  MIGRATION_SERVICE,
  HEALTH_GRACE_MS,
  RESTART_DELAYS_MS,
  askAs,
  STABLE_AFTER_MS,
  createProductionHost,
  reportProductionHost,
  runProductionHostJob,
  type ProductionHost,
  type ProductionHostTransport,
} from './runner-agent-production.js';
import type { RunnerJobWireSpec } from './runner-backend-remote.js';

const ID = '0f0e0d0c-0000-4000-8000-000000000001';
const URL = 'https://bucket.example/archive';
const never = new AbortController().signal;

let clock: number;
let docker: FakeProductionDocker;
let host: ProductionHost;
let answers: boolean;
let probed: string[];
let dir: string;

const tag = (n: number) => `agent-hub-app/${ID}:${n}`;

function plan(): ProductionAppPlan {
  const built = (n: number, volumes: string[] = []) => ({
    image: tag(n),
    volumes,
    hasHealthcheck: false,
  });
  return planProductionApp(
    {
      services: {
        web: {
          environment: { SECRET: 'hunter2hunter2', PEM: 'line1\nline2' },
          depends_on: { migrate: { condition: 'service_completed_successfully' } },
        },
        migrate: { depends_on: { db: { condition: 'service_healthy' } } },
        db: { healthcheck: { test: ['CMD', 'pg_isready'] } },
      },
    },
    { size: 'small', service: 'web', port: 3000, health: '/healthz', healthTimeoutMs: 60_000 },
    { web: built(0), migrate: built(1), db: built(2, ['/var/lib/data']) },
  );
}

const spec = (): ProductionStartSpec => ({ instanceId: ID, plan: plan(), archiveUrl: URL });
const start = (s = spec()) => host.start(s, never, () => {});
const app = async () => (await host.check()).apps[0]!;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'prod-host-'));
  clock = 1_000_000;
  answers = true;
  probed = [];
  docker = new FakeProductionDocker(() => clock);
  docker.archives.set(URL, [tag(0), tag(1), tag(2)]);
  docker.finishes.set('migrate', 0);
  makeHost();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeHost() {
  host = createProductionHost({
    docker,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    probe: async (url) => (probed.push(url), answers),
    tmpDir: dir,
  });
}

describe("the address of the environment's health block", () => {
  it('is asked of the app directly, also by an agent that was restarted', async () => {
    const asked: unknown[] = [];
    const ask = async (url: string, address: unknown) => {
      asked.push([url, address]);
      return { status: 503, error: null };
    };
    const make = () =>
      (host = createProductionHost({
        ...{ docker, ask, now: () => clock, sleep: async (ms) => void (clock += ms) },
        ...{ probe: async () => answers, tmpDir: dir },
      }));
    make();
    await start({ ...spec(), checkUrl: 'https://shop.example.com/ready' });
    // It says what the app answered, and leaves the verdict to the Hub.
    expect(await app()).toMatchObject({ status: 'running', check: { status: 503, error: null } });
    make();
    const report = await app();
    expect(report.check?.status).toBe(503);
    expect(asked).toEqual(Array(2).fill(['https://shop.example.com/ready', report.address]));
  });

  it('is asked as the edge would pass it on, and a redirect is an answer', async () => {
    let seen: http.IncomingMessage | null = null;
    const server = http.createServer((req, res) => {
      seen = req;
      res.writeHead(302, { Location: '/elsewhere' }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as AddressInfo;
    const address = { host: '127.0.0.1', port };
    expect(await askAs('https://shop.example.com/ready?a=1', address)).toEqual({
      status: 302,
      error: null,
    });
    expect(seen!.url).toBe('/ready?a=1');
    expect(seen!.headers).toMatchObject({
      ...{ host: 'shop.example.com', 'x-forwarded-proto': 'https' },
    });
    await new Promise((r) => server.close(r));
    expect((await askAs('https://shop.example.com/', address)).status).toBeNull();
  });

  it('is told apart from a health path that misses an answer, which the host still allows', async () => {
    await start();
    expect(await app()).not.toHaveProperty('silent');
    answers = false;
    expect(await app()).toMatchObject({ status: 'running', silent: true });
    answers = true;
    expect(await app()).not.toHaveProperty('silent');
  });

  it('is not asked when there is none', async () => {
    await start();
    expect(await app()).not.toHaveProperty('check');
  });
});

describe('starting an app', () => {
  it('runs every container inside its limits, with no way to the host', async () => {
    await start();
    expect(docker.containers.map((c) => c.labels['agent-hub.app.service'])).toEqual([
      'db',
      'migrate',
      'web',
    ]);
    let memory = 0;
    let cpus = 0;
    let disk = 0;
    for (const { argv } of docker.containers) {
      memory += Number(flagValues(argv, '--memory')[0]);
      cpus += Number(flagValues(argv, '--cpus')[0]);
      disk += parseInt(flagValues(argv, '--storage-opt')[0]!.slice('size='.length), 10);
      expect(flagValues(argv, '--memory-swap')).toEqual(flagValues(argv, '--memory'));
      expect(flagValues(argv, '--pids-limit')).toEqual(['512']);
      expect(flagValues(argv, '--cap-drop')).toEqual(['ALL']);
      expect(flagValues(argv, '--security-opt')).toEqual(['no-new-privileges']);
      expect(flagValues(argv, '--network')).toEqual([`app-${ID}`]);
    }
    // The three together get what one small app has reserved.
    expect(memory).toBeLessThanOrEqual(1024 * 1024 * 1024);
    expect(cpus).toBeLessThanOrEqual(0.5);
    expect(disk).toBeLessThanOrEqual(10);
    expect(docker.networks.map((n) => n.argv.slice(0, 7))).toEqual([
      [
        'docker',
        'network',
        'create',
        '--driver',
        'bridge',
        '--opt',
        'com.docker.network.bridge.enable_icc=true',
      ],
    ]);
    // In no call at all.
    const forbidden = /^(--privileged|-v|--volume|--mount|--device|--publish|-p|-P|--pid|--ipc)$/;
    const removing = (c: string[]) => c[1] === 'rm';
    for (const call of docker.calls.filter((c) => !removing(c))) {
      expect(call.filter((a) => forbidden.test(a))).toEqual([]);
      expect(call.join(' ')).not.toContain('docker.sock');
    }
  });

  it('gives variables through a private file that is gone afterwards', async () => {
    let seen = '';
    docker.onRun = (argv) => {
      const file = flagValues(argv, '--env-file')[0]!;
      if (!readFileSync(file, 'utf8').includes('SECRET')) return;
      seen = readFileSync(file, 'utf8');
      expect(statSync(file).mode & 0o777).toBe(0o600);
    };
    await start();
    expect(seen).toBe('SECRET=hunter2hunter2\n');
    expect(readdirSync(dir)).toEqual([]);
    const web = docker.service('web').argv;
    expect(flagValues(web, '--env')).toEqual(['PEM']);
    expect(docker.envs[docker.calls.indexOf(web)]).toEqual({ PEM: 'line1\nline2' });
    expect(docker.calls.flat().join(' ')).not.toMatch(/hunter2|line1/);
  });

  it('downloads the images once', async () => {
    await start();
    await start();
    expect(docker.loaded).toEqual([URL]);
    expect(docker.containers).toHaveLength(3);
    expect(docker.networks).toHaveLength(1);
  });

  it('refuses an image or an archive that is not this app', async () => {
    const s = spec();
    s.plan.services[0]!.image = 'agent-hub:latest';
    await expect(start(s)).rejects.toThrow(/not an image the Hub built/);
    docker.archives.set(URL, [tag(0), tag(1), tag(2), 'agent-hub:latest']);
    await expect(start()).rejects.toThrow(/not this app's: agent-hub:latest/);
    expect(docker.images.has('agent-hub:latest')).toBe(false);
    expect(docker.containers).toEqual([]);
  });

  it('leaves nothing behind when a service another one waits for fails', async () => {
    docker.finishes.set('migrate', 3);
    const lines: string[] = [];
    const failed = host.start(spec(), never, (l) => lines.push(l));
    await expect(failed).rejects.toThrow(AppStartError);
    await expect(failed).rejects.toThrow('Service "migrate" ended with exit code 3.');
    expect(lines.join('\n')).toContain('==> migrate');
    expect(docker.containers).toEqual([]);
    expect(docker.networks).toEqual([]);
  });

  it('gives up on a dependency that never gets healthy', async () => {
    docker.onRun = () =>
      queueMicrotask(() => docker.containers.forEach((c) => (c.health = 'starting')));
    await expect(start()).rejects.toThrow(/"db" was not healthy after 5 minutes/);
  });
});

it('keeps no piece of a very long line in the logs of an app that failed', async () => {
  const at = (n: number) => `2026-12-30T00:00:00.${String(n).padStart(9, '0')}Z`;
  const piece = 'x'.repeat(16 * 1024 - 4);
  docker.logOutput = () => `${at(1)} ${piece}hunt${at(2)} er2hunter2\n${at(3)} the reason`;
  docker.crashing.add('web');
  await start();
  let logs: string | undefined;
  for (let i = 0; i <= RESTART_DELAYS_MS.length && !logs; i++) {
    logs = (await app()).logs;
    clock += 120_000;
  }
  expect(logs).toContain('the reason');
  expect(logs).toContain('(A line longer than 16 KB was left out.)');
  expect(logs).not.toMatch(/hunt|er2/);
});

describe('keeping an app running', () => {
  it('reports it running once its health path answers, with its address', async () => {
    answers = false;
    await start();
    expect(await app()).toMatchObject({ status: 'starting', detail: null });
    answers = true;
    expect(await app()).toEqual({
      instanceId: ID,
      status: 'running',
      detail: null,
      address: { host: docker.service('web').ip, port: 3000 },
      edge: null,
      restarts: 0,
      restarted: { since: expect.any(Number), total: 0 },
    });
    expect(probed.at(-1)).toBe(`http://${docker.service('web').ip}:3000/healthz`);
  });

  it('starts a killed container again', async () => {
    await start();
    await app();
    docker.end(docker.service('web'), 137);
    expect(await app()).toMatchObject({
      status: 'starting',
      detail: 'Service "web" ended with exit code 137. Restart 1 of 5.',
    });
    expect(docker.service('web').running).toBe(true);
    expect(await app()).toMatchObject({ status: 'running', restarts: 1 });
    // The one that had done its work is not started again.
    expect(docker.service('migrate').running).toBe(false);
  });

  it('waits longer before each restart, and gives up with the logs', async () => {
    await start();
    docker.crashing.add('web');
    docker.end(docker.service('web'));
    const began = clock;
    const startedAt: number[] = [];
    let report = await app();
    for (let i = 0; report.status !== 'crashed' && i < 200; i++) {
      const n = docker.calls.filter((c) => c[1] === 'start').length;
      if (n > startedAt.length) startedAt.push(clock - began);
      clock += 1000;
      report = await app();
    }
    const gaps = startedAt.map((t, i) => t - (startedAt[i - 1] ?? 0));
    expect(gaps).toEqual(RESTART_DELAYS_MS);
    expect(report).toMatchObject({
      status: 'crashed',
      detail: 'Service "web" ended with exit code 1 and kept ending after 5 restarts.',
    });
    expect(report.logs).toContain('==> web');
    clock += 10 * STABLE_AFTER_MS;
    await app();
    expect(docker.calls.filter((c) => c[1] === 'start')).toHaveLength(RESTART_DELAYS_MS.length);
  });

  it('says when a container used up its memory', async () => {
    await start();
    docker.end(docker.service('web'), 137, true);
    expect((await app()).detail).toMatch(/used more memory than it has/);
  });

  it('counts from the start again after a container ran for a while', async () => {
    await start();
    for (let i = 0; i < 8; i++) {
      docker.end(docker.service('web'));
      expect((await app()).status).toBe('starting');
      clock += STABLE_AFTER_MS + 1;
      expect((await app()).status).toBe('running');
    }
  });

  it('is unhealthy when it stops answering, not at the first miss, and recovers', async () => {
    await start();
    await app();
    answers = false;
    expect((await app()).status).toBe('running');
    clock += HEALTH_GRACE_MS;
    const report = await app();
    expect(report).toMatchObject({
      status: 'unhealthy',
      detail: 'web:3000/healthz does not answer.',
    });
    expect(report.logs).toBeDefined();
    host.delivered([report]);
    expect((await app()).logs).toBeUndefined();
    answers = true;
    expect((await app()).status).toBe('running');
  });

  it('finds its apps after the agent restarted, and starts them after a reboot', async () => {
    await start();
    makeHost();
    expect((await app()).status).toBe('running');
    for (const c of docker.containers) if (c.running) docker.end(c, 255);
    makeHost();
    await app();
    expect((await app()).status).toBe('running');
    expect(docker.loaded).toHaveLength(1);
  });

  it('does not call an app whose start was cut short complete', async () => {
    await start();
    docker.containers.pop();
    expect(await host.check()).toEqual({ apps: [], partial: [ID] });
  });
});

describe('a migration', () => {
  const single = (): ProductionStartSpec => {
    const web = { image: tag(0), volumes: [], hasHealthcheck: false };
    const target = { size: 'small', service: 'web', port: 3000, health: '/', healthTimeoutMs: 1 };
    const migrate = { service: 'web', command: 'migrate', timeoutMs: 60_000 };
    const plan = planProductionApp({ services: { web: {} } }, { ...target, migrate } as never, {
      web,
    });
    return { instanceId: ID, plan, archiveUrl: URL };
  };
  beforeEach(() => docker.archives.set(URL, [tag(0)]));

  it('is reported as unfinished from the moment the start is taken', async () => {
    const seen: string[][] = [];
    const load = docker.load.bind(docker);
    docker.load = async (url) => {
      // No container exists yet.
      seen.push((await host.check()).partial);
      return load(url);
    };
    docker.onRun = () => void host.check().then((r) => seen.push(r.partial));
    docker.finishes.set(MIGRATION_SERVICE, 0);
    await start(single());
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((p) => p.includes(ID))).toBe(true);
    expect(await host.check()).toMatchObject({ partial: [], apps: [{ instanceId: ID }] });
  });

  it('is not taken for the app of one service by an agent that was started again', async () => {
    const running = new Promise<void>((resolve) => (docker.onRun = () => resolve()));
    const stop = new AbortController();
    void host.start(single(), stop.signal, () => {}).catch(() => {});
    await running;
    await new Promise((r) => setImmediate(r));
    const left = [...docker.containers];
    makeHost();
    docker.containers = left;
    expect(await host.check()).toMatchObject({ partial: [ID], apps: [] });
    stop.abort();
  });

  it('is not started any more after the Hub gave the start up', async () => {
    const stop = new AbortController();
    const load = docker.load.bind(docker);
    docker.load = async (url) => (stop.abort(), load(url));
    await expect(host.start(single(), stop.signal, () => {})).rejects.toThrow(/stopped/);
    expect(docker.calls.filter((c) => c[1] === 'run')).toEqual([]);
  });

  it.each([
    ['ended well', 0, [expect.objectContaining({ migration: 'done' })]],
    ['failed', 1, [expect.objectContaining({ migration: 'failed' })]],
  ])('that %s is told to a Hub that gave the start up', async (_what, exitCode, expected) => {
    docker.finishes.set(MIGRATION_SERVICE, exitCode);
    const results: unknown[] = [];
    let gone = false;
    const run = docker.run.bind(docker);
    docker.run = async (argv, opts) => {
      // Given up once the migration is over, before anything else of the version runs.
      if (argv[1] === 'rm') {
        gone = true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return run(argv, opts);
    };
    await runProductionHostJob({
      jobId: 'j',
      spec: { kind: 'production_app', productionStart: single() } as RunnerJobWireSpec,
      host,
      heartbeatMs: 1,
      transport: {
        postLogs: async () => {},
        heartbeat: async () => ({ gone }),
        postProductionResult: async (_id: string, r: unknown) => void results.push(r),
      } as unknown as ProductionHostTransport,
    });
    expect(results).toEqual(expected);
  });

  it('that cannot be removed is not said to have ended', async () => {
    docker.finishes.set(MIGRATION_SERVICE, 1);
    const run = docker.run.bind(docker);
    docker.run = async (argv, opts) =>
      argv[1] === 'rm' ? { ok: false, stdout: '', stderr: 'docker hangs' } : run(argv, opts);
    const results: unknown[] = [];
    await runProductionHostJob({
      jobId: 'j',
      spec: { kind: 'production_app', productionStart: single() } as RunnerJobWireSpec,
      host,
      transport: {
        postLogs: async () => {},
        heartbeat: async () => {},
        postProductionResult: async (_id: string, r: unknown) => void results.push(r),
      } as unknown as ProductionHostTransport,
    });
    expect(results).toEqual([
      expect.objectContaining({ status: 'failed', migration: 'failed', uncleared: true }),
    ]);
  });
});

describe('images on the host', () => {
  const removals = () => docker.calls.filter((c) => c[1] === 'image' && c[2] === 'rm');

  it('do not stay after a start that failed, whether or not the app is deleted then', async () => {
    docker.finishes.set('migrate', 3);
    await expect(start()).rejects.toThrow(AppStartError);
    expect(docker.images.size).toBe(3);
    // Nothing of the app is left to name it to the Hub.
    expect(await host.check()).toEqual({ apps: [], partial: [] });
    expect([...docker.images]).toEqual([]);
    await host.remove(ID);
    await host.check();
    expect(removals()).toHaveLength(1);
  });

  it('stay while an app has them, and never touch any other image', async () => {
    docker.images.add('agent-hub:latest');
    await start();
    await app();
    expect(docker.images.size).toBe(4);
    await host.remove(ID);
    await host.check();
    expect([...docker.images]).toEqual(['agent-hub:latest']);
  });

  it('are left alone while an app is being started', async () => {
    let checked: Promise<unknown> | undefined;
    docker.onRun = () => (checked ??= host.check());
    await start();
    await checked;
    expect(removals()).toEqual([]);
    expect(docker.containers).toHaveLength(3);
  });
});

describe('the port for the edge', () => {
  const published = () =>
    docker.containers.map((c) => [
      c.labels['agent-hub.app.service'],
      flagValues(c.argv, '--publish'),
    ]);

  it('is on the private address, for the service that answers visitors only', async () => {
    host = createProductionHost({
      ...{ docker, probe: async () => answers, now: () => clock, tmpDir: dir },
      address: '10.0.153.7',
    });
    docker.finishes.set('migrate', 0);
    await start({ ...spec(), edgePort: 20001 });
    expect(Object.fromEntries(published())).toEqual({
      ...{ db: [], migrate: [] },
      web: ['10.0.153.7:20001:3000/tcp'],
    });
    const edge = { host: '10.0.153.7', port: 20001 };
    expect(await app()).toMatchObject({ status: 'running', edge });
    // Started again on the host, as also happens while the Hub is down.
    docker.end(docker.service('web'));
    expect(await app()).toMatchObject({ status: 'starting', edge });
    expect(await app()).toMatchObject({ status: 'running', edge });
  });

  it('is not there without an address or a port', async () => {
    docker.finishes.set('migrate', 0);
    await start({ ...spec(), edgePort: 20001 });
    expect(published().flatMap(([, ports]) => ports)).toEqual([]);
    expect(await app()).toMatchObject({ edge: null });
  });
});

it('removes what the Hub does not want on this host, with its images', async () => {
  await start();
  const postProductionReport = vi.fn().mockResolvedValue({ remove: [ID] });
  await reportProductionHost(host, { postProductionReport });
  expect(postProductionReport).toHaveBeenCalledWith({
    apps: [expect.objectContaining({ instanceId: ID, status: 'running' })],
    partial: [],
  });
  expect(docker.containers).toEqual([]);
  expect(docker.networks).toEqual([]);
  await host.check();
  expect([...docker.images]).toEqual([]);
});

describe('jobs on a production host', () => {
  const transport = () => ({
    postLogs: vi.fn().mockResolvedValue(undefined),
    heartbeat: vi.fn().mockResolvedValue({ gone: false }),
    postProductionResult: vi.fn().mockResolvedValue(undefined),
    postProductionReport: vi.fn(),
  });
  const run = (over: Partial<RunnerJobWireSpec>, t: ProductionHostTransport = transport()) =>
    runProductionHostJob({
      jobId: 'j',
      spec: { env: {}, steps: [], ...over } as unknown as RunnerJobWireSpec,
      host,
      transport: t,
    });

  it('refuses everything but an app', async () => {
    for (const kind of [undefined, 'environment', 'production_build'] as const) {
      await expect(run({ kind, productionStart: spec() })).rejects.toThrow(/starts no CI job/);
    }
    await expect(run({ kind: 'production_app' })).rejects.toThrow(/starts no CI job/);
    expect(docker.calls).toEqual([]);
  });

  it('reports a start, and whose fault it is when it did not work', async () => {
    const t = transport();
    await run({ kind: 'production_app', productionStart: spec() }, t);
    expect(t.postProductionResult).toHaveBeenLastCalledWith('j', { status: 'started' });
    docker.finishes.set('migrate', 1);
    await run({ kind: 'production_app', productionStart: spec() }, t);
    expect(t.postProductionResult).toHaveBeenLastCalledWith(
      'j',
      expect.objectContaining({ status: 'failed', appFault: true }),
    );
    docker.images.clear();
    docker.archives.clear();
    await run({ kind: 'production_app', productionStart: spec() }, t);
    expect(t.postProductionResult).toHaveBeenLastCalledWith(
      'j',
      expect.objectContaining({ status: 'failed', appFault: false }),
    );
    expect(existsSync(dir)).toBe(true);
  });
});
