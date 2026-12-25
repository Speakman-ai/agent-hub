import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EnvironmentRunnerStatus,
  EnvironmentStartRequest,
  EnvironmentTeardownResult,
  ManagedEnvironmentRunner,
} from '../preview/pr-environment-runner.js';
import type { Project } from '../types.js';
import {
  FINALIZE_QA_ENVIRONMENTS_SCHEMA,
  migrateFinalizeQaEnvironmentsColumns,
} from './qa-environment-schema.js';
import {
  createQaEnvironmentSlots,
  resolveQaEnvironmentLimits,
  type QaEnvironmentLimits,
} from './qa-environment-slots.js';
import { createQaEnvironmentStore } from './qa-environment-store.js';
import {
  QA_ENVIRONMENT_QUEUE_TIMEOUT_MS,
  QaEnvironmentConfigError,
  QaEnvironmentOwnerGoneError,
  cleanupBackoffMs,
  createQaEnvironmentService,
  qaEnvironmentDeadline,
  type QaEnvironmentPlan,
  type QaEnvironmentServiceDeps,
  type QaEnvironmentStartInput,
} from './qa-environment.js';
import { DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS } from './runner-environment.js';

const SHA = 'a'.repeat(40);
const SHA_2 = 'b'.repeat(40);
const MIN = 60_000;
const UPSTREAM = { host: '10.0.0.4', port: 32111 };

const PLAN: QaEnvironmentPlan = {
  spec: {
    composeProject: 'qa-x',
    composeFile: 'compose.yml',
    service: 'web',
    port: 80,
    health: '/',
    healthTimeoutMs: 10 * MIN,
    steps: [{ name: 'seed', run: 'make seed' }],
  },
  env: { DB_PASSWORD: 'hunter2' },
};

/** An in-memory runner. `state` and `teardown` answer for every ref. */
function fakeRunner(kind: 'local' | 'remote' = 'remote') {
  const events: string[] = [];
  const f = {
    events,
    started: [] as EnvironmentStartRequest[],
    state: { state: 'starting', upstream: null, detail: null } as EnvironmentRunnerStatus,
    statusError: null as Error | null,
    startError: null as Error | null,
    /** Resolves to let `start` continue. */
    gate: null as Promise<void> | null,
    teardown: { confirmed: true, detail: null } as EnvironmentTeardownResult,
    teardownError: null as Error | null,
    log: [] as string[],
    onStart: () => {},
    runner: null as unknown as ManagedEnvironmentRunner,
  };
  f.runner = {
    kind,
    allocateRef: (key) => `ref-${key}`,
    async start(req) {
      f.onStart();
      events.push('start');
      f.started.push(req);
      if (f.gate) await f.gate;
      if (req.signal?.aborted) throw new Error('aborted');
      if (f.startError) throw f.startError;
      events.push('created');
      return req.ref!;
    },
    async status() {
      if (f.statusError) throw f.statusError;
      return f.state;
    },
    stop: vi.fn(async () => {}),
    async readLogs(_ref, cursor) {
      const lines = f.log.slice(cursor + 1);
      return { lines, cursor: cursor + lines.length };
    },
    async captureContainerLogs() {
      events.push('capture');
      return ['web | GET / 200'];
    },
    async teardown() {
      events.push('teardown');
      if (f.teardownError) throw f.teardownError;
      return f.teardown;
    },
  };
  return f;
}

let db: Database.Database;
let clock: number;
let limits: QaEnvironmentLimits;

beforeEach(() => {
  clock = 1_000_000;
  limits = { perProject: 5, perHub: 20, waitMs: 30 * 60_000 };
  db = new Database(':memory:');
  db.exec(FINALIZE_QA_ENVIRONMENTS_SCHEMA);
  db.exec(`
    CREATE TABLE finalize_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, ended_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, deleted_at TEXT);
    INSERT INTO finalize_runs (id, status) VALUES ('run-1', 'running');
    INSERT INTO sessions (id) VALUES ('s1');
  `);
});

function service(f: ReturnType<typeof fakeRunner>, over: Partial<QaEnvironmentServiceDeps> = {}) {
  const store = createQaEnvironmentStore(db);
  return createQaEnvironmentService({
    store,
    slots: createQaEnvironmentSlots({
      live: () => store.listSlotHolders(clock).map((projectId) => ({ orgId: 'org-1', projectId })),
      limits: () => limits,
    }),
    runner: () => f.runner,
    resolvers: { preview: async () => PLAN },
    orgId: 'org-1',
    now: () => clock,
    pollMs: 1,
    launchSettleMs: 20,
    log: () => {},
    ...over,
  });
}

const input = (over: Partial<QaEnvironmentStartInput> = {}): QaEnvironmentStartInput => ({
  runId: 'run-1',
  sessionId: 's1',
  project: { id: 'p1' } as Project,
  environment: 'preview',
  sourcePath: '/ws/session-1',
  headSha: SHA,
  qaTimeoutMinutes: 30,
  ...over,
});

const setState = (f: ReturnType<typeof fakeRunner>, s: Partial<EnvironmentRunnerStatus>) => {
  f.state = { state: 'starting', upstream: null, detail: null, ...s };
};

async function ready(f: ReturnType<typeof fakeRunner>, svc: ReturnType<typeof service>) {
  setState(f, { state: 'ready', upstream: UPSTREAM });
  const { id } = await svc.start(input());
  return svc.waitUntilSettled(id);
}

describe('starting', () => {
  it('records the row, runner ref and deadline before the runner is asked for anything', async () => {
    const f = fakeRunner();
    let atStart: unknown;
    f.onStart = () => {
      atStart = db.prepare('SELECT * FROM finalize_qa_environments').get();
    };
    const env = await service(f).start(input());
    expect(atStart).toMatchObject({
      id: env.id,
      run_id: 'run-1',
      head_sha: SHA,
      runner_kind: 'remote',
      runner_ref: `ref-qa-${env.id}`,
      status: 'pending',
      cleanup: 'none',
      deadline_at: env.deadlineAt,
    });
    expect(f.started[0]).toMatchObject({
      ref: env.runnerRef,
      sourcePath: '/ws/session-1',
      headSha: SHA,
      label: `qa-${SHA.slice(0, 12)}`,
      runnerClass: 'default',
    });
  });

  it('never stores resolved secrets on the row', async () => {
    const f = fakeRunner();
    await service(f).start(input());
    expect(f.started[0].env).toEqual({ DB_PASSWORD: 'hunter2' });
    const row = db.prepare('SELECT * FROM finalize_qa_environments').get();
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });

  it('allows for queueing, every build phase, the health wait and the QA run', () => {
    const deadline = qaEnvironmentDeadline({ now: 0, spec: PLAN.spec, qaTimeoutMinutes: 45 });
    // build, up and one seed step
    const phases = 3 * DEFAULT_ENVIRONMENT_PHASE_DEADLINE_MS;
    expect(deadline).toBeGreaterThan(
      QA_ENVIRONMENT_QUEUE_TIMEOUT_MS + phases + 10 * MIN + 45 * MIN,
    );
  });

  it('is one environment per run, commit and attempt', async () => {
    const f = fakeRunner();
    const svc = service(f);
    const [a, b] = await Promise.all([svc.start(input()), svc.start(input())]);
    expect(b.id).toBe(a.id);
    expect((await svc.start(input())).id).toBe(a.id);
    expect((await svc.start(input({ headSha: SHA_2 }))).id).not.toBe(a.id);
    expect((await svc.start(input({ attempt: 2 }))).id).not.toBe(a.id);
    expect(f.started).toHaveLength(3);
  });

  it('starts nothing when the run ended while the config was being read', async () => {
    const f = fakeRunner();
    const svc = service(f, {
      resolvers: {
        preview: async () => {
          db.exec("UPDATE finalize_runs SET status = 'cancelled', ended_at = 1");
          return PLAN;
        },
      },
    });
    await expect(svc.start(input())).rejects.toBeInstanceOf(QaEnvironmentOwnerGoneError);
    expect(f.started).toHaveLength(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM finalize_qa_environments').get()).toEqual({
      n: 0,
    });
  });

  it('refuses a config kind nobody resolves, and an abbreviated SHA', async () => {
    const svc = service(fakeRunner());
    await expect(svc.start(input({ environment: 'dev_server' }))).rejects.toThrow(/dev_server/);
    await expect(svc.start(input({ headSha: 'abc123' }))).rejects.toThrow(/full commit SHA/);
  });
});

describe('outcomes', () => {
  it('goes pending, starting, ready, and only then has an upstream', async () => {
    const f = fakeRunner();
    const svc = service(f);
    setState(f, { state: 'pending' });
    const { id } = await svc.start(input());
    expect(await svc.status(id)).toMatchObject({ status: 'pending' });
    setState(f, { state: 'starting' });
    expect(await svc.status(id)).toMatchObject({ status: 'starting' });
    expect(svc.upstream(id)).toBeNull();
    setState(f, { state: 'ready', upstream: UPSTREAM });
    expect(await svc.waitUntilSettled(id)).toMatchObject({ status: 'ready', cleanup: 'none' });
    expect(svc.upstream(id)).toEqual(UPSTREAM);
  });

  it('failed: an app that does not come up, with its log, torn down without being asked', async () => {
    const f = fakeRunner();
    const svc = service(f);
    f.log = ['==> compose up', 'web | Error: missing column "foo"'];
    setState(f, { state: 'failed', detail: 'web:80/ did not become healthy within 600s' });
    const { id } = await svc.start(input());
    const env = await svc.waitUntilSettled(id);
    expect(env).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('did not become healthy'),
      stopReason: 'boot_failed',
    });
    expect(svc.logs(id, { tail: 1 })).toEqual(['web | Error: missing column "foo"']);
    await vi.waitFor(() => expect(svc.get(id)?.cleanup).toBe('done'));
    expect(svc.get(id)?.status).toBe('failed');
  });

  it('failed: a config error, with nothing started and nothing owed', async () => {
    const f = fakeRunner();
    const svc = service(f, {
      resolvers: {
        preview: async () => {
          throw new QaEnvironmentConfigError('deploy.yaml is not valid YAML');
        },
      },
    });
    expect(await svc.start(input())).toMatchObject({
      status: 'failed',
      detail: 'deploy.yaml is not valid YAML',
      cleanup: 'done',
    });
    expect(f.events).toEqual([]);
  });

  it('lost: the config could not be read', async () => {
    const svc = service(fakeRunner(), {
      resolvers: {
        preview: async () => {
          throw new Error('git timed out');
        },
      },
    });
    expect(await svc.start(input())).toMatchObject({ status: 'lost', cleanup: 'done' });
  });

  it('lost: the runner could not start it', async () => {
    const f = fakeRunner();
    f.startError = new Error('no worktree store');
    const svc = service(f);
    const { id } = await svc.start(input());
    expect(await svc.waitUntilSettled(id)).toMatchObject({
      status: 'lost',
      detail: 'Could not start: no worktree store',
    });
    // Something may have been half created, so it is still torn down.
    await vi.waitFor(() => expect(svc.get(id)?.cleanup).toBe('done'));
    expect(f.events).toContain('teardown');
  });

  it.each<[string, Partial<EnvironmentRunnerStatus>, string[]]>([
    ['the runner died', { state: 'lost', detail: 'lease expired' }, []],
    ['the job was cancelled by someone else', { state: 'stopped' }, []],
    ['docker stopped answering', { state: 'failed', detail: 'exit 1', infrastructure: true }, []],
    [
      'the ready marker could not be written',
      { state: 'failed', detail: 'Could not record the environment as ready (exit 1).' },
      [],
    ],
    [
      'the host disk is full',
      { state: 'failed', detail: '"compose build" failed (exit 1).' },
      ['failed to copy: write /var/lib/docker/x: no space left on device'],
    ],
  ])('lost: %s', async (_name, state, log) => {
    const f = fakeRunner();
    f.log = log;
    setState(f, state);
    const svc = service(f);
    const { id } = await svc.start(input());
    expect(await svc.waitUntilSettled(id)).toMatchObject({
      status: 'lost',
      stopReason: 'infrastructure_lost',
    });
  });

  it('lost: no runner was free in time', async () => {
    const f = fakeRunner();
    setState(f, { state: 'pending' });
    const svc = service(f);
    const { id } = await svc.start(input());
    clock += QA_ENVIRONMENT_QUEUE_TIMEOUT_MS + 1;
    expect(await svc.waitUntilSettled(id)).toMatchObject({ status: 'lost' });
  });

  it('a ready environment whose runner dies becomes lost and loses its upstream', async () => {
    const f = fakeRunner();
    const svc = service(f);
    const env = await ready(f, svc);
    setState(f, { state: 'lost', detail: 'spot' });
    expect(await svc.status(env.id)).toMatchObject({ status: 'lost' });
    expect(svc.upstream(env.id)).toBeNull();
  });

  it('an unanswered status check changes nothing', async () => {
    const f = fakeRunner();
    const svc = service(f);
    const env = await ready(f, svc);
    f.statusError = new Error('Cannot connect to the Docker daemon');
    expect(await svc.status(env.id)).toMatchObject({ status: 'ready', cleanup: 'none' });
  });
});

describe('stopping', () => {
  it('saves the log and the container output before the teardown, and repeats safely', async () => {
    const f = fakeRunner();
    const svc = service(f);
    const env = await ready(f, svc);
    f.log = ['==> environment is healthy'];
    expect(await svc.stop(env.id)).toMatchObject({
      status: 'stopped',
      stopReason: 'qa_finished',
      cleanup: 'done',
      cleanedUpAt: clock,
    });
    expect(f.events.slice(-2)).toEqual(['capture', 'teardown']);
    expect(svc.logs(env.id)).toEqual(['==> environment is healthy', 'web | GET / 200']);
    await svc.stop(env.id);
    expect(f.events.filter((e) => e === 'teardown')).toHaveLength(1);
    expect(await svc.stop('nope')).toBeNull();
  });

  it('cancel during boot: the wait rejects and the teardown follows the start', async () => {
    const f = fakeRunner();
    let release!: () => void;
    f.gate = new Promise((r) => (release = r));
    const svc = service(f, { launchSettleMs: 5_000 });
    const { id } = await svc.start(input());
    const cancel = new AbortController();
    const waiting = svc.waitUntilSettled(id, { signal: cancel.signal });
    cancel.abort(new Error('run cancelled'));
    await expect(waiting).rejects.toThrow('run cancelled');

    const stopping = svc.stop(id, 'cancelled');
    expect(f.started[0].signal?.aborted).toBe(true);
    expect(f.events).toEqual(['start']);
    release();
    expect(await stopping).toMatchObject({
      status: 'stopped',
      stopReason: 'cancelled',
      cleanup: 'done',
    });
    expect(f.events).toEqual(['start', 'teardown']);
  });

  it('a start that outlasts the stop is torn down once it returns', async () => {
    const f = fakeRunner();
    let release!: () => void;
    f.gate = new Promise((r) => (release = r));
    const svc = service(f);
    const { id } = await svc.start(input());
    expect(await svc.stop(id, 'cancelled')).toMatchObject({
      cleanup: 'pending',
      cleanupError: 'the start is still in flight',
    });
    expect(f.events).not.toContain('teardown');
    release();
    await vi.waitFor(() => expect(svc.get(id)?.cleanup).toBe('done'));
  });

  it('an unconfirmed or failed teardown stays pending and is retried with backoff', async () => {
    const f = fakeRunner();
    const svc = service(f);
    const env = await ready(f, svc);
    f.teardown = { confirmed: false, detail: 'volume still present' };
    expect(await svc.stop(env.id)).toMatchObject({
      cleanup: 'pending',
      cleanupAttempts: 1,
      cleanupError: 'volume still present',
      cleanupNextAt: clock + cleanupBackoffMs(0),
      cleanupSince: clock,
      cleanedUpAt: null,
    });
    const since = clock;
    const teardowns = () => f.events.filter((e) => e === 'teardown').length;
    await svc.reconcile();
    expect(teardowns()).toBe(1);

    f.teardownError = new Error('docker is down');
    clock += cleanupBackoffMs(0);
    await svc.reconcile();
    expect(svc.get(env.id)).toMatchObject({
      cleanup: 'pending',
      cleanupAttempts: 2,
      cleanupError: 'docker is down',
      cleanupNextAt: clock + cleanupBackoffMs(1),
      cleanupSince: since,
    });

    f.teardownError = null;
    f.teardown = { confirmed: true, detail: null };
    clock += cleanupBackoffMs(1);
    await svc.reconcile();
    expect(svc.get(env.id)).toMatchObject({ cleanup: 'done', cleanupError: null });
    // The container output was captured once, not once per attempt.
    expect(f.events.filter((e) => e === 'capture')).toHaveLength(1);
  });

  it('a hung teardown is given up on and retried', async () => {
    const f = fakeRunner();
    const svc = service(f, { teardownTimeoutMs: 10 });
    const env = await ready(f, svc);
    f.runner.teardown = () => new Promise(() => {});
    expect(await svc.stop(env.id)).toMatchObject({
      cleanup: 'pending',
      cleanupError: 'the teardown did not finish in time',
    });
  });

  it('backs off up to a limit', () => {
    expect(cleanupBackoffMs(1)).toBe(2 * cleanupBackoffMs(0));
    expect(cleanupBackoffMs(1_000)).toBe(15 * MIN);
  });
});

describe('reconcile', () => {
  it.each([
    ['ended', "UPDATE finalize_runs SET status = 'failed', ended_at = 5", 'run_ended'],
    ['parked before a push', "UPDATE finalize_runs SET status = 'ready_to_push'", 'run_ended'],
    ['deleted', 'DELETE FROM finalize_runs', 'run_missing'],
    ['archived', "UPDATE sessions SET deleted_at = 'now'", 'session_archived'],
  ])('stops an environment whose owner is %s', async (_name, sql, reason) => {
    const f = fakeRunner();
    const svc = service(f);
    const env = await ready(f, svc);
    await svc.reconcile();
    expect(svc.get(env.id)?.status).toBe('ready');
    db.exec(sql);
    await svc.reconcile();
    expect(svc.get(env.id)).toMatchObject({
      status: 'stopped',
      stopReason: reason,
      cleanup: 'done',
    });
  });

  it('stops everything past its deadline; one that never got ready is lost', async () => {
    const f = fakeRunner();
    const svc = service(f);
    const env = await ready(f, svc);
    setState(f, { state: 'starting' });
    const booting = await svc.start(input({ headSha: SHA_2 }));
    clock = Math.max(env.deadlineAt, booting.deadlineAt);
    await svc.reconcile();
    expect(svc.get(env.id)).toMatchObject({ status: 'stopped', stopReason: 'deadline' });
    expect(svc.get(booting.id)).toMatchObject({ status: 'lost', stopReason: 'deadline' });
    expect(svc.get(booting.id)?.cleanup).toBe('done');
  });

  it('a new process finds and removes what the last one started', async () => {
    const before = fakeRunner('local');
    const env = await ready(before, service(before));
    // Killed between writing the row and starting.
    before.gate = new Promise(() => {});
    const interrupted = await service(before).start(input({ headSha: SHA_2 }));

    const after = fakeRunner('local');
    const kinds: unknown[] = [];
    const restarted = service(after, {
      runner: (kind) => {
        kinds.push(kind);
        return after.runner;
      },
    });
    db.exec("UPDATE finalize_runs SET status = 'infra_error', ended_at = 5");
    await restarted.reconcile();
    for (const id of [env.id, interrupted.id]) {
      expect(restarted.get(id)).toMatchObject({ stopReason: 'run_ended', cleanup: 'done' });
    }
    expect(after.events.filter((e) => e === 'teardown')).toHaveLength(2);
    // Torn down where it was started, whatever new environments would use.
    expect(new Set(kinds)).toEqual(new Set(['local']));
  });
});

describe('limits on live environments', () => {
  const start = (svc: ReturnType<typeof service>, attempt: number, over = {}) =>
    svc.start(input({ attempt, ...over }));

  it('waits its turn over the project limit, says why, and starts with a full deadline', async () => {
    limits.perProject = 2;
    const f = fakeRunner();
    const svc = service(f);
    const [a, b, c, d] = [
      await start(svc, 1),
      await start(svc, 2),
      await start(svc, 3),
      await start(svc, 4),
    ];
    expect([a, b].map((e) => e.waitingReason)).toEqual([null, null]);
    for (const e of [c, d]) {
      expect(e).toMatchObject({
        status: 'pending',
        launchedAt: null,
        waitingReason:
          'Waiting for a QA environment slot: this project already has 2 of at most 2.',
      });
    }
    expect(f.started).toHaveLength(2);

    clock += 20 * MIN;
    await svc.stop(a.id);
    expect(f.started).toHaveLength(3);
    const lifetime = b.deadlineAt - b.createdAt;
    expect(svc.get(c.id)).toMatchObject({
      waitingReason: null,
      launchedAt: clock,
      deadlineAt: clock + lifetime,
    });
    expect(svc.get(d.id)?.waitingReason).toMatch(/2 of at most 2/);
  });

  it('counts an environment until its teardown is confirmed, or its time is up', async () => {
    limits.perProject = 1;
    const f = fakeRunner();
    const svc = service(f);
    const a = await start(svc, 1);
    f.teardown = { confirmed: false, detail: 'still there' };
    await svc.stop(a.id);
    const b = await start(svc, 2);
    expect(b.waitingReason).not.toBeNull();
    limits.waitMs = Infinity;
    clock = a.deadlineAt;
    await svc.reconcile();
    expect(svc.get(b.id)).toMatchObject({ waitingReason: null, launchedAt: clock });
    expect(svc.get(a.id)?.cleanup).toBe('pending');
  });

  it('reports entering, changing and leaving the queue, each once', async () => {
    limits = { ...limits, perProject: 1, perHub: 2 };
    const f = fakeRunner();
    const waits: Array<[string, string | null]> = [];
    const svc = service(f, { onWait: (env, reason) => waits.push([env.id, reason]) });
    const a = await start(svc, 1);
    const p2 = await start(svc, 1, { headSha: SHA_2, project: { id: 'p2' } as Project });
    const b = await start(svc, 2);
    const c = await start(svc, 3);
    await svc.status(b.id);
    expect(waits.map(([id, r]) => [id, r?.match(/this project|Agent Hub/)?.[0]])).toEqual([
      [b.id, 'this project'],
      [c.id, 'this project'],
    ]);
    // The project's own slot frees up, but the Hub as a whole is now full.
    limits.perHub = 1;
    waits.length = 0;
    await svc.stop(a.id);
    expect(waits).toEqual([
      [b.id, expect.stringContaining('Agent Hub already has 1 of at most 1')],
      [c.id, expect.stringContaining('Agent Hub already has 1 of at most 1')],
    ]);
    waits.length = 0;
    await svc.stop(c.id, 'cancelled');
    await svc.stop(p2.id);
    expect(waits).toEqual([
      [c.id, null],
      [b.id, null],
    ]);
  });

  it('has a Hub-wide limit, and one project’s limit does not hold up another', async () => {
    limits = { ...limits, perProject: 1, perHub: 2 };
    const f = fakeRunner();
    const svc = service(f);
    const other = { project: { id: 'p2' } as Project };
    await start(svc, 1);
    const queued = await start(svc, 2);
    const p2 = await start(svc, 3, other);
    expect(queued.waitingReason).not.toBeNull();
    expect(p2.waitingReason).toBeNull();
    const p3 = await start(svc, 4, { project: { id: 'p3' } as Project });
    expect(p3.waitingReason).toMatch(/Agent Hub already has 2 of at most 2/);
  });

  it('gives up as infrastructure when no slot comes free, having created nothing', async () => {
    limits.perProject = 1;
    const f = fakeRunner();
    const svc = service(f);
    await start(svc, 1);
    const { id } = await start(svc, 2);
    const waiting = svc.waitUntilSettled(id);
    clock += 30 * MIN;
    expect(await waiting).toMatchObject({
      status: 'lost',
      stopReason: 'infrastructure_lost',
      detail: 'No QA environment slot was free within 30 minutes.',
      cleanup: 'done',
    });
    expect(f.events).not.toContain('teardown');
  });

  it('does not start one whose wait was over before a slot came free, but does start the next', async () => {
    limits.perProject = 1;
    const f = fakeRunner();
    const svc = service(f);
    const a = await start(svc, 1);
    const late = await start(svc, 2);
    clock += 10 * MIN;
    const next = await start(svc, 3);
    clock += 20 * MIN;
    // Nobody looked at the waiting one since its limit passed.
    await svc.stop(a.id);
    expect(svc.get(late.id)).toMatchObject({
      status: 'lost',
      stopReason: 'infrastructure_lost',
      launchedAt: null,
      cleanup: 'done',
    });
    expect(svc.get(next.id)).toMatchObject({ waitingReason: null, launchedAt: clock });
    expect(f.started.map((r) => r.ref)).toEqual([a.runnerRef, next.runnerRef]);
  });

  it.each<[string, (svc: ReturnType<typeof service>, id: string, ac: AbortController) => unknown]>([
    ['a stop', (svc, id) => svc.stop(id, 'cancelled')],
    ['an abort', (_svc, _id, ac) => ac.abort()],
  ])('%s while waiting ends it and leaves the queue', async (_name, end) => {
    limits.perProject = 1;
    const f = fakeRunner();
    const svc = service(f);
    const a = await start(svc, 1);
    const ac = new AbortController();
    const { id } = await start(svc, 2, { signal: ac.signal });
    await end(svc, id, ac);
    expect(svc.get(id)).toMatchObject({
      status: 'stopped',
      stopReason: 'cancelled',
      cleanup: 'done',
    });
    await svc.stop(a.id);
    expect(f.started).toHaveLength(1);
  });

  it('does not start one whose run ended while it waited', async () => {
    limits.perProject = 1;
    const f = fakeRunner();
    const svc = service(f);
    const a = await start(svc, 1);
    const b = await start(svc, 2);
    db.exec("UPDATE finalize_runs SET status = 'failed', ended_at = 5");
    await svc.stop(a.id);
    expect(svc.get(b.id)).toMatchObject({ stopReason: 'run_ended', cleanup: 'done' });
    expect(f.started).toHaveLength(1);
  });

  it('reads its limits from the environment', () => {
    expect(resolveQaEnvironmentLimits({})).toEqual({ perProject: 5, perHub: 20, waitMs: 30 * MIN });
    expect(
      resolveQaEnvironmentLimits({
        AGENT_HUB_QA_ENV_MAX_PER_PROJECT: '2',
        AGENT_HUB_QA_ENV_MAX_TOTAL: '0',
        AGENT_HUB_QA_ENV_SLOT_WAIT_MINUTES: '5',
      }),
    ).toEqual({ perProject: 2, perHub: 20, waitMs: 5 * MIN });
  });
});

it('gives the machine running it limits that need no Hub', async () => {
  const f = fakeRunner();
  const env = await service(f).start(input());
  const { maxLifetimeMs, hubContactTimeoutMs } = f.started[0]!.spec;
  // The Hub's deadline is the same time after the longest wait for a runner.
  expect(maxLifetimeMs).toBe(env.deadlineAt - env.launchedAt! - QA_ENVIRONMENT_QUEUE_TIMEOUT_MS);
  expect(hubContactTimeoutMs).toBe(10 * MIN);
});

it('ends what an earlier process started, although its run still looks active', async () => {
  const before = fakeRunner();
  const env = await ready(before, service(before));
  const after = service(fakeRunner());
  await after.reconcile();
  expect(after.get(env.id)).toMatchObject({ stopReason: 'hub_restarted', cleanup: 'done' });
});

it('adds its columns to a database from before them', () => {
  const old = new Database(':memory:');
  old.exec(
    FINALIZE_QA_ENVIRONMENTS_SCHEMA.replace(/^ +(waiting_reason|launched_at|ports) .*$/gm, ''),
  );
  old.exec(
    `INSERT INTO finalize_qa_environments (id, run_id, project_id, org_id, head_sha, attempt,
       source, runner_kind, runner_ref, status, deadline_at, created_at)
     VALUES ('e', 'r', 'p', 'o', 'x', 1, 'preview', 'local', 'ref', 'ready', 9, 7)`,
  );
  migrateFinalizeQaEnvironmentsColumns(old);
  migrateFinalizeQaEnvironmentsColumns(old);
  expect(createQaEnvironmentStore(old).get('e')).toMatchObject({
    waitingReason: null,
    launchedAt: 7,
    ports: [],
  });
});

it('stops by run and by session', async () => {
  const f = fakeRunner();
  const svc = service(f);
  await svc.start(input());
  await svc.start(input({ headSha: SHA_2 }));
  expect((await svc.stopForRun('run-1')).map((e) => e.cleanup)).toEqual(['done', 'done']);
  const third = await svc.start(input({ attempt: 2 }));
  await svc.stopForSession('s1');
  expect(svc.get(third.id)).toMatchObject({ stopReason: 'session_archived', cleanup: 'done' });
});

it('overlapping log reads never store a line twice', async () => {
  const f = fakeRunner();
  const svc = service(f);
  const { id } = await svc.start(input());
  await Promise.resolve();
  f.log = ['one', 'two'];
  await Promise.all([svc.status(id), svc.status(id), svc.reconcile()]);
  f.log.push('three');
  await svc.status(id);
  expect(svc.logs(id)).toEqual(['one', 'two', 'three']);
});
