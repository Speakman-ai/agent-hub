/**
 * The admin routes over running QA and PR environments, on two real
 * organization databases. Only the runner behind the environments is a fake.
 */
import '../test/setup.js';
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunningEnvironmentsWire } from '../../shared/utils/runningEnvironments.js';
import { currentDbHandle, initDb, openDbHandle, type DbHandle } from '../db.js';
import { createQaEnvironmentSlots } from '../finalize/qa-environment-slots.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import {
  createQaEnvironmentService,
  type QaEnvironmentService,
} from '../finalize/qa-environment.js';
import { createOrg, getActiveOrgId, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { recordEnvironmentCleanup } from '../preview/environment-cleanup-log.js';
import {
  createPrEnvironmentService,
  createPrEnvironmentStore,
  type PrEnvironmentRuntime,
} from '../preview/pr-environments.js';
import { setEdgeState } from '../preview/production-domains-store.js';
import { getInstance, insertInstance } from '../preview/production-environment-store.js';
import { EDGE_ENV, runningApp } from '../test/production-edge.js';
import type { ManagedEnvironmentRunner } from '../preview/pr-environment-runner.js';
import type { Project } from '../types.js';
import createRunningEnvironmentsRoutes from './running-environments.js';

const holder = vi.hoisted(() => ({ service: null as unknown }));
vi.mock('../finalize/qa-environment-setup.js', () => ({
  finalizeQaEnvironments: () => holder.service,
  qaEnvironmentSlotUsage: () => ({ used: 3, perHub: 20, perProject: 5 }),
}));

const URL = '/api/running-environments';
const SHA = 'a'.repeat(40);
const PR = { source: 'native' as const, prNumber: 7 };

let dir: string;
let org: DbHandle;
let other: DbHandle;
let otherOrgId: string;
let projects: Project[];
let teardown: { confirmed: boolean; detail: string | null };
let machine: { state: string; upstream: unknown; detail: string | null };
let live: Array<{ orgId: string; projectId: string }>;
let prRuntime: PrEnvironmentRuntime;
const broadcast = vi.fn();

interface Caller {
  role?: string;
  agent?: 'global' | 'spawn';
  userId?: string;
}

function app(caller: Caller = {}) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, {
      authRole: caller.role ?? 'Admin',
      authUserId: caller.agent === 'global' ? undefined : (caller.userId ?? 'admin'),
      authViaApiKey: caller.agent === 'global',
      authSpawnSessionId: caller.agent === 'spawn' ? 's-other' : undefined,
    });
    next();
  });
  const service = createPrEnvironmentService({
    store: createPrEnvironmentStore(org.db),
    probePreviewConfig: async () => 'present',
    findProject: (id) => projects.find((p) => p.id === id) ?? null,
    getRuntime: () => prRuntime,
    schedule: () => {},
    log: () => {},
  });
  a.use(
    createRunningEnvironmentsRoutes({
      findProject: ((id: string) => projects.find((p) => p.id === id) ?? null) as never,
      broadcast,
      prEnvironments: { pin: () => service } as never,
    }),
  );
  return { http: request(a), prService: service };
}

const list = async (caller: Caller = {}): Promise<RunningEnvironmentsWire> => {
  const res = await app(caller).http.get(URL);
  expect(res.status).toBe(200);
  return res.body;
};

function qaService(handle: DbHandle, orgId: string): QaEnvironmentService {
  const runner = {
    kind: 'local',
    allocateRef: (key: string) => key,
    start: async (req: { ref: string }) => req.ref,
    status: async () => machine,
    readLogs: async (_ref: string, cursor: number) => ({ lines: [], cursor }),
    captureContainerLogs: async () => [],
    teardown: async () => teardown,
  } as unknown as ManagedEnvironmentRunner;
  return createQaEnvironmentService({
    store: createQaEnvironmentStore(handle.db),
    runner: () => runner,
    resolvers: { preview: async () => ({ spec: { steps: [] } as never, env: {} }) },
    orgId,
    slots: createQaEnvironmentSlots({
      live: () => live,
      limits: () => ({ perProject: 1, perHub: 20, waitMs: 60_000 }),
    }),
    launchSettleMs: 5,
    log: () => {},
  });
}

async function startQa(handle: DbHandle, runId: string, projectId = 'shop', sessionId?: string) {
  handle.db
    .prepare(
      `INSERT INTO finalize_runs (id, session_id, project_id, card_id, branch, head_sha,
         idempotency_key, status, trigger_source, triggered_by_user_id, author_name,
         author_email, started_at)
       VALUES (?, 's1', ?, 'c1', 'b', 'sha', ?, 'running', 'manual', 'u', 'n', 'e', 1)`,
    )
    .run(runId, projectId, runId);
  const service =
    handle.db === org.db ? (holder.service as QaEnvironmentService) : qaService(handle, otherOrgId);
  const env = await service.start({
    runId,
    sessionId: sessionId ?? null,
    project: { id: projectId } as Project,
    environment: 'preview',
    sourcePath: '/ws',
    headSha: SHA,
    qaTimeoutMinutes: 30,
  });
  await new Promise((r) => setTimeout(r, 0));
  return (await service.status(env.id))!;
}

const qaRow = (id: string) => createQaEnvironmentStore(org.db).get(id)!;

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(path.join(tmpdir(), 'ah-running-envs-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  org = currentDbHandle();
  otherOrgId = createOrg({ name: 'Other Inc' })!.id;
  mkdirSync(path.join(dir, 'other'));
  other = openDbHandle(path.join(dir, 'other'));
  for (const { db } of [org, other]) db.pragma('foreign_keys = OFF');
  projects = [
    { id: 'shop', name: 'Shop' },
    { id: 'secret', name: 'Secret plans', visibility: 'private', ownerUserId: 'someone' },
  ] as Project[];
  live = [];
  teardown = { confirmed: true, detail: null };
  machine = { state: 'ready', upstream: { host: '127.0.0.1', port: 1 }, detail: null };
  prRuntime = { build: vi.fn(), teardown: vi.fn() };
  holder.service = qaService(org, getActiveOrgId());
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('who may use it', () => {
  it('refuses a plain user everywhere', async () => {
    const { http } = app({ role: 'User' });
    expect((await http.get(URL)).status).toBe(403);
    expect((await http.post(`${URL}/stop-all-qa`)).status).toBe(403);
    expect((await http.post(`${URL}/qa/x/stop`)).status).toBe(403);
  });

  it.each(['global', 'spawn'] as const)('lets a %s agent key read but not stop', async (agent) => {
    const env = await startQa(org, 'run-1');
    const { http } = app({ role: 'Owner', agent });
    expect((await http.get(URL)).status).toBe(200);
    expect((await http.post(`${URL}/qa/${env.id}/stop`)).status).toBe(403);
    expect((await http.post(`${URL}/stop-all-qa`)).status).toBe(403);
    expect(qaRow(env.id).status).toBe('ready');
  });
});

describe('the list', () => {
  it('has QA and PR environments with what the page needs', async () => {
    org.stmts.createSession.run('s1', 'shop-dev', 'Add', 'claude-code', 'sonnet', 1, 0, 1);
    const qa = await startQa(org, 'run-1', 'shop', 's1');
    const { prService } = app();
    await prService.start(projects[0]!, PR, async () => ({
      status: 'open',
      headSha: SHA,
      headBranch: 'b',
    }));
    const body = await list();
    expect(body.qaSlots).toEqual({ used: 3, perHub: 20, perProject: 5 });
    expect(body.environments.find((e) => e.kind === 'qa')).toMatchObject({
      id: qa.id,
      project: { state: 'known', id: 'shop', name: 'Shop' },
      runId: 'run-1',
      session: { id: 's1', agentId: 'shop-dev' },
      commit: 'aaaaaaa',
      runsOn: 'hub',
      status: 'ready',
      deadlineAt: qa.deadlineAt,
      cleanup: null,
      canStop: true,
    });
    const pr = body.environments.find((e) => e.kind === 'pr')!;
    expect(pr).toMatchObject({ prNumber: 7, status: 'queued', runId: null, canStop: true });
    expect(pr.deadlineAt! - pr.createdAt).toBe(14 * 86_400_000);
  });

  it('keeps one whose cleanup is not confirmed, with the reason, and drops it after', async () => {
    const env = await startQa(org, 'run-1');
    teardown = { confirmed: false, detail: 'volume still present' };
    await (holder.service as QaEnvironmentService).stop(env.id);
    expect((await list()).environments[0]).toMatchObject({
      status: 'stopped',
      cleanup: { attempts: 1, error: 'volume still present', stuck: false },
    });
    org.db.exec('UPDATE finalize_qa_environments SET cleanup_attempts = 7, cleanup_since = 1');
    expect((await list()).environments[0]!.cleanup!.stuck).toBe(true);
    teardown = { confirmed: true, detail: null };
    await (holder.service as QaEnvironmentService).stop(env.id);
    expect((await list()).environments).toEqual([]);
  });

  it('shows nothing of another organization', async () => {
    await startQa(other, 'run-other');
    recordEnvironmentCleanup(
      {
        kind: 'local',
        ref: 'qa-foreign',
        orgId: otherOrgId,
        outcome: 'failed',
        reason: 'r',
        detail: 'secret path',
      },
      Date.now(),
    );
    const body = await list();
    expect(body.environments).toEqual([]);
    expect(body.sweep).toEqual({ removed24h: 0, removed7d: 0, entries: [] });
  });

  it('hides the details of a project the admin cannot see, but lets them stop it', async () => {
    const env = await startQa(org, 'run-1', 'secret');
    teardown = { confirmed: false, detail: 'secret-stack is stuck' };
    const res = await app().http.post(`${URL}/qa/${env.id}/stop`);
    expect(res.body).toEqual({ stopped: true });
    await vi.waitFor(() => expect(qaRow(env.id).cleanupAttempts).toBe(1));
    const body = await list();
    expect(body.environments[0]).toMatchObject({
      project: { state: 'hidden' },
      runId: null,
      commit: null,
      cleanup: { attempts: 1, error: null },
    });
    expect(JSON.stringify(body)).not.toMatch(/secret/i);
    // Its owner reads all of it.
    const own = await list({ userId: 'someone' });
    expect(own.environments[0]!.cleanup!.error).toBe('secret-stack is stuck');
  });

  it('counts what the sweep removed, names what it knows, and keeps the rest bare', async () => {
    const now = Date.now();
    const swept = await startQa(org, 'run-1');
    const entry = { kind: 'local' as const, outcome: 'removed' as const, detail: null };
    const hour = 3_600_000;
    const add = (ref: string, orgId: string | null, at: number, over: object = {}) =>
      recordEnvironmentCleanup({ ...entry, ref, orgId, reason: 'why', ...over }, at);
    add(swept.runnerRef, getActiveOrgId(), now - hour);
    add('old', getActiveOrgId(), now - 50 * hour);
    add('ancient', getActiveOrgId(), now - 200 * hour);
    add('unstamped-name', null, now - 2 * hour, { outcome: 'kept', detail: 'private detail' });
    add('gone-org', 'deleted-org', now - 2 * hour, { outcome: 'failed', detail: 'private detail' });
    const { sweep } = await list();
    expect(sweep).toMatchObject({ removed24h: 1, removed7d: 2 });
    expect(sweep.entries.map((e) => [e.outcome, e.owner?.ref ?? null])).toEqual([
      ['failed', null],
      ['removed', swept.runnerRef],
      ['kept', null],
      ['removed', null],
    ]);
    expect(sweep.entries[1]!.owner).toMatchObject({
      kind: 'qa',
      project: { name: 'Shop' },
      commit: 'aaaaaaa',
    });
    expect(JSON.stringify(sweep)).not.toMatch(/private detail|unstamped-name|gone-org|"old"/);
  });

  it('withholds a leftover of an older PR build, whose project is no longer on record', async () => {
    const { prService } = app();
    await prService.start(projects[1]!, PR, async () => ({
      status: 'open',
      headSha: SHA,
      headBranch: null,
    }));
    org.db.exec("UPDATE pr_environments SET runner_ref = 'build-2'");
    const add = (ref: string) =>
      recordEnvironmentCleanup(
        {
          kind: 'local',
          ref,
          orgId: getActiveOrgId(),
          outcome: 'failed',
          reason: 'no environment record names it',
          detail: `secret-stack of ${ref}`,
        },
        Date.now(),
      );
    add('build-1');
    add('build-2');
    const body = await list();
    expect(body.sweep.entries).toHaveLength(2);
    for (const entry of body.sweep.entries) {
      expect(entry.error).toBeNull();
      expect(entry.owner).toMatchObject({ ref: null, prNumber: null, commit: null });
    }
    expect(JSON.stringify(body)).not.toMatch(/secret|build-/i);
    // The project's owner reads the one that is known to be theirs.
    const own = await list({ userId: 'someone' });
    expect(own.sweep.entries.map((e) => e.error).sort()).toEqual(
      [null, 'secret-stack of build-2'].sort(),
    );
  });
});

describe('stopping', () => {
  const expectStopped = async (id: string) => {
    const res = await app().http.post(`${URL}/qa/${id}/stop`);
    expect([res.status, res.body]).toEqual([200, { stopped: true }]);
    expect(qaRow(id)).toMatchObject({ status: 'stopped', stopReason: 'stopped_by_admin' });
    await vi.waitFor(() => expect(qaRow(id).cleanup).toBe('done'));
  };

  it('no version of a production app that may still get visitors', async () => {
    for (const [name, value] of Object.entries(EDGE_ENV)) vi.stubEnv(name, value);
    try {
      runningApp('shop', 20001);
      const id = 'spare';
      insertInstance({
        ...{ id, orgId: getActiveOrgId(), projectId: 'shop', slot: 'next', size: 'small' },
        ...{ commitSha: SHA, imageId: id, copyPlanOf: null, startedBy: null, now: 1 },
      });
      const routes = (instanceId: string) =>
        JSON.stringify({ [`${getActiveOrgId()}/shop`]: { instanceId, upstream: '10.0.0.1:1' } });
      setEdgeState('applied_version', 'abc');
      setEdgeState('applied_routes', routes(id));
      const stop = () => app().http.post(`${URL}/production/${id}/stop`);
      const refused = await stop();
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/may still send visitors/);
      expect(getInstance(id)!.stopRequestedAt).toBeNull();
      setEdgeState('applied_routes', routes('run-shop'));
      expect((await stop()).body).toEqual({ stopped: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('one that waits for a slot', async () => {
    live = [{ orgId: getActiveOrgId(), projectId: 'shop' }];
    const env = await startQa(org, 'run-1');
    expect(env.waitingReason).toContain('slot');
    await expectStopped(env.id);
  });

  it('one that starts', async () => {
    machine = { state: 'starting', upstream: null, detail: null };
    const env = await startQa(org, 'run-1');
    expect(env.status).toBe('starting');
    await expectStopped(env.id);
  });

  it('one in use, together with the QA run on it', async () => {
    const env = await startQa(org, 'run-1');
    org.db.exec(
      `INSERT INTO qa_runs (id, plan_id, iteration, status, approval_seq, finalize_environment_id)
       VALUES ('qa-run', 'plan', 1, 'running', 1, '${env.id}')`,
    );
    await expectStopped(env.id);
    expect(org.stmts.getQaRun.get('qa-run')!.status).toBe('cancelled');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qa_update', action: 'run_cancelled', runId: 'qa-run' }),
    );
  });

  it('one that has ended: retries its cleanup and keeps why it ended', async () => {
    const env = await startQa(org, 'run-1');
    teardown = { confirmed: false, detail: 'busy' };
    await (holder.service as QaEnvironmentService).stop(env.id, 'qa_finished');
    teardown = { confirmed: true, detail: null };
    const stop = () => app().http.post(`${URL}/qa/${env.id}/stop`);
    expect((await stop()).body).toEqual({ stopped: true });
    await vi.waitFor(() => expect(qaRow(env.id).cleanup).toBe('done'));
    expect(qaRow(env.id).stopReason).toBe('qa_finished');
    expect((await stop()).body).toEqual({ stopped: false });
  });

  it('knows no environment of another organization, and no other kind', async () => {
    const foreign = await startQa(other, 'run-other');
    const { http } = app();
    expect((await http.post(`${URL}/qa/${foreign.id}/stop`)).status).toBe(404);
    expect((await http.post(`${URL}/pr/${foreign.id}/stop`)).status).toBe(404);
    expect((await http.post(`${URL}/vm/x/stop`)).status).toBe(400);
    expect(createQaEnvironmentStore(other.db).get(foreign.id)!.status).toBe('ready');
  });

  it('all QA environments, waiting ones too, and no PR environment', async () => {
    const running = await startQa(org, 'run-1');
    live = [{ orgId: getActiveOrgId(), projectId: 'shop' }];
    const waiting = await startQa(org, 'run-2');
    const foreign = await startQa(other, 'run-other');
    const { http, prService } = app();
    await prService.start(projects[0]!, PR, async () => ({
      status: 'open',
      headSha: SHA,
      headBranch: null,
    }));
    // The slot of the running one comes free at once.
    live = [];
    expect((await http.post(`${URL}/stop-all-qa`)).body).toEqual({ stopped: 2 });
    for (const { id } of [running, waiting]) {
      expect(qaRow(id)).toMatchObject({ stopReason: 'stopped_by_admin' });
    }
    expect(qaRow(waiting.id).launchedAt).toBeNull();
    expect(createQaEnvironmentStore(other.db).get(foreign.id)!.cleanup).toBe('none');
    expect(prService.get('shop', PR)!.status).toBe('queued');
  });

  it('a PR environment through its own service, and not without its project', async () => {
    const { http, prService } = app();
    const started = await prService.start(projects[0]!, PR, async () => ({
      status: 'open',
      headSha: SHA,
      headBranch: null,
    }));
    const { id } = started.ok ? started.environment : { id: '' };
    expect((await http.post(`${URL}/pr/${id}/stop`)).body).toEqual({ stopped: true });
    expect(prService.get('shop', PR)).toMatchObject({ status: 'stopped', stopReason: 'manual' });
    expect(prRuntime.teardown).toHaveBeenCalledTimes(1);

    projects = [];
    org.db.exec("UPDATE pr_environments SET status = 'ready'");
    expect((await list()).environments[0]).toMatchObject({ canStop: false });
    expect((await app().http.post(`${URL}/pr/${id}/stop`)).status).toBe(409);
  });
});
