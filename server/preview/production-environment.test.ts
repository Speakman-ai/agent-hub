/**
 * The live app of a project, from the start a person asks for to the containers on
 * its host. The queue, the routes, the pool, the supervisor and the host's agent
 * are the real ones, over HTTP on this machine. AWS, Docker and the CI runner's
 * build are fakes.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { createLaunchRun, deleteLaunchRun } from '../launch-run-store.js';
import { getDb, initDb } from '../db.js';
import * as checkpoint from '../db-checkpoint.js';
import {
  MIGRATION_SERVICE,
  createProductionHost,
  reportProductionHost,
  runProductionHostJob,
  type ProductionHost,
} from '../finalize/runner-agent-production.js';
import { lastWholeLines } from '../finalize/production-job-wire.js';
import { createProductionObserver } from '../finalize/runner-agent-production-observe.js';
import { httpTransport, registerAgent, type HttpAgentTransport } from '../finalize/runner-agent.js';
import { enqueueRunnerJob, readRunnerJobLogs } from '../finalize/runner-queue.js';
import createRunnerRoutes from '../finalize/runner-routes.js';
import { LocalDirBundleStore } from '../finalize/worktree-bundle.js';
import { listLogSources } from '../logs/log-sources-store.js';
import {
  closeLogsDb,
  getLogsDb,
  initLogsDb,
  queryLogRecords,
  setLogsDbPathForTests,
} from '../logs/logs-db.js';
import { flushLogWriteQueue, resetLogWriteQueueForTests } from '../logs/log-write-queue.js';
import { openOrgDatabases } from '../org-databases.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { pausedAutonomy } from '../project-autonomy.js';
import '../project-total-spend-limit.js';
import { autonomy } from '../test/autonomy.js';
import { FakeProductionDocker, flagValues } from '../test/fake-production-docker.js';
import { FakeDatabaseService } from '../test/fake-database-service.js';
import type { Project } from '../types.js';
import {
  DATABASE_URL_PLACEHOLDER,
  connectionString,
  ensureProductionDatabase,
  productionMigrationOf,
  removeProductionDatabase,
  requestPasswordChange,
  startPlan,
  switchToDatabase,
} from './production-database.js';
import { databaseInUseAt, getProjectDatabase, insertCopy } from './production-database-store.js';
import { createProductionDatabaseSupervisor } from './production-database-supervisor.js';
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
import { APP_PORT_RANGE } from './production-app-ports.js';
import { getInstance, loadRedactionValues, patchInstance } from './production-environment-store.js';
import { PLANS_PLACEHOLDER } from '../billing/plan-catalog.js';
import { saveStripeConnection } from '../billing/stripe-connection-store.js';
import { purgeProjectMail, saveSender, senderToken } from './production-email-store.js';
import { redactProductionOutput } from './production-redaction.js';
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
import { lastFiguresAt, readProductionHealth } from './production-health-history.js';
import { productionLogSourceId } from './production-output.js';
import { createProductionHostScaler, type ProductionPoolCloud } from './production-host-scaler.js';
import { planProductionApp } from './production-app-plan.js';

// So that a test can say that the log store is behind.
vi.mock('../db-checkpoint.js', async (original) => ({ ...(await original<object>()) }));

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
        recordOutput: (id, frames) => supervisor.recordOutput(id, frames),
        recordReport: (host, report) => supervisor.recordReport(host, report),
        recordAppOutput: (host, batch) => supervisor.recordAppOutput(host, batch),
        recordUsage: (host, apps) => supervisor.recordUsage(host, apps),
      },
    }),
  );
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
    // Some tests keep this thread busy for longer than an idle connection is kept.
    server.keepAliveTimeout = 60_000;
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
  const host = createProductionHost({
    ...{ docker, probe: async () => answers, tmpDir: dir },
    ask: async () => ({ status: 503, error: null }),
    address: `10.0.153.${10 + Number(id.slice(2))}`,
  });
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
  /** Variables the Hub adds to the build, which the app passes on. */
  added: Record<string, string> = {},
) {
  await supervisor.tick();
  const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, ['production-build']);
  const hub = httpTransport(hubUrl, token);
  const job = await hub.claim();
  if (!job) throw new Error('no build is queued');
  builds++;
  const { productionBuild: build, env } = job.spec;
  if (result) return hub.postProductionResult(job.jobId, result);
  expect(env).toEqual({ TOKEN: SECRET, ...added });
  const tags = [0, 1].map((n) => `agent-hub-app/${build!.instanceId}:${n}`);
  archives.set(build!.uploadUrl.replace('up:', 'get:'), tags);
  const image = (n: number) => ({ image: tags[n]!, volumes: [], hasHealthcheck: false });
  const { web, db } = app.services;
  const services = { web: { environment: { ...web.environment, ...added } }, db };
  const plan = planProductionApp({ services }, build!.target, { web: image(0), db: image(1) });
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

it('asks a version for the address it was started with, and keeps the answer', async () => {
  const checkUrl = 'https://shop.example.com/ready';
  const id = await goLive({ checkUrl });
  expect(getInstance(id)).toMatchObject({ checkUrl, checkStatus: 503 });
});

it('stays live while its health path misses answers for a while, and says so', async () => {
  const id = await goLive();
  answers = false;
  await hostsWork();
  expect(getInstance(id)).toMatchObject({ state: 'live', silent: 1 });
  answers = true;
  await hostsWork();
  expect(getInstance(id)).toMatchObject({ state: 'live', silent: 0 });
});

describe('the address the edge gets', () => {
  const edgeOf = (id: string) => {
    const i = getInstance(id)!;
    return i.edgeHost && `${i.edgeHost}:${i.edgePort}`;
  };
  const published = (c: { argv: string[] }) => flagValues(c.argv, '--publish');

  it('is the port on the host, and another one after the app moved to a new machine', async () => {
    const id = await goLive();
    const first = edgeOf(id);
    expect(first).toBe('10.0.153.11:20000');
    expect(published(onlyMachine().docker.service('web'))).toEqual([`${first}:80/tcp`]);
    group.ids = [];
    await machinesCome();
    await supervisor.tick();
    // Nothing is behind the old one any more, so visitors get the status page.
    expect(edgeOf(id)).toBeNull();
    await hostsWork();
    await hostsWork();
    expect(edgeOf(id)).toBe('10.0.153.12:20001');
  });

  it('stays while the Hub does not hear from the host', async () => {
    const id = await goLive();
    const before = edgeOf(id);
    advance(HOST_SILENCE_MS + MINUTE);
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({ state: 'unhealthy' });
    expect(edgeOf(id)).toBe(before);
  });

  it('has to wait when every port is taken, and the app starts once one is free', async () => {
    const id = started();
    await runnerBuilds();
    await machinesCome();
    const db = getOrgsDb();
    db.prepare(
      `WITH RECURSIVE p(n) AS (SELECT ${APP_PORT_RANGE.from} UNION ALL SELECT n + 1 FROM p WHERE n < ${APP_PORT_RANGE.to})
       INSERT INTO production_instances
         (id, org_id, project_id, slot, size, image_id, state, edge_port, created_at, updated_at)
       SELECT 'other-' || n, 'gone', 'other-' || n, 'live', 'small', 'x', 'live', n, 1, 1 FROM p`,
    ).run();
    // Of an organization the supervisor cannot open, so it leaves them alone.
    const orgs = () => [...openOrgDatabases(), { orgId: 'gone', handle: null, error: 'closed' }];
    newHub({ orgs });
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({
      state: 'unhealthy',
      reason: 'production_ports_used_up',
      startJobId: null,
      startAttempts: 0,
    });
    db.prepare("DELETE FROM production_instances WHERE id = 'other-20500'").run();
    await hostsWork();
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live', edgePort: 20500 });
    // The supervisor goes through about twelve thousand rows several times.
  }, 60_000);

  it('is not taken from a report that names a port the app was not given', async () => {
    const id = await goLive();
    const report = (await onlyMachine().host.check()).apps[0]!;
    supervisor.recordReport(group.ids[0]!, {
      apps: [{ ...report, edge: { host: '10.0.153.99', port: 20555 } }],
      partial: [],
    });
    expect(edgeOf(id)).toBeNull();
  });
});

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

  it('is kept up at the monthly total cap, which refuses the next automatic deploy', async () => {
    const id = await goLive();
    project.autonomy!.totalSpend = { monthlyUsd: 1 };
    getDb()
      .prepare(
        `INSERT INTO model_spend_turns
           (turn_id, project_id, session_id, agent_id, engine, cost_usd, recorded_at)
         VALUES ('capped', 'shop', 's', 'dev', 'any', 1, '2026-12-01 00:00:00')`,
      )
      .run();
    expect(start({ by: { kind: 'automatic' } })).toMatchObject({
      ok: false,
      reason: 'total_spend_cap',
    });
    const { docker } = onlyMachine();
    docker.end(docker.service('web'));
    await hostsWork();
    await hostsWork();
    expect(state()).toEqual({ state: 'live', reason: null });
    expect(getInstance(id)!.stopRequestedAt).toBeNull();
    // A person's own deploy still goes.
    expect(start().ok).toBe(true);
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
  let remote: string;
  const { dataDir } = config;
  afterEach(() => setConfig('dataDir', dataDir));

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
    remote = path.join(dir, 'remote.git');
    git(dir, 'clone', '-q', '--bare', cwd, remote);
    git(cwd, 'remote', 'add', 'origin', remote);
    setConfig('dataDir', dir);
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

  /** What the build that was queued is made from, or why there is none. */
  async function outcome(over: Parameters<typeof start>[0] = {}) {
    const id = started(over);
    await supervisor.tick();
    const i = getInstance(id)!;
    return i.buildJobId ? { builds: i.commitSha } : { reason: i.reason, detail: i.detail };
  }
  const refused = {
    reason: 'build_failed',
    detail: expect.stringMatching(/^Commit \w{12} is not on the default branch \(main\)/),
  };
  const commit = (cwd: string, text: string) => {
    git(cwd, 'commit', '-q', '--allow-empty', '-m', text);
    return git(cwd, 'rev-parse', 'HEAD');
  };

  describe('with the project checkout on an unmerged feature branch', () => {
    let cwd: string;
    let main: string;
    let feature: string;
    beforeEach(() => {
      cwd = repo(PREVIEW);
      main = git(cwd, 'rev-parse', 'main');
      git(cwd, 'switch', '-q', '-c', 'feature');
      feature = commit(cwd, 'unmerged');
    });

    it('the head of the default branch all the same', async () => {
      expect(await outcome()).toEqual({ builds: main });
    });

    it.each([
      ['a person', { kind: 'person', userId: 'u' }],
      ['automatic work', { kind: 'automatic' }],
      ['a deploy', { kind: 'deploy', userId: null }],
    ] as const)('never its commit, pushed or not, when %s names it', async (_, by) => {
      project.autonomy = autonomy({ alwaysAskRemoved: ['production_deploy'] });
      expect(await outcome({ by, commit: feature })).toEqual(refused);
      git(cwd, 'push', '-q', 'origin', 'feature');
      expect(await outcome({ by, commit: feature, beside: true })).toEqual(refused);
    });

    it('its commit once that is merged on the remote', async () => {
      git(cwd, 'push', '-q', 'origin', 'feature:main');
      expect(await outcome({ commit: feature })).toEqual({ builds: feature });
    });
  });

  it('never a commit of the default branch that nobody pushed', async () => {
    const cwd = repo(PREVIEW);
    const pushed = git(cwd, 'rev-parse', 'HEAD');
    const unpushed = commit(cwd, 'only here');
    expect(await outcome({ commit: unpushed })).toEqual(refused);
    expect(await outcome({ beside: true })).toEqual({ builds: pushed });
  });

  it('the branch the remote calls its default, whatever the checkout remembers', async () => {
    const cwd = repo(PREVIEW);
    git(cwd, 'fetch', '-q', 'origin');
    git(cwd, 'remote', 'set-head', 'origin', 'main');
    git(cwd, 'switch', '-q', '-c', 'trunk');
    const trunk = commit(cwd, 'on trunk');
    git(cwd, 'push', '-q', 'origin', 'trunk');
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
    expect(await outcome()).toEqual({ builds: trunk });
  });

  it('nothing when the default branch cannot be told', async () => {
    const cwd = repo(PREVIEW);
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/gone');
    expect((await outcome()).detail).toMatch(/default branch of the project cannot be determined/);
    git(cwd, 'remote', 'remove', 'origin');
    expect((await outcome({ beside: true })).detail).toMatch(/has no remote repository/);
  });

  it('nothing while the remote does not answer, and shows no credentials of its address', async () => {
    repo(PREVIEW);
    project.repoUrl = 'http://user:ghp_hidden@127.0.0.1:1/shop.git';
    const { detail } = await outcome();
    expect(detail).toMatch(/could not be read from the project's repository/);
    expect(detail).not.toContain('ghp_hidden');
    for (let n = 0; n < 3; n++) await supervisor.tick();
    expect(state()).toEqual({ state: 'unhealthy', reason: 'build_failed' });
  });

  it('for a project hosted on Agent Hub, what its own repository has', async () => {
    const cwd = repo(PREVIEW);
    project.gitHost = 'agenthub';
    const main = git(cwd, 'rev-parse', 'HEAD');
    // Not made yet: its checkout does not stand in for it.
    expect((await outcome()).detail).toMatch(/cannot be determined/);
    const hosted = path.join(dir, 'git', 'shop.git');
    mkdirSync(path.dirname(hosted));
    git(dir, 'clone', '-q', '--bare', cwd, hosted);
    git(cwd, 'switch', '-q', '-c', 'feature');
    const feature = commit(cwd, 'unmerged');
    git(cwd, 'push', '-q', hosted, 'feature');
    expect(await outcome({ commit: feature })).toEqual(refused);
    expect(await outcome({ beside: true })).toEqual({ builds: main });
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

describe('a secret that was changed after the app got it', () => {
  const NEW = 'a-new-value-of-it';
  let stored: string | null;
  const hub = () =>
    newHub({
      secrets: () => ({
        env: (stored ? { TOKEN: stored } : {}) as Record<string, string>,
        redactValues: stored ? [stored] : [],
      }),
    });
  const setRows = (sql: string) =>
    getOrgsDb().prepare(`UPDATE production_instances SET ${sql}`).run();
  beforeEach(() => {
    stored = SECRET;
    hub();
  });

  /** The app prints both values, and stops answering. */
  async function failsPrinting(...values: string[]) {
    const { docker } = onlyMachine();
    docker.logOutput = () => `tried ${values.join(' and ')}`;
    answers = false;
    for (let n = 0; n < 3; n++) {
      advance(MINUTE);
      await hostsWork();
    }
    expect(state()).toEqual({ state: 'unhealthy', reason: 'not_answering' });
    return getProductionEnvironment(project.id)!.logs!;
  }

  it.each([
    ['rotated', NEW],
    ['deleted', null],
  ])('is masked in its logs when it was %s', async (_, next) => {
    await goLive();
    stored = next;
    const logs = await failsPrinting(SECRET, NEW);
    expect(logs).toContain(next ? 'tried *** and ***' : `tried *** and ${NEW}`);
    expect(logs).not.toContain(SECRET);
  });

  it('is masked after a Hub restart, a move to another host and a start of the last version', async () => {
    const id = await goLive();
    stored = NEW;
    hub();
    group.ids = [];
    machines.clear();
    await machinesCome();
    await hostsWork();
    await hostsWork();
    expect(state().state).toBe('live');
    expect(await failsPrinting(SECRET, NEW)).toContain('tried *** and ***');

    answers = true;
    stopProductionInstance(id);
    await hostsWork();
    await hostsWork();
    stored = null;
    started({ restart: {} });
    for (let n = 0; n < 2; n++) await hostsWork();
    expect(state().state).toBe('live');
    expect(await failsPrinting(SECRET)).toContain('tried ***');
  });

  it('is masked in the output and the error of a build that had it', async () => {
    started();
    await supervisor.tick();
    const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, [
      'production-build',
    ]);
    const agent = httpTransport(hubUrl, token);
    const { jobId } = (await agent.claim())!;
    stored = NEW;
    await agent.postLogs(jobId, [
      { seq: 0, stepIndex: 0, stream: 'stdout', data: `login with ${SECRET}\n` },
    ]);
    const detail = `"compose build" failed: ${SECRET}`;
    await agent.postProductionResult(jobId, { status: 'failed', detail, appFault: true });
    await supervisor.tick();
    expect(getProductionEnvironment(project.id)).toMatchObject({
      detail: '"compose build" failed: ***',
      logs: expect.stringContaining('login with ***'),
    });
    expect(notices).toEqual([expect.objectContaining({ message: '"compose build" failed: ***' })]);
    const jobs = getOrgsDb().prepare('SELECT * FROM runner_jobs').all();
    expect(JSON.stringify(jobs)).not.toContain(SECRET);
  });

  it.each([
    ['rotated', NEW],
    ['deleted', null],
  ])('is not in the stored output of a build that went well, when it was %s', async (_, next) => {
    started();
    await supervisor.tick();
    const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, [
      'production-build',
    ]);
    const agent = httpTransport(hubUrl, token);
    const { jobId, spec } = (await agent.claim())!;
    stored = next;
    const frame = (seq: number, data: string) => ({
      ...{ seq, stepIndex: 0, stream: 'stdout' as const, data },
    });
    const half = SECRET.slice(0, 9);
    const rest = SECRET.slice(9);
    await agent.postLogs(jobId, [frame(0, `with ${SECRET}\nsplit `), frame(1, half)]);
    // One request overtakes another.
    await agent.postLogs(jobId, [frame(3, `last ${half}`)]);
    await agent.postLogs(jobId, [frame(2, `${rest}\n`)]);
    await agent.postLogs(jobId, [frame(4, `${rest}\n`), frame(5, `lost ${half}`)]);
    // The frame with the rest of that line never arrives, and the runner does not know.
    const { instanceId, target } = spec.productionBuild!;
    const image = `agent-hub-app/${instanceId}:0`;
    const plan = planProductionApp({ services: { web: {} } }, target, {
      web: { image, volumes: [], hasHealthcheck: false },
    });
    await agent.postProductionResult(jobId, { status: 'built', plan });
    const spool = readRunnerJobLogs({ jobId, afterSeq: -1 }).map((f) => f.data);
    expect(spool.join('')).toBe('with ***\nsplit ***\nlast ***\n');
    // Nor when it is late.
    await agent.postLogs(jobId, [frame(6, `${rest}\n`)]);
    expect(readRunnerJobLogs({ jobId, afterSeq: -1 })).toHaveLength(spool.length);
  });

  it('is not in the stored output of a job whose runner was lost in the middle of it', async () => {
    const id = started();
    await supervisor.tick();
    const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, [
      'production-build',
    ]);
    const agent = httpTransport(hubUrl, token);
    const { jobId } = (await agent.claim())!;
    const data = `one\n${SECRET.slice(0, 9)}`;
    await agent.postLogs(jobId, [{ seq: 0, stepIndex: 0, stream: 'stdout', data }]);
    stopProductionInstance(id);
    await supervisor.tick();
    await supervisor.tick();
    expect(readRunnerJobLogs({ jobId, afterSeq: -1 }).map((f) => f.data)).toEqual(['one\n']);
  });

  it('is masked in what its host says about it', async () => {
    const id = await goLive();
    stored = NEW;
    const report = {
      ...{ instanceId: id, status: 'unhealthy' as const, address: null, restarts: 0 },
      ...{ detail: `no answer to ${SECRET}`, check: { status: null, error: `refused ${SECRET}` } },
    };
    supervisor.recordReport(group.ids[0]!, { apps: [report], partial: [] });
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({
      ...{ detail: 'no answer to ***', reportedDetail: 'no answer to ***' },
      checkError: 'refused ***',
    });
    expect(JSON.stringify(notices)).not.toContain(SECRET);
  });

  it('drops a first line that was cut off, which may begin inside a secret', async () => {
    const id = await goLive();
    const end = `${SECRET.slice(5)}\n${'x'.repeat(100)}\n`;
    const logs = end + 'y'.repeat(64 * 1024 - end.length);
    const app = { instanceId: id, status: 'crashed' as const, detail: null, address: null };
    supervisor.recordReport(group.ids[0]!, { apps: [{ ...app, restarts: 5, logs }], partial: [] });
    expect(getInstance(id)!.logs).toMatch(/^x{100}\ny+$/);

    const cut = SECRET.slice(5);
    const oneLine = cut + 'y'.repeat(64 * 1024 - cut.length);
    supervisor.recordReport(group.ids[0]!, {
      apps: [{ ...app, restarts: 5, logs: oneLine }],
      partial: [],
    });
    expect(getInstance(id)!.logs).toMatch(/^The output is left out/);
    expect(getInstance(id)!.logs).not.toContain(cut);
  });

  it('includes the mail access the Hub gave the app', async () => {
    const key = { orgId: getActiveOrgId(), projectId: project.id };
    started();
    await runnerBuilds();
    saveSender(key, 'Shop', 'ahmail_first-access-token', clock);
    await machinesCome();
    for (let n = 0; n < 2; n++) await hostsWork();
    purgeProjectMail(key);
    expect(senderToken(key)).toBeNull();
    expect(await failsPrinting('ahmail_first-access-token')).toContain('tried ***');
  });

  it('includes the Stripe key: only its host gets the live app key, and it stays masked', async () => {
    const key = { orgId: getActiveOrgId(), projectId: project.id };
    const connect = (mode: 'live' | 'sandbox', which: string) =>
      saveStripeConnection({
        ...{ ...key, mode, accountId: 'acct_1', accountFrom: 'stripe', webhookSecret: null },
        ...{ hubKey: `rk_${mode}_hub_${which}`, appKey: `rk_${mode}_app_${which}` },
        ...{ managedExpected: true, managedState: 'active', managedFrom: 'person', managedAt: 1 },
        ...{ connectedBy: null, now: clock, nextCheckAt: clock },
      });
    connect('live', 'first');
    connect('sandbox', 'first');
    started();
    // The build runs on the CI fleet and sees placeholders.
    await runnerBuilds(undefined, undefined, {
      STRIPE_SECRET_KEY: 'agent-hub-stripe-app-key',
      STRIPE_WEBHOOK_SECRET: 'agent-hub-stripe-webhook-secret',
      STRIPE_MANAGED_PAYMENTS: 'on',
      BILLING_PLANS: PLANS_PLACEHOLDER,
    });
    await machinesCome();
    let given = '';
    onlyMachine().docker.onRun = (argv) => {
      for (const file of flagValues(argv, '--env-file')) given += readFileSync(file, 'utf8');
    };
    for (let n = 0; n < 2; n++) await hostsWork();
    expect(given).toContain('rk_live_app_first');
    expect(given).not.toMatch(/rk_live_hub|rk_sandbox/);
    connect('live', 'second');
    const logs = await failsPrinting('rk_live_app_first', 'rk_live_app_second');
    expect(logs).toContain('tried *** and ***');
  });

  it('is kept encrypted, answered by nothing, and removed with the logs', async () => {
    const id = await goLive();
    const list = () =>
      getOrgsDb()
        .prepare('SELECT redaction_ciphertext FROM production_instances WHERE id = ?')
        .pluck()
        .get(id) as string | null;
    expect(list()).toBeTruthy();
    expect(list()).not.toContain(SECRET);
    for (const answer of [getInstance(id), readProductionEnvironment(project.id)]) {
      expect(JSON.stringify(answer)).not.toMatch(new RegExp(`redact|${SECRET}`, 'i'));
    }
    removeProductionEnvironment(project.id);
    expect(list()).toBeNull();
    const i = { id, orgId: getActiveOrgId(), projectId: 'shop' };
    expect(redactProductionOutput(i, `x ${SECRET}`)).toMatch(/^The output is withheld/);
  });

  it('is masked line by line for others that show its output', async () => {
    const i = getInstance(await goLive())!;
    // Reads what is stored for the project itself, which is nothing here.
    expect(redactProductionOutput(i, `GET /?token=${SECRET} 200`)).toBe('GET /?token=*** 200');
    setRows("redaction_ciphertext = 'unreadable'");
    expect(redactProductionOutput(i, SECRET)).toMatch(/^The output is withheld/);
  });

  it('is masked in what was stored before instances kept a list, from their plans', async () => {
    const id = await goLive();
    setRows('redaction_ciphertext = NULL');
    patchInstance(id, { logs: `one ${SECRET}\ntwo`, reportedDetail: `with ${SECRET}` }, 7);
    stored = NEW;
    hub();
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({
      ...{ logs: 'one ***\ntwo', reportedDetail: 'with ***', updatedAt: 7 },
    });
    expect(await failsPrinting(SECRET, NEW)).toContain('tried *** and ***');
  });
});

it('does not start a service another waits for with a check its compose file turned off', async () => {
  started();
  await supervisor.tick();
  const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, ['production-build']);
  const hub = httpTransport(hubUrl, token);
  const { jobId, spec } = (await hub.claim())!;
  const { instanceId, uploadUrl, target } = spec.productionBuild!;
  const tags = [0, 1, 2].map((n) => `agent-hub-app/${instanceId}:${n}`);
  archives.set(uploadUrl.replace('up:', 'get:'), tags);
  const image = (n: number) => ({ image: tags[n]!, volumes: [], hasHealthcheck: true });
  const services = {
    web: { depends_on: { db: { condition: 'service_healthy' } } },
    db: { healthcheck: { interval: '5s' } },
    worker: { healthcheck: { disable: true } },
  };
  const images = { web: image(0), db: image(1), worker: image(2) };
  const plan = planProductionApp({ services }, target, images);
  await hub.postProductionResult(jobId, { status: 'built', plan });
  await machinesCome();
  const { docker } = onlyMachine();
  tags.forEach((t) => docker.checkedImages.add(t));
  await hostsWork();
  await hostsWork();
  expect(state().state).toBe('live');
  expect(docker.service('db')).toMatchObject({ health: 'healthy' });
  expect(flagValues(docker.service('db').argv, '--health-interval')).toEqual(['5s']);
  expect(docker.service('worker')).toMatchObject({ health: null });
});

it('answers only production hosts, and hands builds only to agents that can do them', async () => {
  started();
  await supervisor.tick();
  const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, ['environment']);
  const hub = httpTransport(hubUrl, token);
  expect(await hub.claim()).toBeNull();
  await expect(hub.postProductionReport({ apps: [], partial: [] })).rejects.toThrow('403');
});

describe('the database of the app', () => {
  const migrate = { service: 'web', command: 'npm run migrate', timeoutMs: 10 * MINUTE };
  let service: FakeDatabaseService;
  let databases: ReturnType<typeof createProductionDatabaseSupervisor>;

  beforeEach(() => {
    for (const [name, value] of Object.entries({
      ...{ INSTANCE: 'db', REGION: 'us-east-2', ADMIN_ARN: 'arn', SUBNET_GROUP: 'g' },
      ...{ SECURITY_GROUP: 'sg', PARAMETER_GROUP: 'p', BACKUP_BUCKET: 'b', MAX_APPS: '3' },
      ...{ APP_STORAGE_GIB: '1', RETENTION_DAYS: '14', FINAL_BACKUP_DAYS: '30' },
    })) {
      vi.stubEnv(`AGENT_HUB_PRODUCTION_DATABASE_${name}`, value);
    }
    service = new FakeDatabaseService(() => clock);
    databases = createProductionDatabaseSupervisor({
      findProject: (id) => (id === project.id ? project : null),
      notify: async () => ({ settled: [] }),
      projectViewers: () => [],
      runningInstances: (orgId, id) => listProductionInstances(id, orgId).map((i) => i.id),
      cloud: () => service,
      server: () => service,
      log: () => {},
    });
  });

  async function databaseWork() {
    await databases.tick();
    await databases.settled();
  }

  /** A CI runner builds an app that reads DATABASE_URL and brings a migration. */
  async function runnerBuildsWithDatabase() {
    await supervisor.tick();
    const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, [
      'production-build',
    ]);
    const hub = httpTransport(hubUrl, token);
    const { jobId, spec } = (await hub.claim())!;
    const { instanceId, uploadUrl, target } = spec.productionBuild!;
    const image = `agent-hub-app/${instanceId}:0`;
    archives.set(uploadUrl.replace('up:', 'get:'), [image]);
    const plan = planProductionApp(
      { services: { web: { environment: { DATABASE_URL: spec.env.DATABASE_URL } } } },
      { ...target, migrate },
      { web: { image, volumes: [], hasHealthcheck: false } },
    );
    await hub.postProductionResult(jobId, { status: 'built', plan });
    return JSON.stringify(spec);
  }

  /** Every container a machine starts, with its variables, and how its migration ends. */
  function watch(exitCode: number) {
    const runs: Array<{ service: string; env: string; argv: string[] }> = [];
    const { docker } = onlyMachine();
    docker.finishes.set(MIGRATION_SERVICE, exitCode);
    docker.onRun = (argv) => {
      const file = flagValues(argv, '--env-file')[0]!;
      const label = 'agent-hub.app.service=';
      const service = flagValues(argv, '--label').find((l) => l.startsWith(label))!;
      runs.push({
        ...{ service: service.slice(label.length), env: readFileSync(file, 'utf8'), argv },
      });
    };
    return runs;
  }
  const url = () => connectionString(getProjectDatabase(getActiveOrgId(), project.id)!);

  async function live() {
    const id = started();
    const build = await runnerBuildsWithDatabase();
    await machinesCome();
    const runs = watch(0);
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ detail: 'Waiting for the database of the app.' });
    expect(runs).toEqual([]);
    await databaseWork();
    await hostsWork();
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live' });
    return { id, build, runs };
  }

  it('is made with the app, waited for, migrated first, and known to its host only', async () => {
    const { id, build, runs } = await live();
    expect(runs.map((r) => r.service)).toEqual([MIGRATION_SERVICE, 'web']);
    expect(runs[0]!.argv.slice(-3)).toEqual([
      expect.stringMatching(/:0$/),
      '-c',
      'npm run migrate',
    ]);
    expect(runs[0]!.env).toContain('PGOPTIONS=-c statement_timeout=0');
    for (const { env, argv } of runs) {
      expect(env).toContain(`DATABASE_URL=${url()}\n`);
      expect(argv.join(' ')).not.toContain(new URL(url()).password);
    }
    // Neither the CI runner, nor the queue, nor any table in the clear.
    const { password, hostname, username } = new URL(url());
    const stored = ['runner_jobs', 'production_instances', 'production_databases'].map((t) =>
      getOrgsDb().prepare(`SELECT * FROM ${t}`).all(),
    );
    for (const secret of [password, hostname, username]) expect(build).not.toContain(secret);
    expect(JSON.stringify(stored)).not.toContain(password);
    expect(productionMigrationOf(id)).toMatchObject({ ok: true, commitSha: SHA });
    // Only the containers of the app are left.
    expect(onlyMachine().docker.containers).toHaveLength(1);
  });

  it('is not migrated again when the app moves to another host', async () => {
    const { id } = await live();
    group.ids = [];
    await machinesCome();
    const runs = watch(1);
    await hostsWork();
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live' });
    expect(runs.map((r) => r.service)).toEqual(['web']);
  });

  it('is migrated once per database, also when one version goes from one to another and back', async () => {
    const { id } = await live();
    const { id: databaseId, name: a } = getProjectDatabase(getActiveOrgId(), project.id)!;
    const b = `${a}_r0a1b2c`;
    insertCopy({ id: 'copy', databaseId, name: b, restoredTo: clock, ready: true, now: clock });
    // The version stays, and is started again on another machine each time.
    const moved = async () => {
      group.ids = [];
      await machinesCome();
      const runs = watch(0);
      for (let i = 0; i < 3; i++) await hostsWork();
      expect(getInstance(id)).toMatchObject({ state: 'live' });
      return runs.map((r) => r.service);
    };
    const use = (copy: string) =>
      switchToDatabase({ projectId: project.id, id: copy, userId: 'u' });
    use('copy');
    expect(await moved()).toEqual([MIGRATION_SERVICE, 'web']);
    expect(productionMigrationOf(id)).toMatchObject({ name: b, ok: true });
    use(databaseId);
    expect(await moved()).toEqual(['web']);
    expect(url()).toContain(`/${a}`);
    use('copy');
    expect(await moved()).toEqual(['web']);
  });

  it('keeps visitors on the old version when the migration of the new one fails', async () => {
    const { id: old } = await live();
    const next = started({ commit: 'd'.repeat(40) });
    await runnerBuildsWithDatabase();
    const runs = watch(3);
    onlyMachine().docker.logOutput = () => `cannot reach ${url()}`;
    await hostsWork();
    await hostsWork();
    expect(runs.map((r) => r.service)).toEqual([MIGRATION_SERVICE]);
    expect(getInstance(next)).toMatchObject({
      ...{ state: 'unhealthy', reason: 'migration_failed' },
      detail: 'The migration ended with exit code 3.',
    });
    expect(getInstance(next)!.logs).toContain('cannot reach');
    expect(getInstance(next)!.logs).not.toContain(new URL(url()).password);
    expect(productionMigrationOf(next)).toMatchObject({ ok: false });
    const raw = JSON.stringify(
      readRunnerJobLogs({ jobId: getInstance(next)!.startJobId!, afterSeq: -1 }),
    );
    expect(raw).toContain('cannot reach');
    expect(raw).not.toContain(new URL(url()).password);
    // The app is not down, so nobody is told that it is.
    expect(notices).toEqual([]);
    // It cannot be made the current one.
    expect(makeProductionInstanceCurrent(next)).toBe(false);
    expect(getInstance(old)).toMatchObject({ state: 'live' });
    expect(getProductionEnvironment(project.id)!.id).toBe(old);
  });

  it('keeps a failed migration on record while its container cannot be removed, and after', async () => {
    await live();
    const next = started({ commit: 'd'.repeat(40) });
    await runnerBuildsWithDatabase();
    watch(3);
    const { docker } = onlyMachine();
    const run = docker.run.bind(docker);
    docker.run = async (argv, opts) =>
      argv[1] === 'rm' ? { ok: false, stdout: '', stderr: 'docker hangs' } : run(argv, opts);
    await hostsWork();
    const failed = { ok: false, detail: 'The migration ended with exit code 3.' };
    // Another version cannot migrate yet: something of this one is still there.
    expect(productionMigrationOf(next)).toMatchObject({ ...failed, finishedAt: null });
    expect(getInstance(next)).toMatchObject({ reason: 'migration_failed' });
    docker.run = run;
    for (let i = 0; i < 4; i++) {
      advance(5 * MINUTE);
      await hostsWork();
    }
    expect(productionMigrationOf(next)).toMatchObject({
      ...failed,
      finishedAt: expect.any(Number),
    });
  });

  it('gets its new password with the next version, and the old one is closed after it', async () => {
    const { id: old } = await live();
    const before = url();
    requestPasswordChange({ projectId: project.id });
    await databaseWork();
    const next = started({ commit: 'd'.repeat(40) });
    await runnerBuildsWithDatabase();
    const runs = watch(0);
    await hostsWork();
    await hostsWork();
    expect(getInstance(next)).toMatchObject({ state: 'live' });
    expect(url()).not.toBe(before);
    expect(runs.at(-1)!.env).toContain(url());
    const { username } = new URL(before);
    await databaseWork();
    expect(service.live_.state.roles[username]!.login).toBe(true);
    makeProductionInstanceCurrent(next);
    stopProductionInstance(old);
    await hostsWork();
    await hostsWork();
    await databaseWork();
    expect(service.live_.state.roles[username]!.login).toBe(false);
  });

  it('has its old password masked in a version that got it, also once that login is closed', async () => {
    const { id: old } = await live();
    const { password } = new URL(url());
    requestPasswordChange({ projectId: project.id });
    await databaseWork();
    getOrgsDb()
      .prepare('UPDATE production_databases SET old_login_open = 0, old_password_ciphertext = NULL')
      .run();
    const now = new URL(url()).password;
    expect(now).not.toBe(password);
    const text = `postgresql://app:${password}@db and ${now}`;
    expect(redactProductionOutput(getInstance(old)!, text)).toBe('postgresql://app:***@db and ***');
  });

  it('starts at the size the launch was created with, unless a person names another', () => {
    createLaunchRun(project, { description: 'D', createdBy: null, appSize: 'medium' });
    expect(getInstance(started())!.size).toBe('medium');
    expect(getInstance(started({ size: 'small' }))!.size).toBe('small');
    deleteLaunchRun(project.id);
  });

  it('is migrated by one version at a time, also when both are queued for different hosts', async () => {
    // Too large to share a host, so each is started by an agent of its own.
    const first = started({ size: 'medium' });
    await runnerBuildsWithDatabase();
    const second = started({ size: 'medium', commit: 'd'.repeat(40) });
    await runnerBuildsWithDatabase();
    await machinesCome();
    await databaseWork();
    expect(group.ids).toHaveLength(2);
    // Both are looked at before any host takes a job.
    await supervisor.tick();
    await supervisor.tick();
    const [a, b] = [first, second].map((id) => getInstance(id)!);
    expect(a!.startJobId).not.toBeNull();
    expect(b).toMatchObject({
      startJobId: null,
      detail: 'Waiting for the migration of another version.',
    });
    for (const id of group.ids) machines.get(id)!.docker.finishes.set(MIGRATION_SERVICE, 0);
    for (let i = 0; i < 4; i++) await hostsWork();
    for (const id of [first, second]) {
      expect(getInstance(id)).toMatchObject({ state: 'live' });
      expect(productionMigrationOf(id)).toMatchObject({ ok: true });
    }
  });

  it('can be migrated by the next version once a start that held it is stopped', async () => {
    const first = started({ size: 'medium' });
    await runnerBuildsWithDatabase();
    const second = started({ size: 'medium', commit: 'd'.repeat(40) });
    await runnerBuildsWithDatabase();
    await machinesCome();
    await databaseWork();
    await supervisor.tick();
    expect(getInstance(second)!.startJobId).toBeNull();
    stopProductionInstance(first);
    await supervisor.tick();
    await supervisor.tick();
    expect(getInstance(second)!.startJobId).not.toBeNull();
  });

  describe('while the machine that migrates is cut off from the Hub', () => {
    const waits = { startJobId: null, detail: 'Waiting for the migration of another version.' };
    let first: string;
    let second: string;
    let cutOff: string;

    /** A machine took the start and runs its migration, and the Hub gave the job up. */
    beforeEach(async () => {
      first = started({ size: 'medium' });
      await runnerBuildsWithDatabase();
      await machinesCome();
      await databaseWork();
      await supervisor.tick();
      cutOff = group.ids[0]!;
      const { hub, docker } = machines.get(cutOff)!;
      const job = (await hub.claim())!;
      expect(job.spec.productionStart!.plan.migrate).toEqual(migrate);
      // As its agent would have started it.
      docker.containers.push({
        ...{ id: 'm', name: `app-${first}-migration`, image: '', argv: [], running: true },
        ...{ exitCode: 0, oom: false, startedAt: clock, finishedAt: 0, health: null, ip: '' },
        labels: {
          'agent-hub.app.instance': first,
          'agent-hub.app.service': MIGRATION_SERVICE,
          'agent-hub.app.count': '1',
        },
      });
      getOrgsDb()
        .prepare("UPDATE runner_jobs SET state = 'lost', ended_at = ? WHERE id = ?")
        .run(clock, job.jobId);
      second = started({ size: 'medium', commit: 'd'.repeat(40) });
      await runnerBuildsWithDatabase();
      await machinesCome();
      expect(group.ids).toHaveLength(2);
    });

    const wait = async (minutes: number) => {
      for (let i = 0; i < minutes; i += 5) {
        advance(5 * MINUTE);
        await supervisor.tick();
      }
    };
    const healthyHostWorks = async () => {
      const { host, hub, docker } = machines.get(group.ids.find((id) => id !== cutOff)!)!;
      docker.finishes.set(MIGRATION_SERVICE, 0);
      for (let i = 0; i < 3; i++) {
        await supervisor.tick();
        const job = await hub.claim();
        if (job) await runProductionHostJob({ ...job, host, transport: hub });
        await reportProductionHost(host, hub);
      }
    };

    it('keeps another version on another machine from migrating, however long it is silent', async () => {
      await wait(120);
      await healthyHostWorks();
      expect(getInstance(second)).toMatchObject(waits);
      // Nor does stopping it here end it there.
      stopProductionInstance(first);
      await wait(120);
      await healthyHostWorks();
      expect(getInstance(second)).toMatchObject(waits);
    });

    it('lets the other one go on once the machine says that nothing of it runs there', async () => {
      stopProductionInstance(first);
      const { host, hub, docker } = machines.get(cutOff)!;
      advance(5 * MINUTE);
      // Heard again: it still migrates, and is told to stop.
      await reportProductionHost(host, hub);
      await healthyHostWorks();
      expect(getInstance(second)).toMatchObject(waits);
      expect(docker.containers).toEqual([]);
      await reportProductionHost(host, hub);
      await healthyHostWorks();
      expect(getInstance(second)).toMatchObject({ state: 'live' });
      expect(productionMigrationOf(second)).toMatchObject({ ok: true });
    });

    it('lets the other one go on once the machine has ended, with time for its last programs', async () => {
      group.ids = group.ids.filter((id) => id !== cutOff);
      group.desired = 1;
      stopProductionInstance(first);
      await scaler.sync();
      await supervisor.tick();
      expect(getInstance(second)).toMatchObject(waits);
      await wait(15);
      await healthyHostWorks();
      expect(getInstance(second)).toMatchObject({ state: 'live' });
    });
  });

  it('is refused to a second version when a host takes its job, whatever was queued', async () => {
    await live();
    const about = { orgId: getActiveOrgId(), projectId: project.id };
    const plan = { migrate, services: [{ env: { U: DATABASE_URL_PLACEHOLDER } }] } as never;
    const claim = (instanceId: string) =>
      startPlan({
        ...about,
        instanceId,
        commitSha: 'e'.repeat(40),
        hostInstanceId: 'i-1',
        plan,
        now: clock,
      });
    claim('x');
    expect(() => claim('y')).toThrow('Another version is migrating the database.');
    expect(claim('x').migrate).toEqual(migrate);
  });

  it('counts as in use once the version that has it is the current one', async () => {
    const { id: old } = await live();
    const use = () => databaseInUseAt(getProjectDatabase(getActiveOrgId(), project.id)!, clock);
    const first = use();
    // A database a restore made, selected for the next start.
    const { id: databaseId, name } = getProjectDatabase(getActiveOrgId(), project.id)!;
    const other = `${name}_r0a1b2c`;
    insertCopy({ id: 'copy', databaseId, name: other, restoredTo: clock, ready: true, now: clock });
    switchToDatabase({ projectId: project.id, id: 'copy', userId: 'u' });
    const next = started({ commit: 'd'.repeat(40) });
    await runnerBuildsWithDatabase();
    watch(0);
    await hostsWork();
    await hostsWork();
    expect(getInstance(next)).toMatchObject({ state: 'live' });
    // Beside the old one, which visitors still get.
    expect(getProductionEnvironment(project.id)!.id).toBe(old);
    expect(use()).toBe(first);
    makeProductionInstanceCurrent(next);
    expect(use()).toBe(other);
  });

  it('is waited for before the build while the service has no room, and is in the plan then', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_DATABASE_MAX_APPS', '1');
    const other = { id: 'other', name: 'Other', autonomy: autonomy() } as Project;
    expect(ensureProductionDatabase({ project: other, now: clock }).ok).toBe(true);
    const id = started();
    await supervisor.tick();
    await supervisor.tick();
    expect(getInstance(id)).toMatchObject({
      ...{ state: 'building', buildJobId: null, buildAttempts: 0 },
      detail: expect.stringMatching(/^Waiting for a database\. .* limit of 1 apps/),
    });

    removeProductionDatabase(other.id, getActiveOrgId(), clock);
    await databaseWork();
    const build = await runnerBuildsWithDatabase();
    expect(build).toContain(DATABASE_URL_PLACEHOLDER);
    await machinesCome();
    await databaseWork();
    const runs = watch(0);
    await hostsWork();
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live' });
    expect(runs.at(-1)!.env).toContain(url());
  });

  it('does not hold an app that has one from elsewhere when the service has no room', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_DATABASE_MAX_APPS', '1');
    const other = { id: 'other', name: 'Other', autonomy: autonomy() } as Project;
    ensureProductionDatabase({ project: other, now: clock });
    newHub({ secrets: () => ({ env: { DATABASE_URL: 'postgresql://own' }, redactValues: [] }) });
    const id = started();
    expect(await runnerBuildsWithDatabase()).toContain('postgresql://own');
    expect(getInstance(id)).toMatchObject({ hasPlan: true });
  });

  it('is still the one before when the start with a selected one fails', async () => {
    const { id: old } = await live();
    const database = () => getProjectDatabase(getActiveOrgId(), project.id)!;
    const first = database().name;
    const other = `${first}_r0a1b2c`;
    insertCopy({
      ...{ id: 'copy', databaseId: database().id, name: other },
      ...{ restoredTo: clock, ready: true, now: clock },
    });
    switchToDatabase({ projectId: project.id, id: 'copy', userId: 'u' });
    stopProductionInstance(old);
    await hostsWork();
    await hostsWork();

    // The host takes the job, and cannot get the images.
    const kept = new Map(archives);
    archives.clear();
    const failing = started({ restart: {} });
    for (let i = 0; i < 8; i++) {
      await hostsWork();
      advance(MINUTE);
    }
    expect(getInstance(failing)!.startAttempts).toBeGreaterThan(0);
    expect(getInstance(failing)!.state).not.toBe('live');
    expect(getProductionEnvironment(project.id)!.id).toBe(failing);
    expect(databaseInUseAt(database(), clock)).toBe(first);

    for (const [k, v] of kept) archives.set(k, v);
    stopProductionInstance(failing);
    await hostsWork();
    await hostsWork();
    advance(MINUTE);
    const before = clock;
    advance(MINUTE);
    const next = started({ restart: {} });
    watch(0);
    const startedAt = clock;
    // It comes up, and answers its health path only a while later.
    answers = false;
    await hostsWork();
    advance(10_000);
    await hostsWork();
    expect(databaseInUseAt(database(), clock)).toBe(first);
    answers = true;
    await hostsWork();
    await hostsWork();
    expect(getInstance(next)).toMatchObject({ state: 'live' });
    expect(databaseInUseAt(database(), before)).toBe(first);
    expect(databaseInUseAt(database(), startedAt)).toBe(other);
  });

  it('is not waited for by an app with one from elsewhere, whose migration still runs', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_DATABASE_INSTANCE', '');
    newHub({ secrets: () => ({ env: { DATABASE_URL: 'postgresql://own' }, redactValues: [] }) });
    const id = started();
    await runnerBuildsWithDatabase();
    await machinesCome();
    const runs = watch(0);
    await hostsWork();
    await hostsWork();
    expect(getInstance(id)).toMatchObject({ state: 'live' });
    expect(runs.map((r) => r.service)).toEqual([MIGRATION_SERVICE, 'web']);
    expect(runs[0]!.env).toContain('DATABASE_URL=postgresql://own\n');
  });

  it('is not part of an app on a Hub without the service', async () => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_DATABASE_INSTANCE', '');
    await goLive();
    expect(getProjectDatabase(getActiveOrgId(), project.id)).toBeNull();
  });
});

describe('what the host sees of the app', () => {
  let look: () => Promise<void>;
  const lines = () => queryLogRecords({ projectId: project.id, limit: 100 }).records.reverse();

  beforeEach(() => {
    setLogsDbPathForTests(path.join(dir, 'logs.db'));
    initLogsDb(dir);
    resetLogWriteQueueForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetLogWriteQueueForTests();
    closeLogsDb();
    setLogsDbPathForTests(null);
  });
  const observe = () => {
    const { docker, hub } = onlyMachine();
    const observer = createProductionObserver({ docker, transport: hub });
    look = async () => {
      await observer.round();
      flushLogWriteQueue();
    };
  };

  it('puts a printed line on the Logs page within a minute, with nothing configured', async () => {
    const id = await goLive();
    observe();
    await look();
    const { docker } = onlyMachine();
    docker.print('web', 'hello from the app');
    const printed = clock;
    while (!lines().length) {
      advance(10_000);
      expect(clock - printed).toBeLessThanOrEqual(MINUTE);
      await look();
    }
    expect(lines()).toEqual([
      expect.objectContaining({
        ...{ body: 'hello from the app', service_name: 'web', environment: 'production' },
        ...{ source_id: productionLogSourceId(project.id), severity_number: 0 },
        attributes_json: expect.stringContaining(id),
      }),
    ]);
    expect(Math.abs(lines()[0]!.time_unix_nano / 1e6 - printed)).toBeLessThan(2);
    expect(listLogSources(project.id)).toEqual([
      expect.objectContaining({
        ...{ name: 'Production app', builtIn: true, tokenPrefix: null, status: 'active' },
      }),
    ]);
  });

  it('masks secrets of the app and what the project redacts, and reads levels', async () => {
    await goLive();
    observe();
    const { docker } = onlyMachine();
    docker.print('web', `token is ${SECRET}`);
    docker.print('web', 'signed in with Bearer abcdefghijklmnopqrstuvwxyz012345', 'stderr');
    docker.print('web', '{"level":50,"msg":"boom"}');
    docker.print('web', 'TypeError: x is not a function', 'stderr');
    await look();
    const [secret, bearer, json, thrown] = lines();
    expect(secret!.body).not.toContain(SECRET);
    expect(bearer!.body).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(bearer!.severity_number).toBe(0);
    expect(json!.severity_number).toBe(17);
    expect(thrown!.severity_number).toBe(17);
  });

  it('stores no part of a secret at the end of what a line may hold', async () => {
    const id = await goLive();
    const { hub } = onlyMachine();
    const send = (n: number, text: string) =>
      hub.postProductionOutput({
        ...{ instanceId: id, service: 'web', cut: false },
        lines: [{ at: `2026-12-01T00:00:00.00000000${n}Z`, stream: 'stdout', text }],
      });
    const limit = 16 * 1024;
    await send(1, 'x'.repeat(limit - SECRET.length) + SECRET);
    await send(2, 'x'.repeat(limit - SECRET.length + 1) + SECRET);
    const [whole, tooLong] = lines();
    expect(whole!.body).toMatch(/x\*\*\*$/);
    expect(tooLong!.body).toBe('(A line longer than 16 KB was left out.)');
  });

  it('cuts kept logs at the end of a line, so that no half secret stays', () => {
    const text = `${'a'.repeat(50)} ${SECRET}\n${'b'.repeat(90)}\n`;
    for (let max = 1; max <= text.length; max++) {
      const kept = lastWholeLines(text, max);
      expect(text.endsWith(kept)).toBe(true);
      expect(kept === text || !kept.includes(SECRET.slice(-3))).toBe(true);
    }
    expect(lastWholeLines(text, 91)).toBe(`${'b'.repeat(90)}\n`);
  });

  it('masks what the running version was given after the setting was changed or deleted', async () => {
    let settings = { env: { TOKEN: SECRET } as Record<string, string>, redactValues: [SECRET] };
    newHub({ secrets: () => settings });
    const id = await goLive();
    observe();
    settings = { env: {}, redactValues: [] };
    onlyMachine().docker.print('web', `token is ${SECRET}`);
    await look();
    settings = { env: { TOKEN: 'another-secret' }, redactValues: ['another-secret'] };
    onlyMachine().docker.print('web', `still ${SECRET}`);
    await look();
    expect(lines().map((l) => l.body)).toEqual(['token is ***', 'still ***']);

    // Kept logs, and a version started again without a build, go by the same values.
    const { docker } = onlyMachine();
    docker.logOutput = () => `crashed with ${SECRET}`;
    docker.crashing.add('web');
    docker.end(docker.service('web'));
    for (let n = 0; n < 8; n++) {
      advance(2 * MINUTE);
      await hostsWork();
    }
    expect(getInstance(id)!.logs).toContain('crashed with ***');
    stopProductionInstance(id);
    await hostsWork();
    await hostsWork();
    const again = started({ restart: {} });
    expect(loadRedactionValues(again)).toContain(SECRET);
    // Only encrypted.
    const row = getOrgsDb().prepare('SELECT * FROM production_instances WHERE id = ?').get(again);
    expect(JSON.stringify(row)).not.toContain(SECRET);
  });

  it('masks the variables of a version from before its secrets were kept', async () => {
    let settings = { env: { TOKEN: SECRET } as Record<string, string>, redactValues: [SECRET] };
    newHub({ secrets: () => settings });
    await goLive();
    getOrgsDb().prepare('UPDATE production_instances SET redaction_ciphertext = NULL').run();
    settings = { env: {}, redactValues: [] };
    observe();
    onlyMachine().docker.print('web', `token is ${SECRET}`);
    await look();
    expect(lines()[0]!.body).toBe('token is ***');
  });

  it('keeps no line while the secrets to mask cannot be read, and takes it later', async () => {
    await goLive();
    const db = getOrgsDb();
    const kept = db.prepare('SELECT redaction_ciphertext FROM production_instances').pluck().get();
    const store = (value: unknown) =>
      db.prepare('UPDATE production_instances SET redaction_ciphertext = ?').run(value);
    store('v1:not:readable');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    observe();
    onlyMachine().docker.print('web', `token is ${SECRET}`);
    await expect(look()).rejects.toThrow('503');
    expect(lines()).toEqual([]);
    store(kept);
    await look();
    expect(lines()).toHaveLength(1);
  });

  it('takes a line once the log store has room, and stores none twice', async () => {
    await goLive();
    observe();
    await look();
    const pressed = vi.spyOn(checkpoint, 'isWalUnderPressureLabel').mockReturnValue(true);
    onlyMachine().docker.print('web', 'one');
    await look();
    expect(lines()).toEqual([]);
    pressed.mockRestore();
    await look();
    await look();
    expect(lines().map((l) => l.body)).toEqual(['one']);
  });

  it.each([
    ['the lines', 'BEFORE INSERT ON log_records'],
    ['where it got to', 'BEFORE UPDATE ON production_log_cursors'],
  ])('loses and repeats no line when writing %s fails', async (_name, when) => {
    await goLive();
    observe();
    await look();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getLogsDb().exec(`CREATE TRIGGER broken ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    onlyMachine().docker.print('web', 'one');
    onlyMachine().docker.print('web', 'two');
    await expect(look()).rejects.toThrow('503');
    expect(lines()).toEqual([]);
    getLogsDb().exec('DROP TRIGGER broken');
    await look();
    expect(lines().map((l) => l.body)).toEqual(['one', 'two']);
  });

  it('has a line on disk before the host hears so, also when the Hub ends right then', async () => {
    await goLive();
    observe();
    const { docker, hub } = onlyMachine();
    docker.print('web', 'one');
    await createProductionObserver({ docker, transport: hub }).round();
    // What was only in memory is gone, and so is what the agent remembered.
    resetLogWriteQueueForTests();
    closeLogsDb();
    initLogsDb(dir);
    newHub();
    observe();
    docker.print('web', 'two');
    await look();
    expect(lines().map((l) => l.body)).toEqual(['one', 'two']);
  });

  it('says that output is missing when there was too much of it', async () => {
    await goLive();
    observe();
    for (let i = 0; i < 2100; i++) onlyMachine().docker.print('web', `line ${i}`);
    await look();
    flushLogWriteQueue();
    const all = queryLogRecords({ projectId: project.id, text: 'missing' }).records;
    expect(all[0]!.body).toMatch(/^Some output of web before this line is missing/);
  });

  it('is taken from the host the app is on, and only from a production host', async () => {
    const id = await goLive();
    const { hub } = onlyMachine();
    const line = { at: '2026-12-01T00:00:00.000000001Z', stream: 'stdout' as const, text: 'x' };
    const batch = { instanceId: id, service: 'web', lines: [line], cut: false };
    expect(supervisor.recordAppOutput('i-another', batch)).toBe(line.at);
    flushLogWriteQueue();
    expect(lines()).toEqual([]);
    const { token } = await registerAgent(hubUrl, 'fleet', 'shared', undefined, []);
    await expect(httpTransport(hubUrl, token).postProductionOutput(batch)).rejects.toThrow('403');
    await expect(httpTransport(hubUrl, token).postProductionUsage([])).rejects.toThrow('403');
    await expect(hub.postProductionOutput({ nope: 1 } as never)).rejects.toThrow('400');
    await expect(hub.postProductionUsage('nope' as never)).rejects.toThrow('400');
  });

  it('counts uptime, restarts and use of the version visitors get', async () => {
    const id = await goLive();
    observe();
    await look();
    const health = () => readProductionHealth(project.id, clock);
    expect(health()).toMatchObject({
      ...{ state: 'live', commit: getInstance(id)!.commitSha, day: { uptime: 1, restarts: 0 } },
      size: { name: 'small', cpus: 0.5, memoryMib: 1024, diskGib: 10 },
      now: { cpus: 0.25, memoryMib: 200, diskMib: expect.any(Number) },
    });
    const { docker } = onlyMachine();
    const minutes = async (n: number) => {
      for (let i = 0; i < n; i++) {
        advance(MINUTE);
        await hostsWork();
      }
    };
    await minutes(8);
    docker.end(docker.service('web'));
    advance(MINUTE);
    await hostsWork();
    expect(health().day.restarts).toBe(1);
    await minutes(1);
    const day = health().day;
    expect(day.uptime).toBeGreaterThan(0.7);
    expect(day.uptime).toBeLessThan(1);
    expect(health().history.some((p) => !p.up)).toBe(true);
    // Its host has measured nothing since.
    expect(health().now).toBeNull();
  });

  it('counts a restart also while another container of the app begins to count anew', async () => {
    const id = await goLive();
    const { docker } = onlyMachine();
    const restarts = () => readProductionHealth(project.id, clock).day.restarts;
    const ends = async (service: string) => {
      docker.end(docker.service(service));
      await hostsWork();
      advance(10_000);
      await hostsWork();
    };
    await ends('web');
    await ends('web');
    expect(restarts()).toBe(2);
    // Long enough for "web" to be stable, whose count ends in the same look that sees "db" end.
    advance(11 * MINUTE);
    docker.end(docker.service('db'));
    await hostsWork();
    expect(getInstance(id)!.restarts).toBe(1);
    expect(restarts()).toBe(3);
    // Nothing was reported while both happened.
    advance(11 * MINUTE);
    await onlyMachine().host.check();
    docker.end(docker.service('web'));
    await onlyMachine().host.check();
    await hostsWork();
    expect(restarts()).toBe(4);
  });

  it('counts the restarts of an agent that was started again from 0', async () => {
    const id = await goLive();
    const report = (since: number, total: number) =>
      supervisor.recordReport(getInstance(id)!.hostInstanceId!, {
        partial: [],
        apps: [
          {
            ...{ instanceId: id, status: 'running', detail: null, address: null },
            ...{ restarts: 0, restarted: { since, total } },
          },
        ],
      });
    const restarts = () => readProductionHealth(project.id, clock).day.restarts;
    report(1, 3);
    report(1, 3);
    expect(restarts()).toBe(3);
    report(2, 0);
    report(2, 4);
    expect(restarts()).toBe(7);
  });

  it('does not count time a person had it stopped, or before it was ever up', async () => {
    const id = started();
    await runnerBuilds();
    advance(MINUTE);
    await supervisor.tick();
    expect(readProductionHealth(project.id, clock).day.uptime).toBeNull();
    await machinesCome();
    await hostsWork();
    await hostsWork();
    expect(readProductionHealth(project.id, clock).day.uptime).toBe(1);
    stopProductionInstance(id);
    for (let i = 0; i < 5; i++) {
      advance(MINUTE);
      await hostsWork();
    }
    expect(readProductionHealth(project.id, clock)).toMatchObject({
      ...{ state: 'stopped', now: null, day: { uptime: 1 } },
    });
  });

  it('takes use that arrives while the app first starts for no sign that it was up', async () => {
    answers = false;
    started();
    await runnerBuilds();
    await machinesCome();
    await hostsWork();
    observe();
    await look();
    expect(readProductionHealth(project.id, clock)).toMatchObject({
      ...{ state: 'starting', now: { cpus: 0.25 }, day: { uptime: null } },
    });
    for (let i = 0; i < 3; i++) {
      advance(10_000);
      await hostsWork();
    }
    advance(MINUTE);
    answers = true;
    await hostsWork();
    await hostsWork();
    const health = readProductionHealth(project.id, clock);
    expect(health).toMatchObject({ state: 'live', day: { uptime: 1 } });
    expect(health.history.every((p) => p.up)).toBe(true);
  });

  it('keeps a week, and nothing of a deleted project', async () => {
    await goLive();
    observe();
    await look();
    const db = getOrgsDb();
    const count = () => db.prepare('SELECT COUNT(*) FROM production_minutes').pluck().get();
    const weekOld = clock / MINUTE - 7 * 24 * 60;
    db.prepare(
      'INSERT INTO production_minutes (org_id, project_id, minute, up) VALUES (?, ?, ?, 0)',
    ).run(getActiveOrgId(), project.id, weekOld);
    expect(count()).toBe(2);
    await supervisor.tick();
    expect(count()).toBe(1);
    removeProductionEnvironment(project.id);
    expect(count()).toBe(0);
    expect(lastFiguresAt(getActiveOrgId(), project.id)).toBeNull();
  });
});
