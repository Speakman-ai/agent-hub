import { beforeAll, describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
  clearHubGatewayAgents,
  clearHubGatewayNotOwners,
  clearHubGatewayStatuses,
  createHubGatewayMiddleware,
  localAgentId,
  setHubGatewayDb,
} from './hub-gateway.js';
import { SESSION_ROUTE_OWNERS, runnerSessionRouteOwner } from './hub-gateway-session-routes.js';
import { onDemandReviewTransport } from './on-demand-review/service.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import { getApp } from './test/helpers.js';
import type { Project } from './types.js';

const SESSION_ROUTE_RE = /^\/api\/(sessions|messages)\/:/;

interface Layer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: Layer[] };
}

function registeredSessionRoutes(stack: Layer[], out = new Set<string>()): Set<string> {
  for (const layer of stack) {
    if (layer.route) {
      for (const path of ([] as string[]).concat(layer.route.path)) {
        if (!SESSION_ROUTE_RE.test(path)) continue;
        for (const method of Object.keys(layer.route.methods)) {
          out.add(`${method.toUpperCase()} ${path}`);
        }
      }
    } else if (layer.handle?.stack) {
      registeredSessionRoutes(layer.handle.stack, out);
    }
  }
  return out;
}

beforeAll(async () => {
  await getApp();
}, 60_000);

describe('session route classification', () => {
  it('lists every registered per-session and per-message route, and nothing else', async () => {
    const app = (await getApp()) as unknown as { _router: { stack: Layer[] } };
    const registered = registeredSessionRoutes(app._router.stack);
    // Route params must be named as in the table, so a renamed one is caught too.
    const missing = [...registered].filter((key) => !(key in SESSION_ROUTE_OWNERS));
    const stale = Object.keys(SESSION_ROUTE_OWNERS).filter((key) => !registered.has(key));
    expect(
      missing,
      'Add each new route to SESSION_ROUTE_OWNERS in server/hub-gateway-session-routes.ts',
    ).toEqual([]);
    expect(stale).toEqual([]);
    expect(registered.size).toBeGreaterThan(80);
  }, 120_000);

  it('keeps only machine-owned surfaces local', () => {
    const local = (method: string, tail: string) =>
      runnerSessionRouteOwner(method, `/api/sessions/s1${tail}`) === 'local';
    for (const [method, tail] of [
      ['GET', '/background-shells/sh1/logs'],
      ['POST', '/background-shells/watch/cancel'],
      ['GET', '/preview/state'],
      ['GET', '/preview/proxy/assets/app.js'],
      ['POST', '/preview/proxy'],
      ['GET', '/worktree-changes'],
      ['GET', '/changes/commits/abc/diff'],
      ['GET', '/files'],
      ['PUT', '/file'],
      ['HEAD', '/git-branch'],
      ['POST', '/chrome-connect/cancel'],
      ['GET', '/design-files'],
      ['POST', '/pollers/p1/stop'],
      ['GET', '/artifacts/a1/content'],
    ]) {
      expect(local(method, tail), `${method} ${tail}`).toBe(true);
    }
    for (const [method, tail] of [
      ['GET', ''],
      ['DELETE', ''],
      ['PATCH', ''],
      ['GET', '/messages'],
      ['GET', '/queue'],
      ['POST', '/rewind'],
      ['PUT', '/model'],
      ['PUT', '/mode'],
      ['PUT', '/folder'],
      ['POST', '/ship'],
      ['POST', '/move'],
      ['POST', '/on-demand-review'],
      ['GET', '/finalize-runs/latest'],
      // Not a route at all: unknown means Hub.
      ['GET', '/something-new'],
      ['PUT', '/files'],
    ]) {
      expect(local(method, tail), `${method} ${tail}`).toBe(false);
    }
    expect(runnerSessionRouteOwner('GET', '/api/messages/m1/events')).toBe('hub');
  });
});

// ── the gateway on a runner row ───────────────────────────────────────────

const HUB = 'https://a.example.com';
const KEY = 'ahub_secretkeyA0000000000';
const fetchMock = vi.fn();
let db: Database.Database;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;

const project = {
  id: 'local-a',
  name: 'local-a',
  cwd: '/tmp/local-a',
  ahw: '/tmp/local-a',
  agents: [],
  remoteLink: {
    hubId: 'hub-acme',
    hubUrl: HUB,
    projectId: 'acme',
    projectName: 'acme',
    gitRemoteName: 'agenthub',
    linkedAt: '2026-12-01T00:00:00.000Z',
    gateway: true,
  },
} as unknown as Project;

// r1: this computer's copy of a Hub session. s-local: a true local session.
// r-gone: a runner row whose Hub session was deleted. r-orphan: a runner row
// whose local project is no longer linked.
const localSessions = new Set(['r1', 'r-gone', 'r-orphan', 's-local']);
const runnerSessions = new Set(['r1', 'r-gone', 'r-orphan']);
const sessionProject = (id: string): string | null =>
  id === 'r-orphan' ? 'unlinked-project' : localSessions.has(id) ? project.id : null;
const localMessages = new Map([
  ['m-runner', 'r1'],
  ['m-local', 's-local'],
]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function hubCalls(): string[] {
  return (fetchMock.mock.calls as Array<[string, RequestInit]>).map(
    ([url, init]) => `${init.method ?? 'GET'} ${url}`,
  );
}

/** `spawnSession`: requests come from that session's agent (its spawn key). */
function makeApp(spawnSession?: string) {
  const app = express();
  app.use(express.json());
  if (spawnSession) {
    app.use((req, _res, next) => {
      Object.assign(req, { authViaApiKey: true, authSpawnSessionId: spawnSession });
      next();
    });
  }
  app.use(
    createHubGatewayMiddleware({
      findProject: (id) => (id === project.id ? project : null),
      getProjects: () => [project],
      hasLocalSession: (id) => localSessions.has(id),
      hasLocalMessage: (id) => localMessages.has(id),
      messageSessionId: (id) => localMessages.get(id) ?? null,
      sessionProjectId: sessionProject,
      isRunnerSession: (id) => runnerSessions.has(id),
    }),
  );
  // Stands in for the local routers.
  app.use('/api', (req, res) => res.json({ local: true, path: req.originalUrl }));
  return app;
}

/** The Hub's own row for r1, as it answers it. */
const HUB_ROW = {
  id: 'r1',
  agent_id: 'dev',
  name: 'Fix the login page',
  mode: 'review',
  model: 'opus',
};

describe('runner rows through the gateway', () => {
  beforeEach(async () => {
    prevMode = process.env.AGENT_HUB_MODE;
    process.env.AGENT_HUB_MODE = 'local';
    db = new Database(':memory:');
    setHubGatewayDb(db);
    clearHubGatewayStatuses();
    clearHubGatewayNotOwners();
    clearHubGatewayAgents();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const method = init.method ?? 'GET';
      if (u.origin !== HUB) return json({ error: 'not found' }, 404);
      if (u.pathname === '/api/sessions/r1') {
        if (method === 'GET') return json(HUB_ROW);
        if (method === 'DELETE') return json({ ok: true });
      }
      if (method === 'PUT' && u.pathname === '/api/sessions/r1/model') {
        return json({ ...HUB_ROW, model: JSON.parse(String(init.body)).model });
      }
      if (method === 'POST' && u.pathname === '/api/sessions/r1/on-demand-review') {
        return json({ review: { id: 'rv1', status: 'running', machine: 'Mac' } }, 202);
      }
      if (u.pathname === '/api/messages/m-runner/events') return json({ events: [] });
      return json({ error: 'not found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    prevBridge = setRemoteHubBridge({
      available: () => true,
      request: (async (op: string, args: { url: string }) => {
        if (op === 'getKey') return { url: args.url, hubId: 'h', key: KEY };
        if (op === 'markSignedOut') return {};
        throw new Error(`unexpected op ${op}`);
      }) as RemoteHubBridge['request'],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setRemoteHubBridge(prevBridge);
    setHubGatewayDb(null);
    db.close();
    if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
    else process.env.AGENT_HUB_MODE = prevMode;
  });

  it("reads the Hub's row, not the local copy", async () => {
    const res = await request(makeApp()).get('/api/sessions/r1').expect(200);
    expect(res.body).toMatchObject({
      id: 'r1',
      agent_id: localAgentId(HUB, 'dev'),
      name: 'Fix the login page',
      mode: 'review',
      hub_runner_session: true,
    });
    expect(res.body.agent_id).toMatch(/^hub~/);
    expect(hubCalls()).toEqual([`GET ${HUB}/api/sessions/r1`]);
  });

  it('saves a model change on the Hub', async () => {
    const res = await request(makeApp())
      .put('/api/sessions/r1/model')
      .send({ model: 'sonnet' })
      .expect(200);
    expect(res.body.model).toBe('sonnet');
    expect(hubCalls()).toEqual([`PUT ${HUB}/api/sessions/r1/model`]);
  });

  it('deletes the session on the Hub', async () => {
    await request(makeApp()).delete('/api/sessions/r1').expect(200);
    expect(hubCalls()).toEqual([`DELETE ${HUB}/api/sessions/r1`]);
  });

  it('reads events of its messages from the Hub', async () => {
    await request(makeApp()).get('/api/messages/m-runner/events').expect(200);
    expect(hubCalls()).toEqual([`GET ${HUB}/api/messages/m-runner/events`]);
  });

  it('keeps machine-owned surfaces on this computer', async () => {
    const app = makeApp();
    for (const path of [
      '/api/sessions/r1/background-shells',
      '/api/sessions/r1/worktree-changes',
      '/api/sessions/r1/changes/diff',
      '/api/sessions/r1/git-branch',
      '/api/sessions/r1/pollers',
      '/api/sessions/r1/artifacts',
    ]) {
      expect((await request(app).get(path)).body.local, path).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('starts an on-demand review on the Hub, which runs it on this machine', async () => {
    const res = await request(makeApp()).post('/api/sessions/r1/on-demand-review').send({});
    expect(res.status).toBe(202);
    expect(hubCalls()).toEqual([`POST ${HUB}/api/sessions/r1/on-demand-review`]);
    // The Hub's row for a session this computer runs names the machine, so
    // its review service sends the reviewer run back here (review-turn).
    expect(
      onDemandReviewTransport(
        { runner_kind: 'desktop', runner_machine_id: 'mac', runner_machine_name: 'Mac' },
        { localServer: false },
      ),
    ).toBe('desktop');
  });

  it("sends the runner session's own agent to the Hub too, machine surfaces stay local", async () => {
    const app = makeApp('r1');
    const res = await request(app).get('/api/sessions/r1').expect(200);
    expect(res.body).toMatchObject({ name: 'Fix the login page', mode: 'review' });
    await request(app).put('/api/sessions/r1/model').send({ model: 'sonnet' }).expect(200);
    await request(app).get('/api/messages/m-runner/events').expect(200);
    expect(hubCalls()).toEqual([
      `GET ${HUB}/api/sessions/r1`,
      `PUT ${HUB}/api/sessions/r1/model`,
      `GET ${HUB}/api/messages/m-runner/events`,
    ]);
    fetchMock.mockClear();
    expect((await request(app).get('/api/sessions/r1/background-shells')).body.local).toBe(true);
    expect((await request(app).get('/api/sessions/r1/artifacts')).body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps another session's agent off a runner session", async () => {
    const app = makeApp('s-local');
    expect((await request(app).get('/api/sessions/r1')).body.local).toBe(true);
    expect((await request(app).put('/api/sessions/r1/model').send({})).body.local).toBe(true);
    expect((await request(app).get('/api/messages/m-runner/events')).body.local).toBe(true);
    // Its own local session is local as before.
    expect((await request(app).get('/api/sessions/s-local')).body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // No owner was ever learned for these ids: the runner row alone decides.
  it('passes the Hub 404 on for a runner session deleted there, never the local copy', async () => {
    const app = makeApp();
    const get = await request(app).get('/api/sessions/r-gone');
    expect(get.status).toBe(404);
    expect(get.body.local).toBeUndefined();
    const put = await request(app).put('/api/sessions/r-gone/model').send({ model: 'x' });
    expect(put.status).toBe(404);
    expect(put.body.local).toBeUndefined();
    expect(hubCalls()).toEqual([
      `GET ${HUB}/api/sessions/r-gone`,
      `PUT ${HUB}/api/sessions/r-gone/model`,
    ]);
  });

  it('refuses a runner session whose project is no longer linked, instead of serving the copy', async () => {
    const res = await request(makeApp()).get('/api/sessions/r-orphan');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_unlinked');
    expect(fetchMock).not.toHaveBeenCalled();
    // Its machine-owned surfaces still answer here.
    expect((await request(makeApp()).get('/api/sessions/r-orphan/pollers')).body.local).toBe(true);
  });

  it('serves a true local session and its messages here', async () => {
    const app = makeApp();
    for (const [method, path] of [
      ['get', '/api/sessions/s-local'],
      ['put', '/api/sessions/s-local/model'],
      ['delete', '/api/sessions/s-local'],
      ['get', '/api/messages/m-local/events'],
    ] as const) {
      expect((await request(app)[method](path).send({ model: 'x' })).body.local, path).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
