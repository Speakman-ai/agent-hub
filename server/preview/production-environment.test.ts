/**
 * The live app of a project, from the start a person asks for to the containers on
 * its host. The queue, the routes, the pool, the supervisor and the host's agent
 * are the real ones, over HTTP on this machine. AWS, Docker and the CI runner's
 * build are fakes.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { initDb } from '../db.js';
import {
  createProductionHost,
  reportProductionHost,
  runProductionHostJob,
  type ProductionHost,
} from '../finalize/runner-agent-production.js';
import { httpTransport, registerAgent, type HttpAgentTransport } from '../finalize/runner-agent.js';
import { enqueueRunnerJob } from '../finalize/runner-queue.js';
import createRunnerRoutes from '../finalize/runner-routes.js';
import { LocalDirBundleStore } from '../finalize/worktree-bundle.js';
import { openOrgDatabases } from '../org-databases.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { pausedAutonomy } from '../project-autonomy.js';
import { autonomy } from '../test/autonomy.js';
import { FakeProductionDocker, flagValues } from '../test/fake-production-docker.js';
import type { Project } from '../types.js';
import {
  getProductionEnvironment,
  listProductionInstances,
  makeProductionInstanceCurrent,
  onProductionEnvironmentChange,
  readProductionEnvironment,
  removeProductionEnvironment,
  startProductionInstance,
  stopProductionInstance,
} from './production-environment.js';
import { createEnvironmentReaper } from './environment-reaper.js';
import { getInstance } from './production-environment-store.js';
import {
  HOST_SILENCE_MS,
  createProductionSupervisor,
  type ProductionSupervisor,
  type ProductionSupervisorDeps,
} from './production-environment-supervisor.js';
import {
  getProductionSlot,
  listProductionHosts,
  onProductionPoolChange,
} from './production-host-pool.js';
import { createProductionHostScaler, type ProductionPoolCloud } from './production-host-scaler.js';
import { planProductionApp } from './production-app-plan.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SHA = 'c'.repeat(40);
const SECRET = 'correct-horse-battery';

let dir: string;
let clock: number;
let server: Server;
let hubUrl: string;
let project: Project;
let supervisor: ProductionSupervisor;
let scaler: ReturnType<typeof createProductionHostScaler>;
let group: { desired: number; ids: string[]; next: number };
let machines: Map<
  string,
  { docker: FakeProductionDocker; host: ProductionHost; hub: HttpAgentTransport }
>;
let archives: Map<string, string[]>;
let answers: boolean;
let notices: Array<Record<string, unknown>>;
let builds: number;

const setConfig = (key: string, value: unknown) =>
  Object.defineProperty(config, key, { value, writable: true, configurable: true });
const advance = (ms: number) => vi.setSystemTime((clock += ms));

const cloud: ProductionPoolCloud = {
  describe: async () => ({ desired: group.desired, instanceIds: [...group.ids] }),
  setDesired: async (n) => void (group.desired = n),
  terminate: async (id) => {
    group.ids = group.ids.filter((i) => i !== id);
    group.desired--;
  },
};

function newHub(over: Partial<ProductionSupervisorDeps> = {}) {
  supervisor = createProductionSupervisor({
    findProject: (id) => (id === project.id ? project : null),
    notify: async (event) => {
      notices.push(event);
      return { settled: event.notifyUserIds as string[] };
    },
    projectViewers: () => ['viewer'],
    images: () => ({
      uploadUrl: async (key) => `up:${key}`,
      downloadUrl: async (key) => `get:${key}`,
      remove: async (key) => void archives.delete(`get:${key}`),
    }),
    bundles: () => null,
    prepareBuild: async (_p, i) => ({
      sha: i.commitSha ?? SHA,
      composeFile: 'compose.yml',
      target: { size: i.size, service: 'web', port: 80, health: '/up', healthTimeoutMs: MINUTE },
      worktree: { key: 'w' } as never,
    }),
    secrets: () => ({ env: { TOKEN: SECRET }, redactValues: [SECRET] }),
    scale: () => {},
    log: () => {},
    ...over,
  });
  onProductionEnvironmentChange(() => {});
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'production-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime((clock = Date.UTC(2026, 11, 1)));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  for (const [name, value] of Object.entries({
    AGENT_HUB_PRODUCTION_POOL_ASG: 'pool',
    AGENT_HUB_PRODUCTION_POOL_REGION: 'us-east-2',
    AGENT_HUB_PRODUCTION_POOL_MAX_HOSTS: '2',
    AGENT_HUB_PRODUCTION_POOL_HOST_CPUS: '1',
    AGENT_HUB_PRODUCTION_POOL_HOST_MEMORY_MIB: '2048',
    AGENT_HUB_PRODUCTION_POOL_HOST_DISK_GIB: '20',
    AGENT_HUB_PRODUCTION_POOL_TOKEN: 'pool',
    FINALIZE_RUNNER_FLEET_TOKEN: 'fleet',
    FINALIZE_RUNNER_BACKEND: 'remote',
    FINALIZE_WORKTREE_BUCKET: '',
    FINALIZE_RUNNER_BUNDLE_DIR: dir,
  })) {
    vi.stubEnv(name, value);
  }
  setConfig('productionPoolEnabled', true);
  setConfig('productionPoolMaxHosts', null);
  setConfig('artifactsBucket', 'artifacts');
  project = { id: 'shop', name: 'Shop', autonomy: autonomy() } as Project;
  group = { desired: 0, ids: [], next: 1 };
  machines = new Map();
  archives = new Map();
  notices = [];
  answers = true;
  builds = 0;
  scaler = createProductionHostScaler({
    notify: async () => ({ settled: [] }),
    cloud: () => cloud,
    log: () => {},
  });
  newHub();
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  // Read through, so that a restarted Hub answers from then on.
  app.use(
    createRunnerRoutes({
      claimWaitMs: 0,
      production: {
        fillJob: (job) => supervisor.fillJob(job),
        recordResult: (id, result) => supervisor.recordResult(id, result),
        recordReport: (host, report) => supervisor.recordReport(host, report),
      },
    }),
  );
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
  });
  hubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  onProductionPoolChange(() => {});
  onProductionEnvironmentChange(() => {});
  setConfig('productionPoolEnabled', false);
  setConfig('artifactsBucket', null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

/** AWS starts what is owed, and the new machines' agents register. */
async function machinesCome() {
  await scaler.sync();
  while (group.ids.length < group.desired) {
    group.ids.push(`i-${String(group.next++).padStart(17, '0')}`);
  }
  for (const id of group.ids) if (!machines.has(id)) await boot(id);
  await scaler.sync();
}

async function boot(id: string) {
  const hostCapacity = { cpus: 1, memoryMib: 2048, diskGib: 20 };
  const { token } = await registerAgent(
    hubUrl,
    'pool',
    'shared',
    `production-${id}`,
    [],
    hostCapacity,
  );
  const docker = new FakeProductionDocker(() => clock);
  docker.archives = archives;
  const host = createProductionHost({ docker, probe: async () => answers, tmpDir: dir });
  machines.set(id, { docker, host, hub: httpTransport(hubUrl, token) });
}

/** The agents take what is queued for them and report. */
async function hostsWork() {
  await supervisor.tick();
  for (const id of group.ids) {
    const { host, hub } = machines.get(id)!;
    const job = await hub.claim();
    if (job) await runProductionHostJob({ ...job, host, transport: hub });
    await reportProductionHost(host, hub);
  }
  await supervisor.tick();
}

const app = {
  services: {
    web: { environment: { TOKEN: SECRET } },
    db: { volumes: [{ type: 'volume', source: 'data', target: '/data' }] },
  },
};

/** A CI runner takes the build and answers. */
async function runnerBuilds(
  result?: { status: 'failed'; detail: string; appFault: boolean },
  beforeAnswer: () => Promise<void> = async () => {},
) {
  await supervisor.tick();
  const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, ['production-build']);
  const hub = httpTransport(hubUrl, token);
  const job = await hub.claim();
  if (!job) throw new Error('no build is queued');
  builds++;
  const { productionBuild: build, env } = job.spec;
  if (result) return hub.postProductionResult(job.jobId, result);
  expect(env).toEqual({ TOKEN: SECRET });
  const tags = [0, 1].map((n) => `agent-hub-app/${build!.instanceId}:${n}`);
  archives.set(build!.uploadUrl.replace('up:', 'get:'), tags);
  const image = (n: number) => ({ image: tags[n]!, volumes: [], hasHealthcheck: false });
  const plan = planProductionApp(app, build!.target, { web: image(0), db: image(1) });
  await beforeAnswer();
  await hub.postProductionResult(job.jobId, { status: 'built', plan });
}

const start = (over: Partial<Parameters<typeof startProductionInstance>[0]> = {}) =>
  startProductionInstance({ project, by: { kind: 'person', userId: 'u' }, ...over });

function started(over: Parameters<typeof start>[0] = {}) {
  const result = start(over);
  if (!result.ok) throw new Error(result.message);
  return result.instance.id;
}

async function goLive(over: Parameters<typeof start>[0] = {}) {
  const id = started(over);
  await runnerBuilds();
  await machinesCome();
  await hostsWork();
  await hostsWork();
  expect(getInstance(id)).toMatchObject({ state: 'live' });
  return id;
}

const state = () => {
  const env = getProductionEnvironment(project.id)!;
  return { state: env.state, reason: env.reason };
};
const slot = (name = 'live') => getProductionSlot({ projectId: project.id, slot: name });
const onlyMachine = () => machines.get(group.ids[0]!)!;

describe('starting an app', () => {
  it('goes through the pool, the queue and the host to containers held to its size', async () => {
    const id = started();
    // The place is reserved before anything is built.
    expect(slot()!.reservation).toMatchObject({ size: 'small', releasedAt: null });
    expect(state()).toEqual({ state: 'building', reason: null });
    await runnerBuilds();
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({
      state: 'starting',
      detail: 'Waiting for a production host to start.',
    });
    await machinesCome();
    await hostsWork();
    expect(state()).toEqual({ state: 'live', reason: null });

    const { docker } = onlyMachine();
    const runs = docker.calls.filter((c) => c[1] === 'run');
    expect(runs).toHaveLength(2);
    for (const argv of runs) {
      expect(flagValues(argv, '--cpus')).toEqual(['0.25']);
      expect(flagValues(argv, '--memory')).toEqual([String(512 * 1024 * 1024)]);
      expect(flagValues(argv, '--memory-swap')).toEqual([String(512 * 1024 * 1024)]);
      expect(flagValues(argv, '--storage-opt')).toEqual(['size=5g']);
      expect(flagValues(argv, '--pids-limit')).toEqual(['512']);
      expect(flagValues(argv, '--cap-drop')).toEqual(['ALL']);
      expect(flagValues(argv, '--cap-add')).not.toContain('NET_RAW');
      expect(flagValues(argv, '--security-opt')).toEqual(['no-new-privileges']);
      expect(flagValues(argv, '--network')).toEqual([`app-${id}`]);
      for (const flag of ['--privileged', '-v', '--volume', '--mount', '--device', '-p']) {
        expect(argv).not.toContain(flag);
      }
      expect(argv.join(' ')).not.toContain('docker.sock');
    }
    expect(docker.networks.map((n) => n.argv.at(-1))).toEqual([`app-${id}`]);
    expect(listProductionInstances(project.id)).toEqual([
      {
        id,
        current: true,
        state: 'live',
        reason: null,
        commit: SHA,
        hostInstanceId: group.ids[0],
        address: { host: docker.service('web').ip, port: 80 },
      },
    ]);
    expect(readProductionEnvironment(project.id).environment!.ephemeralServices).toEqual(['db']);
  });

  it('stores no variable of the app readable, in the queue or beside it', async () => {
    await goLive();
    for (const table of ['runner_jobs', 'production_instances']) {
      const rows = JSON.stringify(getOrgsDb().prepare(`SELECT * FROM ${table}`).all());
      expect(rows, table).not.toContain(SECRET);
    }
  });

  it('is refused with the reason, and leaves nothing', async () => {
    const reasonOf = (over: Parameters<typeof start>[0] = {}) => {
      const r = start(over);
      return r.ok ? 'started' : r.reason;
    };
    expect(reasonOf({ project: { id: 'old', name: 'Old' } as Project })).toBe(
      'project_not_self_running',
    );
    setConfig('productionPoolEnabled', false);
    expect(reasonOf()).toBe('production_pool_off');
    setConfig('productionPoolEnabled', true);
    setConfig('artifactsBucket', null);
    expect(reasonOf()).toBe('production_builds_not_set_up');
    expect(reasonOf({ restart: {} })).toBe('production_nothing_to_restart');
    vi.stubEnv('AGENT_HUB_SECOND_HUB', '1');
    expect(reasonOf()).toBe('production_pool_not_on_this_hub');
    vi.stubEnv('AGENT_HUB_SECOND_HUB', '');
    expect(slot()).toBeNull();
    expect(readProductionEnvironment(project.id)).toEqual({ environment: null, canRestart: false });
    await supervisor.tick();
    expect(getOrgsDb().prepare('SELECT COUNT(*) AS n FROM runner_jobs').get()).toEqual({ n: 0 });
  });

  it('holds a start nobody asked for while the project is paused, not one of a person', () => {
    project.autonomy = pausedAutonomy(project.autonomy!, null);
    expect(start({ by: { kind: 'automatic' } })).toMatchObject({
      ok: false,
      reason: 'project_paused',
    });
    expect(start().ok).toBe(true);
  });

  it('ends unhealthy when the build fails, keeps its output and gives the place back', async () => {
    started();
    await runnerBuilds({ status: 'failed', detail: '"compose build" failed.', appFault: true });
    await supervisor.tick();
    expect(getProductionEnvironment(project.id)).toMatchObject({
      state: 'unhealthy',
      reason: 'build_failed',
      detail: '"compose build" failed.',
    });
    expect(slot()).toBeNull();
    expect(notices).toHaveLength(1);
  });

  it('builds again after a lost runner, a few times', async () => {
    started();
    const lost = { status: 'failed', detail: 'the runner went away', appFault: false } as const;
    await runnerBuilds(lost);
    await runnerBuilds(lost);
    expect(state().state).toBe('building');
    await runnerBuilds(lost);
    await supervisor.tick();
    expect(state()).toEqual({ state: 'unhealthy', reason: 'build_failed' });
    expect(builds).toBe(3);
  });

  it('ends unhealthy when the app does not come up on its host', async () => {
    started();
    await runnerBuilds();
    await machinesCome();
    archives.clear();
    for (let i = 0; i < 5; i++) {
      advance(MINUTE);
      await hostsWork();
      await scaler.sync();
    }
    expect(state()).toEqual({ state: 'unhealthy', reason: 'start_failed' });
    expect(onlyMachine().docker.loaded).toHaveLength(3);
  });
});

describe('staying up', () => {
  it('is still live after the expiry and the sweep that end pull request environments', async () => {
    const id = await goLive();
    const { docker, host } = onlyMachine();
    const runs = docker.calls.filter((c) => c[1] === 'run').length;
    const prJob = enqueueRunnerJob({
      orgId: getActiveOrgId(),
      projectId: project.id,
      runId: 'prenv-x',
      jobId: 'pr-1',
      matrixKey: '',
      image: '',
      kind: 'environment',
      specJson: JSON.stringify({ environment: { maxLifetimeMs: DAY } }),
      now: clock,
    });
    advance(60 * DAY);
    // Tokens last a day, so its agent has registered again meanwhile.
    await boot(group.ids[0]!);
    machines.set(group.ids[0]!, { ...onlyMachine(), docker, host });
    await hostsWork();
    const reaper = createEnvironmentReaper({
      hubId: () => 'hub',
      orgs: openOrgDatabases,
      run: null,
      teardown: async () => ({ confirmed: true, detail: null }),
      scale: () => {},
      log: () => {},
    });
    expect((await reaper.sweep()).jobs.removed).toEqual([prJob]);
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live', endedAt: null });
    expect(docker.calls.filter((c) => c[1] === 'run')).toHaveLength(runs);
  });

  it('goes on after a Hub restart without a build or a new container', async () => {
    const id = await goLive();
    const { docker } = onlyMachine();
    const runs = docker.calls.filter((c) => c[1] === 'run').length;
    newHub();
    advance(MINUTE);
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live' });
    expect(docker.calls.filter((c) => c[1] === 'run')).toHaveLength(runs);
    expect(builds).toBe(1);
  });

  it('finishes a build and a start that a Hub restart interrupted', async () => {
    started();
    await supervisor.tick();
    newHub();
    await runnerBuilds();
    newHub();
    await machinesCome();
    await supervisor.tick();
    newHub();
    await hostsWork();
    expect(state().state).toBe('live');
    expect(builds).toBe(1);
  });

  it('comes back when its container is killed', async () => {
    await goLive();
    const { docker } = onlyMachine();
    docker.end(docker.service('web'), 137);
    await hostsWork();
    expect(getProductionEnvironment(project.id)).toMatchObject({ state: 'starting', restarts: 1 });
    await hostsWork();
    expect(state().state).toBe('live');
    expect(notices).toEqual([]);
  });

  it('ends unhealthy when it keeps crashing: logs kept and masked, owner told once', async () => {
    await goLive();
    const { docker } = onlyMachine();
    const run = docker.run.bind(docker);
    docker.run = async (argv, opts) =>
      argv[1] === 'logs'
        ? { ok: true, stdout: `could not sign in with ${SECRET}\n`, stderr: '' }
        : run(argv, opts);
    docker.crashing.add('web');
    docker.end(docker.service('web'));
    for (let i = 0; i < 20; i++) {
      advance(MINUTE);
      await hostsWork();
    }
    const env = getProductionEnvironment(project.id)!;
    expect(env).toMatchObject({ state: 'unhealthy', reason: 'keeps_crashing', restarts: 5 });
    expect(env.logs).toContain('could not sign in with ***');
    expect(env.logs).not.toContain(SECRET);
    expect(notices).toEqual([
      expect.objectContaining({
        type: 'production_app_unhealthy',
        projectId: 'shop',
        notifyUserIds: ['owner-1'],
      }),
    ]);
    // Its place is kept: a person decides what happens next.
    expect(slot()!.reservation.releasedAt).toBeNull();
  });

  it('is news again only after it was well for a while', async () => {
    await goLive();
    const fail = async () => {
      answers = false;
      for (let i = 0; i < 3; i++) {
        advance(MINUTE);
        await hostsWork();
      }
      expect(state()).toEqual({ state: 'unhealthy', reason: 'not_answering' });
      answers = true;
      await hostsWork();
      expect(state().state).toBe('live');
    };
    await fail();
    await fail();
    expect(notices).toHaveLength(1);
    for (let i = 0; i < 11; i++) {
      advance(MINUTE);
      await hostsWork();
    }
    await fail();
    expect(notices).toHaveLength(2);
  });

  it('moves to another host when its own is gone, from the stored images', async () => {
    const id = await goLive();
    const first = group.ids[0]!;
    group.ids = [];
    machines.delete(first);
    await machinesCome();
    await supervisor.tick();
    expect(state().state).toBe('starting');
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live', hostInstanceId: group.ids[0] });
    expect(group.ids[0]).not.toBe(first);
    expect(onlyMachine().docker.loaded).toHaveLength(1);
    expect(builds).toBe(1);
  });

  it('is started again when it vanished from its host', async () => {
    await goLive();
    const { docker } = onlyMachine();
    docker.containers = [];
    advance(MINUTE);
    await hostsWork();
    expect(state().state).toBe('starting');
    await hostsWork();
    expect(state().state).toBe('live');
  });

  it('is started again when only one of its containers vanished', async () => {
    await goLive();
    const { docker } = onlyMachine();
    const web = docker.service('web').id;
    docker.containers = docker.containers.filter((c) => c !== docker.service('db'));
    advance(MINUTE);
    await hostsWork();
    expect(state().state).toBe('starting');
    // Not at the first report, which can be a moment between two states.
    expect(docker.service('web').id).toBe(web);
    for (let n = 0; n < 4; n++) {
      advance(MINUTE / 2);
      await hostsWork();
    }
    expect(state().state).toBe('live');
    expect(docker.containers).toHaveLength(2);
    expect(docker.service('web').id).not.toBe(web);
    expect(builds).toBe(1);
  });

  it('is unhealthy while its host is silent, and live once it is heard again', async () => {
    await goLive();
    advance(HOST_SILENCE_MS);
    await scaler.sync();
    await supervisor.tick();
    expect(state()).toEqual({ state: 'unhealthy', reason: 'production_host_unreachable' });
    await hostsWork();
    await scaler.sync();
    await hostsWork();
    expect(state().state).toBe('live');
  });

  it('is unhealthy when no host has room any more, and told once', async () => {
    const id = await goLive();
    // Its host came back too small, and the pool may not grow.
    setConfig('productionPoolMaxHosts', 1);
    getOrgsDb().prepare('UPDATE production_pool_reservations SET host_id = NULL').run();
    getOrgsDb().prepare('UPDATE production_pool_hosts SET cpus = 0.25').run();
    for (let i = 0; i < 3; i++) await supervisor.tick();
    expect(state()).toEqual({ state: 'unhealthy', reason: 'production_pool_full' });
    expect(notices).toHaveLength(1);
    getOrgsDb().prepare('UPDATE production_pool_hosts SET cpus = 1').run();
    await hostsWork();
    await hostsWork();
    expect(getInstance(id)!.state).toBe('live');
  });

  it('is kept up while the project is paused, or has the option turned off', async () => {
    await goLive();
    project.autonomy = { ...pausedAutonomy(project.autonomy!, 'spend cap'), enabled: false };
    const { docker } = onlyMachine();
    docker.end(docker.service('web'));
    await hostsWork();
    await hostsWork();
    expect(state().state).toBe('live');
  });
});

describe('stopping, starting again and removing', () => {
  it('gives the place back only when the host says that it is gone', async () => {
    const id = await goLive();
    const { docker } = onlyMachine();
    expect(stopProductionInstance(id)).toBe(true);
    expect(stopProductionInstance(id)).toBe(false);
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({ state: 'stopped', endedAt: null });
    expect(slot()).not.toBeNull();
    // Told to remove it, then reports without it.
    await hostsWork();
    expect(docker.containers).toEqual([]);
    await hostsWork();
    expect(getInstance(id)!.endedAt).not.toBeNull();
    expect(slot()).toBeNull();
  });

  it('starts the last version again without a build', async () => {
    const id = await goLive();
    stopProductionInstance(id);
    await hostsWork();
    await hostsWork();
    expect(readProductionEnvironment(project.id).canRestart).toBe(true);
    const again = started({ restart: {} });
    expect(getInstance(again)).toMatchObject({ state: 'starting', commitSha: SHA, imageId: id });
    for (let i = 0; i < 2; i++) await hostsWork();
    expect(state().state).toBe('live');
    expect(builds).toBe(1);
  });

  it('stops a build that is no longer wanted', async () => {
    const id = started();
    await supervisor.tick();
    stopProductionInstance(id);
    await supervisor.tick();
    expect(getInstance(id)!.endedAt).not.toBeNull();
    await expect(runnerBuilds()).rejects.toThrow('no build is queued');
    expect(slot()).toBeNull();
  });

  it('can have a second version beside the live one, and hand over to it', async () => {
    const first = await goLive();
    const second = started({ commit: 'd'.repeat(40) });
    expect(listProductionInstances(project.id).map((i) => [i.id, i.current])).toEqual([
      [first, true],
      [second, false],
    ]);
    expect(start()).toMatchObject({ ok: false, reason: 'production_has_two_instances' });
    expect(makeProductionInstanceCurrent(second)).toBe(false);
    await runnerBuilds();
    await machinesCome();
    await hostsWork();
    await hostsWork();
    expect(listProductionInstances(project.id).map((i) => i.state)).toEqual(['live', 'live']);
    expect(makeProductionInstanceCurrent(second)).toBe(true);
    stopProductionInstance(first);
    await hostsWork();
    await hostsWork();
    expect(listProductionInstances(project.id)).toEqual([
      expect.objectContaining({ id: second, current: true, state: 'live' }),
    ]);
    // The older version can still be gone back to.
    expect(start({ restart: { instanceId: first } }).ok).toBe(true);
  });

  it('removes everything of a deleted project', async () => {
    const id = await goLive();
    removeProductionEnvironment(project.id);
    project = { ...project, id: 'another' };
    expect(readProductionEnvironment('shop').environment).toBeNull();
    await hostsWork();
    await hostsWork();
    await supervisor.tick();
    expect(onlyMachine().docker.containers).toEqual([]);
    expect(getProductionSlot({ projectId: 'shop' })).toBeNull();
    expect(listProductionHosts()[0]!.used.cpus).toBe(0);
    expect(archives.size).toBe(0);
    expect(getInstance(id)).toMatchObject({ hasPlan: false, logs: null, archive: 'removed' });
  });

  it.each([
    ['its project was deleted', () => removeProductionEnvironment('shop')],
    ['the app was stopped', () => stopProductionInstance(getProductionEnvironment('shop')!.id)],
  ])('keeps nothing of a build that ends just after %s', async (_, end) => {
    const id = started();
    // The runner has taken the build, and has not heard yet that it is not wanted.
    await runnerBuilds(undefined, async () => {
      end();
      await supervisor.tick();
    });
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({ hasPlan: false, state: 'stopped', archive: 'removed' });
    expect(getInstance(id)!.endedAt).not.toBeNull();
    expect(archives.size).toBe(0);
    expect(JSON.stringify(getOrgsDb().prepare('SELECT * FROM runner_jobs').all())).not.toContain(
      SECRET,
    );
  });

  it('keeps the images of a few versions, and of what runs', async () => {
    const first = await goLive();
    for (let i = 0; i < 4; i++) {
      const next = started({ commit: String(i).repeat(40) });
      await runnerBuilds();
      stopProductionInstance(next);
      for (let n = 0; n < 2; n++) await hostsWork();
    }
    expect(getInstance(first)).toMatchObject({ state: 'live', archive: 'stored' });
    expect(archives.size).toBe(4);
  });

  it('takes an app that was moved off its old host when that one comes back', async () => {
    await goLive();
    const [old] = group.ids;
    const machine = machines.get(old!)!;
    group.ids = [];
    await machinesCome();
    await hostsWork();
    await hostsWork();
    expect(state().state).toBe('live');
    await reportProductionHost(machine.host, machine.hub);
    expect(machine.docker.containers).toEqual([]);
    expect(state().state).toBe('live');
  });
});

describe('what a build is made from', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd })
      .toString()
      .trim();

  function repo(deployYaml: string) {
    const cwd = path.join(dir, 'repo');
    mkdirSync(path.join(cwd, '.agent-hub'), { recursive: true });
    git(cwd, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(cwd, '.agent-hub/deploy.yaml'), deployYaml);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', 'one');
    project = { ...project, cwd };
    newHub({ prepareBuild: undefined, bundles: () => new LocalDirBundleStore(dir) });
    return cwd;
  }
  const PREVIEW =
    'version: 1\npreview:\n  compose: compose.yml\n  service: web\n  port: 80\n  health: /up\n';

  it('the head of the default branch, with the compose file of its preview block', async () => {
    const cwd = repo(PREVIEW);
    const id = started();
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({ commitSha: git(cwd, 'rev-parse', 'HEAD') });
    const row = getOrgsDb().prepare('SELECT kind, spec_json FROM runner_jobs').get() as {
      kind: string;
      spec_json: string;
    };
    expect(row.kind).toBe('production_build');
    expect(JSON.parse(row.spec_json)).toMatchObject({
      env: {},
      productionBuild: {
        composeFile: 'compose.yml',
        target: { size: 'small', service: 'web', port: 80, health: '/up' },
      },
    });
  });

  it('never a commit that is not on the default branch', async () => {
    const cwd = repo(PREVIEW);
    git(cwd, 'switch', '-q', '-c', 'feature');
    git(cwd, 'commit', '-q', '--allow-empty', '-m', 'two');
    const sha = git(cwd, 'rev-parse', 'HEAD');
    git(cwd, 'switch', '-q', 'main');
    started({ commit: sha });
    await supervisor.tick();
    expect(getProductionEnvironment(project.id)).toMatchObject({
      reason: 'build_failed',
      detail: expect.stringContaining('is not on the default branch'),
    });
  });

  it('nothing while a secret it names is not set for production', async () => {
    repo(`${PREVIEW}  secrets: [TOKEN, STRIPE_KEY]\n`);
    started();
    await supervisor.tick();
    expect(getProductionEnvironment(project.id)).toMatchObject({
      reason: 'build_failed',
      detail: 'The app needs STRIPE_KEY. Add it to the secrets of the "production" environment.',
    });
  });

  it('says which steps of the preview block it does not run', async () => {
    repo(`${PREVIEW}  steps:\n    - name: seed\n      run: ./seed.sh\n`);
    started();
    await supervisor.tick();
    expect(readProductionEnvironment(project.id).environment!.skippedSteps).toEqual(['seed']);
  });

  it('nothing without a preview block', async () => {
    repo('version: 1\nenvironments:\n  production:\n    steps:\n      - run: "true"\n');
    started();
    await supervisor.tick();
    expect(getProductionEnvironment(project.id)!.detail).toMatch(/no "preview" block/);
  });
});

it('answers only production hosts, and hands builds only to agents that can do them', async () => {
  started();
  await supervisor.tick();
  const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, ['environment']);
  const hub = httpTransport(hubUrl, token);
  expect(await hub.claim()).toBeNull();
  await expect(hub.postProductionReport({ apps: [], partial: [] })).rejects.toThrow('403');
});
