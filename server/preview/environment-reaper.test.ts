import '../test/setup.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDbHandle, type DbHandle } from '../db.js';
import type { LocalEnvironmentDocker } from './pr-environment-runner.js';
import { createLocalEnvironmentRunner, listEnvironmentCheckouts } from './pr-environment-runner.js';
import type { DockerRunFn } from './docker-run.js';
import {
  createQaEnvironmentService,
  type QaEnvironmentPlan,
  type QaEnvironmentStartInput,
} from '../finalize/qa-environment.js';
import { createQaEnvironmentSlots } from '../finalize/qa-environment-slots.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { claimRunnerJob, enqueueRunnerJob, getRunnerJobStatus } from '../finalize/runner-queue.js';
import type { JobContainerOptions } from '../finalize/runner-exec-args.js';
import type { OrgDatabase } from '../org-databases.js';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import type { Project } from '../types.js';
import { listEnvironmentCleanups } from './environment-cleanup-log.js';
import { ENVIRONMENT_REAPER_GRACE_MS, createEnvironmentReaper } from './environment-reaper.js';

const never = new Promise<never>(() => {});
const HUB = 'hub-a';
const SHA = 'a'.repeat(40);
const PLAN: QaEnvironmentPlan = {
  spec: {
    composeProject: 'qa-x',
    composeFile: 'compose.yml',
    service: 'web',
    port: 80,
    health: '/',
    steps: [],
    verifyTeardown: true,
  },
  env: {},
};

type Labels = Record<string, string>;
type Step = 'checkout' | 'boot' | 'qa' | 'teardown';

/** A docker daemon and a checkout directory that outlive the Hub processes using them. */
function dockerHost(root: string) {
  const host = {
    containers: new Map<string, { labels: Labels; running: boolean; lifetime?: number }>(),
    volumes: new Map<string, Labels>(),
    /** The Hub process hangs, as if killed, once it gets here. */
    diesAt: null as Step | null,
    /** Every docker command fails. */
    down: false,
    /** Removals fail for these containers. */
    stuck: new Set<string>(),
    removals: [] as string[],
    run: null as unknown as DockerRunFn,
    docker: null as unknown as LocalEnvironmentDocker,
    prepareCheckout: async ({ destDir }: { destDir?: string }) => {
      mkdirSync(destDir!, { recursive: true });
      if (host.diesAt === 'checkout') await never;
      return { worktreePath: destDir!, resolvedRef: SHA };
    },
    leftovers: () => [
      ...host.containers.keys(),
      ...host.volumes.keys(),
      ...(existsSync(root) ? readdirSync(root).filter((n) => !n.startsWith('.')) : []),
      ...(existsSync(path.join(root, '.owners')) ? readdirSync(path.join(root, '.owners')) : []),
    ],
  };
  const check = () => {
    if (host.down) throw new Error('Cannot connect to the Docker daemon');
  };
  host.run = async (argv) => {
    if (host.down) return { ok: false, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
    const isVolume = argv[1] === 'volume';
    const rows = isVolume
      ? [...host.volumes].map(([name, labels]) => ({ name, labels }))
      : [...host.containers]
          .filter(([, c]) => 'agent-hub.prenv.key' in c.labels)
          .map(([name, c]) => ({ name, labels: c.labels }));
    const stdout = rows
      .map(({ name, labels }) =>
        argv
          .at(-1)!
          .replace(/\{\{json \.Names?\}\}/, JSON.stringify(name))
          .replace(/\{\{json \(\.Label "([^"]+)"\)\}\}/g, (_m, l: string) =>
            JSON.stringify(labels[l] ?? ''),
          ),
      )
      .join('\n');
    return { ok: true, stdout, stderr: '' };
  };
  host.docker = {
    startContainer: async () => {},
    async start(opts: JobContainerOptions) {
      check();
      if (opts.graphVolumeLabels) {
        host.volumes.set(`${opts.containerName}-graph`, opts.graphVolumeLabels);
      }
      host.containers.set(opts.containerName, {
        labels: opts.labels ?? {},
        running: true,
        lifetime: opts.maxLifetimeSeconds,
      });
    },
    async execStep(_name, run, _env, onLog) {
      if (host.diesAt === 'boot') await never;
      if (run.startsWith('curl')) onLog('stdout', '200');
      return 0;
    },
    async isRunning(name) {
      check();
      return host.containers.get(name)?.running ?? null;
    },
    hostPort: async () => 40_001,
    hasFile: async () => true,
    async stopContainer(name) {
      check();
      if (host.stuck.has(name)) return;
      if (host.containers.delete(name)) host.removals.push(name);
      if (host.diesAt === 'teardown') await never;
      host.volumes.delete(`${name}-graph`);
    },
    async volumeExists(name) {
      check();
      return host.volumes.has(name);
    },
    emptyDirAsRoot: async () => {},
  };
  return host;
}

let dir: string;
let root: string;
let clock: number;
let orgA: DbHandle;
let orgB: DbHandle;
let host: ReturnType<typeof dockerHost>;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ah-env-reaper-'));
  root = path.join(dir, 'checkouts');
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  for (const name of ['a', 'b']) mkdirSync(path.join(dir, name));
  orgA = openDbHandle(path.join(dir, 'a'));
  orgB = openDbHandle(path.join(dir, 'b'));
  for (const { db } of [orgA, orgB]) db.pragma('foreign_keys = OFF');
  clock = 1_800_000_000_000;
  host = dockerHost(root);
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

const orgsNow = (): OrgDatabase[] => [
  { orgId: 'a', handle: orgA, error: null },
  { orgId: 'b', handle: orgB, error: null },
];

/** One Hub process: its own runner, services and sweep on the shared host. */
function hubProcess(opts: { hubId?: string; orgs?: () => OrgDatabase[]; root?: string } = {}) {
  const runner = createLocalEnvironmentRunner({
    docker: host.docker,
    prepareCheckout: host.prepareCheckout as never,
    root: opts.root ?? root,
    image: 'runner:img',
    env: {},
    healthPollMs: 1,
    containerCheckRetryMs: 1,
    hubId: () => opts.hubId ?? HUB,
    now: () => clock,
  });
  const qa = (org: DbHandle, orgId: string) =>
    createQaEnvironmentService({
      store: createQaEnvironmentStore(org.db),
      runner: () => runner,
      resolvers: { preview: async () => PLAN },
      orgId,
      slots: createQaEnvironmentSlots({ live: () => [] }),
      now: () => clock,
      pollMs: 1,
      launchSettleMs: 5,
      log: () => {},
    });
  const scale = vi.fn();
  const reaper = createEnvironmentReaper({
    hubId: () => opts.hubId ?? HUB,
    orgs: opts.orgs ?? orgsNow,
    run: host.run,
    teardown: (ref) => runner.teardown(ref),
    // Another process's starts are not this one's.
    starting: () => false,
    checkouts: () => listEnvironmentCheckouts(opts.root ?? root),
    scale,
    now: () => clock,
    log: () => {},
  });
  return { runner, qa, scale, sweep: () => reaper.sweep(), reaper };
}

function finalizeRun(org: DbHandle, id = 'run-1') {
  org.db
    .prepare(
      `INSERT INTO finalize_runs (id, session_id, project_id, card_id, branch, head_sha,
         idempotency_key, status, trigger_source, triggered_by_user_id, author_name,
         author_email, started_at)
       VALUES (?, 's1', 'p1', 'c1', 'b', 'sha', ?, 'running', 'manual', 'u', 'n', 'e', 1)`,
    )
    .run(id, id);
}

const input = (over: Partial<QaEnvironmentStartInput> = {}): QaEnvironmentStartInput => ({
  runId: 'run-1',
  sessionId: null,
  project: { id: 'p1' } as Project,
  environment: 'preview',
  sourcePath: '/ws',
  headSha: SHA,
  qaTimeoutMinutes: 30,
  ...over,
});

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true));

/** Start a QA environment and kill its Hub at `step`. Returns the environment id. */
async function killedAt(step: Step, org = orgA, orgId = 'a'): Promise<string> {
  finalizeRun(org);
  const svc = hubProcess().qa(org, orgId);
  if (step !== 'qa') host.diesAt = step;
  const { id } = await svc.start(input());
  if (step === 'checkout') {
    await until(() => existsSync(path.join(root, `qa-${id}`)));
  } else {
    await until(() => host.containers.size === 1);
  }
  if (step === 'qa' || step === 'teardown') {
    await svc.waitUntilSettled(id);
  }
  if (step === 'teardown') {
    void svc.stop(id);
    await until(() => host.containers.size === 0);
  }
  host.diesAt = null;
  return id;
}

const STEPS: Step[] = ['checkout', 'boot', 'qa', 'teardown'];

describe('a Hub killed while a QA environment exists', () => {
  it.each(STEPS)('during %s: nothing is left after it restarts', async (step) => {
    const id = await killedAt(step);
    expect(host.leftovers()).not.toEqual([]);

    const next = hubProcess();
    clock += 60_000;
    await next.qa(orgA, 'a').reconcile();
    await next.sweep();
    expect(host.leftovers()).toEqual([]);
    expect(createQaEnvironmentStore(orgA.db).get(id)).toMatchObject({
      stopReason: step === 'teardown' ? 'qa_finished' : 'hub_restarted',
      cleanup: 'done',
    });
  });

  it.each(STEPS)('during %s: the sweep alone is enough when the record is lost', async (step) => {
    const id = await killedAt(step);
    orgA.db.exec('DELETE FROM finalize_qa_environments');
    const next = hubProcess();
    clock += ENVIRONMENT_REAPER_GRACE_MS;
    expect((await next.sweep()).local.removed).toEqual([`qa-${id}`]);
    expect(host.leftovers()).toEqual([]);
    expect(listEnvironmentCleanups()).toMatchObject([
      { kind: 'local', ref: `qa-${id}`, orgId: 'a', outcome: 'removed', lastAt: clock },
    ]);
  });

  it('before the start: the row ends with nothing to remove', async () => {
    finalizeRun(orgA);
    const store = createQaEnvironmentStore(orgA.db);
    store.insert({
      id: 'e1',
      runId: 'run-1',
      sessionId: null,
      projectId: 'p1',
      orgId: 'a',
      headSha: SHA,
      attempt: 1,
      source: 'preview',
      runnerKind: 'local',
      runnerRef: 'qa-e1',
      waitingReason: null,
      createdAt: clock,
      deadlineAt: clock + 1e9,
    });
    const next = hubProcess();
    await next.qa(orgA, 'a').reconcile();
    await next.sweep();
    expect(store.get('e1')).toMatchObject({ status: 'stopped', cleanup: 'done' });
    expect(host.leftovers()).toEqual([]);
  });

  it('and never started again: the container still has a time limit of its own', async () => {
    await killedAt('qa');
    const [container] = host.containers.values();
    // Three hours at most for this config, plus the margin.
    expect(container!.lifetime).toBeGreaterThan(30 * 60);
    expect(container!.lifetime).toBeLessThan(4 * 60 * 60);
  });
});

describe('what the sweep leaves alone', () => {
  it('an environment that is booting or in use', async () => {
    finalizeRun(orgA);
    const hub = hubProcess();
    const svc = hub.qa(orgA, 'a');
    host.diesAt = 'boot';
    const booting = await svc.start(input());
    await until(() => host.containers.size === 1);
    host.diesAt = null;
    const used = await svc.start(input({ attempt: 2 }));
    await svc.waitUntilSettled(used.id);
    clock += 60 * 60_000;
    expect((await hub.sweep()).local).toMatchObject({ removed: [], failed: [], kept: [] });
    expect(svc.get(booting.id)?.cleanup).toBe('none');
    expect(host.containers.size).toBe(2);
  });

  it('an environment that starts while the sweep is listing', async () => {
    finalizeRun(orgA);
    const hub = hubProcess();
    const svc = hub.qa(orgA, 'a');
    const list = host.run;
    host.run = async (argv) => {
      const { id } = await svc.start(input({ attempt: host.containers.size + 1 }));
      await svc.waitUntilSettled(id);
      return list(argv);
    };
    const racing = createEnvironmentReaper({
      hubId: () => HUB,
      orgs: orgsNow,
      run: (argv) => host.run(argv),
      teardown: (ref) => hub.runner.teardown(ref),
      starting: () => false,
      checkouts: () => listEnvironmentCheckouts(root),
      scale: () => {},
      // Old enough that only the record protects it.
      now: () => clock + 60 * 60_000,
      log: () => {},
    });
    expect((await racing.sweep()).local.removed).toEqual([]);
    expect(host.containers.size).toBe(2);
  });

  it('a PR environment whose row does not name its ref yet', async () => {
    const hub = hubProcess();
    let ready!: () => void;
    const held = new Promise<void>((r) => (ready = r));
    const start = host.docker.start;
    host.docker.start = async (opts) => {
      await start(opts);
      await held;
    };
    const starting = hub.runner.start({
      key: 'pr-env-1',
      orgId: 'a',
      project: { id: 'p1' } as Project,
      label: 'pr-1',
      headSha: SHA,
      spec: PLAN.spec,
      env: {},
    });
    await until(() => host.containers.size === 1);
    clock += 10 * 60_000;
    // The process's own reaper, which knows what is being started.
    const reaper = createEnvironmentReaper({
      hubId: () => HUB,
      orgs: orgsNow,
      run: host.run,
      teardown: (ref) => hub.runner.teardown(ref),
      checkouts: () => listEnvironmentCheckouts(root),
      scale: () => {},
      now: () => clock,
      log: () => {},
    });
    expect((await reaper.sweep()).local.removed).toEqual([]);
    ready();
    await starting;
  });

  it('everything, when docker, the orgs or the checkouts cannot be read', async () => {
    await killedAt('qa');
    orgA.db.exec('DELETE FROM finalize_qa_environments');
    clock += ENVIRONMENT_REAPER_GRACE_MS;
    const before = host.leftovers();

    host.down = true;
    expect((await hubProcess().sweep()).local.skipped).toMatch(/Docker daemon/);
    host.down = false;
    const noOrgs = () => {
      throw new Error('orgs.db is locked');
    };
    expect((await hubProcess({ orgs: noOrgs }).sweep()).local.skipped).toMatch(/locked/);
    const broken = () => [
      { orgId: 'a', handle: null, error: 'disk I/O error' },
      { orgId: 'b', handle: orgB, error: null },
    ];
    expect((await hubProcess({ orgs: broken }).sweep()).local.removed).toEqual([]);
    // Its database should exist, since the environment was created there.
    const absent = () => [{ orgId: 'a', handle: null, error: null }];
    expect((await hubProcess({ orgs: absent }).sweep()).local.removed).toEqual([]);
    expect(host.leftovers()).toEqual(before);
  });

  it('another org’s broken database does not keep this org’s QA leftovers', async () => {
    const id = await killedAt('qa');
    orgA.db.exec('DELETE FROM finalize_qa_environments');
    clock += ENVIRONMENT_REAPER_GRACE_MS;
    const broken = () => [
      { orgId: 'a', handle: orgA, error: null },
      { orgId: 'b', handle: null, error: 'disk I/O error' },
    ];
    expect((await hubProcess({ orgs: broken }).sweep()).local.removed).toEqual([`qa-${id}`]);
  });

  it('another Hub’s environments on the same docker host', async () => {
    const otherRoot = path.join(dir, 'other-checkouts');
    const other = hubProcess({ hubId: 'hub-b', root: otherRoot });
    await other.runner.start({
      key: 'pr-env-other',
      orgId: 'a',
      project: { id: 'p1' } as Project,
      label: 'pr-1',
      headSha: SHA,
      spec: PLAN.spec,
      env: {},
    });
    clock += 60 * 60_000;
    // Even with a shared checkout directory.
    expect((await hubProcess({ root: otherRoot }).sweep()).local).toMatchObject({
      removed: [],
      kept: [],
    });
    expect(host.containers.size).toBe(1);
    expect((await hubProcess({ hubId: 'hub-b', root: otherRoot }).sweep()).local.removed).toEqual([
      'pr-env-other',
    ]);
    expect(host.containers.size).toBe(0);
  });

  it('resources from before the stamp, a fleet agent’s, and look-alikes', async () => {
    host.containers.set('prenv-old', { labels: { 'agent-hub.prenv.key': 'old' }, running: true });
    host.volumes.set('prenv-old-graph', {});
    host.volumes.set('prenv-lost-graph', {});
    host.volumes.set('someones-data', {});
    mkdirSync(path.join(root, 'old-checkout'), { recursive: true });
    host.containers.set('prenv-fleet', {
      labels: { 'agent-hub.prenv.key': 'fleet', 'agent-hub.prenv.agent-workspace': '/ws' },
      running: true,
    });
    // Our stamp on a container whose name its key does not give, and a key that
    // would leave the checkout directory.
    const stamp = { 'agent-hub.prenv.hub': HUB, 'agent-hub.prenv.created': '1' };
    host.containers.set('postgres', {
      labels: { ...stamp, 'agent-hub.prenv.key': 'x' },
      running: true,
    });
    host.containers.set('prenv-..-..-etc', {
      labels: { ...stamp, 'agent-hub.prenv.key': '../../etc' },
      running: true,
    });
    const before = host.leftovers();
    const { local } = await hubProcess().sweep();
    expect(local).toMatchObject({ removed: [], failed: [] });
    expect(local.kept.sort()).toEqual(['old-checkout', 'prenv-lost-graph', 'prenv-old']);
    expect(host.leftovers()).toEqual(before);
    expect(listEnvironmentCleanups().every((c) => c.outcome === 'kept')).toBe(true);
    // Someone removed them by hand: nothing to report any more.
    host.volumes.clear();
    host.containers.clear();
    rmSync(path.join(root, 'old-checkout'), { recursive: true });
    await hubProcess().sweep();
    expect(listEnvironmentCleanups()).toEqual([]);
  });
});

it('logs and retries a removal that fails', async () => {
  const id = await killedAt('qa');
  orgA.db.exec('DELETE FROM finalize_qa_environments');
  clock += ENVIRONMENT_REAPER_GRACE_MS;
  const hub = hubProcess();
  host.stuck.add(`prenv-qa-${id}`);
  expect((await hub.sweep()).local.failed).toEqual([`qa-${id}`]);
  expect(listEnvironmentCleanups()).toMatchObject([
    { outcome: 'failed', detail: expect.stringContaining(`container prenv-qa-${id}`), attempts: 1 },
  ]);
  host.stuck.clear();
  expect((await hub.sweep()).local.removed).toEqual([`qa-${id}`]);
  expect(listEnvironmentCleanups()).toMatchObject([{ outcome: 'removed', attempts: 2 }]);
});

describe('PR environments', () => {
  const prRow = (org: DbHandle, over: Record<string, unknown>) =>
    org.db
      .prepare(
        `INSERT INTO pr_environments
           (id, project_id, source, pr_number, head_sha, status, runner_ref, cleanup_target,
            created_at, updated_at)
         VALUES (@id, 'p1', 'native', @pr, 'x', @status, @runner_ref, @cleanup_target, 1, 1)`,
      )
      .run({ pr: 1, runner_ref: null, cleanup_target: null, ...over });
  const start = (key: string) =>
    hubProcess().runner.start({
      key,
      // The org that was active, which need not be the owner's.
      orgId: 'a',
      project: { id: 'p1' } as Project,
      label: 'pr-1',
      headSha: SHA,
      spec: PLAN.spec,
      env: {},
    });

  it('keeps live ones of any org, and removes closed, superseded and forgotten ones', async () => {
    for (const key of ['live', 'closed', 'superseded', 'forgotten']) await start(key);
    prRow(orgB, { id: 'e1', pr: 1, status: 'ready', runner_ref: 'live' });
    prRow(orgA, { id: 'e2', pr: 2, status: 'stopped', runner_ref: 'closed' });
    prRow(orgA, {
      id: 'e3',
      pr: 3,
      status: 'building',
      runner_ref: 'newer',
      cleanup_target: JSON.stringify({ runnerRef: 'superseded' }),
    });
    clock += ENVIRONMENT_REAPER_GRACE_MS;
    const { local } = await hubProcess().sweep();
    expect(local.removed.sort()).toEqual(['closed', 'forgotten', 'superseded']);
    expect([...host.containers.keys()]).toEqual(['prenv-live']);
  });

  it('a stale live row in an org nobody opened stops protecting it past its time limit', async () => {
    await start('stale');
    prRow(orgB, { id: 'e1', status: 'ready', runner_ref: 'stale' });
    const { lifetime } = [...host.containers.values()][0]!;
    // Its own limit ended the container; the Hub restarted and only org a is used.
    clock += lifetime! * 1000 - 1;
    host.containers.get('prenv-stale')!.running = false;
    expect((await hubProcess().sweep()).local.removed).toEqual([]);
    clock += 1;
    expect((await hubProcess().sweep()).local.removed).toEqual(['stale']);
    expect(host.leftovers()).toEqual([]);
    expect(listEnvironmentCleanups()).toMatchObject([{ reason: 'it is past its time limit' }]);
  });

  it('the same for its checkout alone, and for a fleet job', async () => {
    await start('stale');
    host.containers.clear();
    host.volumes.clear();
    prRow(orgB, { id: 'e1', pr: 1, status: 'ready', runner_ref: 'stale' });
    prRow(orgB, { id: 'e2', pr: 2, status: 'building', runner_ref: 'job' });
    prRow(orgB, { id: 'e3', pr: 3, status: 'queued', runner_ref: 'waiting' });
    for (const id of ['job', 'waiting']) {
      enqueueRunnerJob({
        id,
        orgId: 'b',
        projectId: 'p1',
        runId: `prenv-${id}`,
        jobId: 'x',
        matrixKey: 'environment',
        image: 'i',
        specJson: JSON.stringify({ environment: { maxLifetimeMs: 60 * 60_000 } }),
        kind: 'environment',
        now: clock,
      });
      if (id === 'job') claimRunnerJob({ agentId: 'a1', leaseMs: 1e12, now: clock });
    }
    clock += 71 * 60_000;
    expect((await hubProcess().sweep()).jobs.removed).toEqual(['job']);
    clock += 40 * 24 * 60 * 60_000;
    const { local, jobs } = await hubProcess().sweep();
    expect([local.removed, jobs.removed]).toEqual([['stale'], []]);
  });

  it('cancels fleet jobs without a live owner, past the grace, and lets the fleet shrink', async () => {
    const job = (id: string, runId: string) =>
      enqueueRunnerJob({
        id,
        orgId: 'b',
        projectId: 'p1',
        runId,
        jobId: 'x',
        matrixKey: 'environment',
        image: 'i',
        specJson: '{}',
        kind: id === 'ci' ? 'job' : 'environment',
        now: clock,
      });
    job('live', 'prenv-e1-aaaaaaaa');
    job('gone', 'prenv-e2-aaaaaaaa');
    job('qa', 'prenv-qa-zzz');
    job('ci', 'run-9');
    prRow(orgB, { id: 'e1', status: 'ready', runner_ref: 'live' });
    for (let i = 0; i < 4; i++) claimRunnerJob({ agentId: `a${i}`, leaseMs: 1e9, now: clock });
    const hub = hubProcess();
    expect((await hub.sweep()).jobs.removed).toEqual([]);
    clock += ENVIRONMENT_REAPER_GRACE_MS;
    const orgBDown = () => [
      { orgId: 'a', handle: orgA, error: null },
      { orgId: 'b', handle: null, error: 'locked' },
    ];
    expect((await hubProcess({ orgs: orgBDown }).sweep()).jobs.removed).toEqual([]);
    expect(hub.scale).not.toHaveBeenCalled();
    expect((await hub.sweep()).jobs.removed.sort()).toEqual(['gone', 'qa']);
    expect(hub.scale).toHaveBeenCalledTimes(1);
    expect(getRunnerJobStatus('gone')).toMatchObject({ state: 'cancelled' });
    for (const id of ['live', 'ci']) expect(getRunnerJobStatus(id)?.state).toBe('claimed');
  });
});
