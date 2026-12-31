import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request } from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
  clearHubGatewayAgents,
  clearHubGatewayNotOwners,
  clearHubGatewayStatuses,
  collectGatewayIds,
  createHubGatewayMiddleware,
  GATEWAY_PROJECT_HEADER,
  hubGatewayFetch,
  isFileRoute,
  resolveRoute,
  HubGatewayError,
  hubGatewayStatus,
  hubGatewayRejectedSignIns,
  hubGatewayTransportStatus,
  setHubGatewayStatus,
  setHubGatewayStatusListener,
  setHubGatewayAgentsListener,
  localAgentId,
  localRedirectLocation,
  lookupGatewayOwners,
  setHubGatewayDb,
  toLocalIds,
  toRemoteIds,
} from './hub-gateway.js';
import { upstreamRequestHeaders } from './preview/preview-proxy.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import type { IncomingMessage } from 'node:http';
import createHubGatewayRoutes from './routes/hub-gateway.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import type { Project } from './types.js';
import type { HubGatewayDeps } from './hub-gateway.js';
import { getStmts } from './db.js';
import { holdLocalForward } from './local-forward-hold.js';
import { dispatchProjectSession, type SessionDispatchDeps } from './routes/session-dispatch.js';
import { stripComments } from '../shared/sourceComments.js';

const HUB_A = 'https://a.example.com';
const HUB_B = 'https://b.example.com';
const NS_A = localAgentId(HUB_A, '');
const NS_B = localAgentId(HUB_B, '');
const KEYS: Record<string, string> = {
  [HUB_A]: 'ahub_secretkeyA0000000000',
  [HUB_B]: 'ahub_secretkeyB0000000000',
};

function linked(id: string, hubUrl: string, remote: string, gateway = true): Project {
  return {
    id,
    name: id,
    cwd: `/tmp/${id}`,
    ahw: `/tmp/${id}`,
    agents: [],
    remoteLink: {
      hubId: `hub-${remote}`,
      hubUrl,
      projectId: remote,
      projectName: remote,
      gitRemoteName: 'agenthub',
      linkedAt: '2026-12-01T00:00:00.000Z',
      gateway,
    },
  } as unknown as Project;
}

let projects: Project[];
let localLists: { projects: unknown[]; agents: unknown[] } | null;
let localSessions: Set<string>;
let runnerSessions: Set<string>;
let sessionProjects: Map<string, string>;
let db: Database.Database;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
let bridgeSignedOut: Set<string>;
const fetchMock = vi.fn();
const realFetch = globalThis.fetch;

type Call = { url: string; method: string; headers: Headers; body: unknown };
function calls(): Call[] {
  return (fetchMock.mock.calls as Array<[string, RequestInit]>).map(([url, init]) => ({
    url,
    method: init.method ?? 'GET',
    headers: new Headers(init.headers),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }));
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** One fake Hub per base URL. `routes` maps `METHOD path` to a handler. */
type Handler = (init: RequestInit, url: URL) => Response | Promise<Response>;
function fakeHubs(routes: Record<string, Record<string, Handler>>) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const hub = routes[u.origin];
    const handler = hub?.[`${init.method ?? 'GET'} ${u.pathname}`];
    if (!handler) return json({ error: 'not found' }, 404);
    return handler(init, u);
  });
}

/** The REST gateway saw this session on local-a's Hub project. */
async function rememberHubSession(id: string) {
  const { rememberGatewayIds } = await import('./hub-gateway.js');
  await rememberGatewayIds(targetOf('local-a'), [{ kind: 'session', id }]);
}

function targetOf(id: string) {
  const project = projects.find((p) => p.id === id)!;
  return { project, link: project.remoteLink! };
}

function makeApp(
  opts: {
    agentCaller?: boolean;
    timeoutMs?: number;
    holdLocalForward?: HubGatewayDeps['holdLocalForward'];
  } = {},
) {
  const app = express();
  // Like the server's global parser, which keeps the exact bytes as rawBody.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  if (opts.agentCaller) {
    app.use((req, _res, next) => {
      (req as Request & { authViaApiKey?: boolean }).authViaApiKey = true;
      next();
    });
  }
  const findProject = (id: string) => projects.find((p) => p.id === id) ?? null;
  app.use(
    createHubGatewayMiddleware(
      {
        findProject,
        getProjects: () => projects,
        hasLocalSession: (id) => localSessions.has(id),
        hasLocalMessage: () => false,
        sessionProjectId: (id) => sessionProjects.get(id) ?? null,
        isRunnerSession: (id) => runnerSessions.has(id),
        ...(opts.holdLocalForward ? { holdLocalForward: opts.holdLocalForward } : {}),
      },
      { timeoutMs: opts.timeoutMs },
    ),
  );
  app.use(createHubGatewayRoutes({ getProjects: () => projects }));
  app.get('/api/projects', (_req, res, next) =>
    localLists ? res.json(localLists.projects) : next(),
  );
  app.get('/api/agents', (_req, res, next) => (localLists ? res.json(localLists.agents) : next()));
  // Stands in for the local routers the gateway passes through to.
  app.use('/api', (req, res) => res.json({ local: true, path: req.originalUrl }));
  return app;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  projects = [
    linked('local-a', HUB_A, 'acme'),
    linked('local-b', HUB_B, 'beta'),
    { id: 'plain', name: 'plain', cwd: '/tmp/plain', agents: [] } as unknown as Project,
  ];
  localSessions = new Set();
  runnerSessions = new Set();
  sessionProjects = new Map();
  bridgeSignedOut = new Set();
  db = new Database(':memory:');
  setHubGatewayDb(db);
  clearHubGatewayStatuses();
  clearHubGatewayNotOwners();
  clearHubGatewayAgents();
  localLists = null;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string, args: { url: string }) => {
      if (op === 'getKey') {
        if (bridgeSignedOut.has(args.url)) {
          const { RemoteHubBridgeError } = await import('./remote-hubs.js');
          throw new RemoteHubBridgeError('signed_out', 'signed out');
        }
        return { url: args.url, hubId: 'h', key: KEYS[args.url] };
      }
      if (op === 'markSignedOut') return {};
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRemoteHubBridge(prevBridge);
  setHubGatewayDb(null);
  db.close();
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('project routes', () => {
  it('reads this project machines from its Hub rather than the bundled local registry', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/desktop-runners': () =>
          json({ runners: [{ machineId: 'mac', machineName: 'Mac', linked: true }] }),
      },
    });
    const res = await request(makeApp()).get('/api/projects/local-a/desktop-runners');
    expect(res.status).toBe(200);
    expect(res.body.runners[0]).toEqual({ machineId: 'mac', machineName: 'Mac', linked: true });
    expect(calls()[0].headers.get('x-api-key')).toBe(KEYS[HUB_A]);
    expect(calls()[0].url).toBe(`${HUB_A}/api/projects/acme/desktop-runners`);
  });
  it('forwards to the linked Hub with its key and rewrites ids both ways', async () => {
    fakeHubs({
      [HUB_A]: {
        'POST /api/projects/acme/board/cards': (init) =>
          json(
            {
              id: 'c1',
              project_id: 'acme',
              title: (JSON.parse(String(init.body)) as { title: string }).title,
              url: '/api/projects/acme/board/cards/c1',
              other: '/api/projects/acme-two/x',
            },
            201,
          ),
      },
    });
    const res = await request(makeApp())
      .post('/api/projects/local-a/board/cards?projectId=local-a')
      .send({ title: 'T', projectId: 'local-a' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: 'c1',
      project_id: 'local-a',
      title: 'T',
      url: '/api/projects/local-a/board/cards/c1',
      other: '/api/projects/acme-two/x',
    });
    const [call] = calls();
    expect(call.url).toBe(`${HUB_A}/api/projects/acme/board/cards?projectId=acme`);
    expect(call.headers.get('x-api-key')).toBe(KEYS[HUB_A]);
    expect(call.body).toEqual({ title: 'T', projectId: 'acme' });
    expect(JSON.stringify(res.body)).not.toContain('ahub_');
  });

  it('routes two projects on two Hubs at once, each to its own Hub', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/wiki': () => json([{ slug: 'a', projectId: 'acme' }]),
      },
      [HUB_B]: {
        'GET /api/projects/beta/wiki': () => json([{ slug: 'b', projectId: 'beta' }]),
      },
    });
    const app = makeApp();
    const [a, b] = await Promise.all([
      request(app).get('/api/projects/local-a/wiki'),
      request(app).get('/api/projects/local-b/wiki'),
    ]);
    expect(a.body).toEqual([{ slug: 'a', projectId: 'local-a' }]);
    expect(b.body).toEqual([{ slug: 'b', projectId: 'local-b' }]);
    const byUrl = Object.fromEntries(calls().map((c) => [c.url, c.headers.get('x-api-key')]));
    expect(byUrl[`${HUB_A}/api/projects/acme/wiki`]).toBe(KEYS[HUB_A]);
    expect(byUrl[`${HUB_B}/api/projects/beta/wiki`]).toBe(KEYS[HUB_B]);
  });

  it('uploads a session artifact with its name and presentation, as the Hub would get it', async () => {
    let seen: { headers: Headers; body: string } | null = null;
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === `${HUB_A}/api/sessions/s-up`) return json({ id: 's-up', agent_id: 'acme-dev' });
      if (url === `${HUB_A}/api/agents`) return json([{ id: 'acme-dev', projectId: 'acme' }]);
      expect(url).toBe(`${HUB_A}/api/sessions/s-up/artifacts`);
      seen = { headers: new Headers(init.headers), body: await new Response(init.body).text() };
      return json({ id: 'art1' }, 201);
    });
    const res = await request(makeApp())
      .post('/api/sessions/s-up/artifacts')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .set('Content-Type', 'text/plain')
      .set('X-Filename', 'report%20q2.txt')
      .set('X-Artifact-Presentation', 'inline')
      .set('Idempotency-Key', 'k1')
      .send('hello artifact');
    expect(res.status).toBe(201);
    expect(seen!.body).toBe('hello artifact');
    expect(seen!.headers.get('x-filename')).toBe('report%20q2.txt');
    expect(seen!.headers.get('x-artifact-presentation')).toBe('inline');
    expect(seen!.headers.get('idempotency-key')).toBe('k1');
    expect(seen!.headers.get('content-type')).toBe('text/plain');
  });

  it('stores a chat attachment on the Hub that owns its session, bytes and name unchanged', async () => {
    await rememberHubSession('hub-s1');
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      seen.push({
        url,
        headers: new Headers(init.headers),
        body: await new Response(init.body).text(),
      });
      return json({ url: '/uploads/x.png', filename: 'x.png' });
    });
    const app = makeApp();
    const image = await request(app)
      .post('/api/upload?sessionId=hub-s1')
      .send({ dataUrl: 'data:image/png;base64,AAAA', filename: 'a.png' });
    expect(image.body).toEqual({ url: '/uploads/x.png', filename: 'x.png' });
    const file = await request(app)
      .post('/api/upload/file?sessionId=hub-s1')
      .set('Content-Type', 'application/pdf')
      .set('X-Filename', 'r%20q.pdf')
      .send(Buffer.from('%PDF-bytes'));
    expect(file.status).toBe(200);
    expect(seen.map((c) => c.url)).toEqual([
      `${HUB_A}/api/upload?sessionId=hub-s1`,
      `${HUB_A}/api/upload/file?sessionId=hub-s1`,
    ]);
    expect(JSON.parse(seen[0].body)).toEqual({
      dataUrl: 'data:image/png;base64,AAAA',
      filename: 'a.png',
    });
    expect(seen[1].body).toBe('%PDF-bytes');
    expect(seen[1].headers.get('x-filename')).toBe('r%20q.pdf');
    expect(seen[1].headers.get('x-api-key')).toBe(KEYS[HUB_A]);
  });

  it('keeps uploads for local and desktop-run sessions, or naming no session, on this server', async () => {
    const { setDesktopRunnerSystemPrompt, clearDesktopRunnerSystemPrompt } =
      await import('./desktop-runner/turn-context.js');
    localSessions.add('local-s');
    await rememberHubSession('runs-here');
    setDesktopRunnerSystemPrompt('runs-here', 'prompt');
    try {
      const app = makeApp();
      for (const path of [
        '/api/upload',
        '/api/upload?sessionId=local-s',
        '/api/upload?sessionId=runs-here',
      ]) {
        const res = await request(app).post(path).send({ dataUrl: 'data:,', filename: 'a.txt' });
        expect(res.body.local, path).toBe(true);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      clearDesktopRunnerSystemPrompt('runs-here');
    }
  });

  it('passes a Hub redirect on without following it', async () => {
    const signed = 'https://bucket.s3.amazonaws.com/a1?X-Amz-Signature=abc';
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-art': () => json({ id: 's-art', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        'GET /api/sessions/s-art/artifacts/a1/content': (_init, u) =>
          u.searchParams.get('redirect') === '1'
            ? new Response(null, { status: 302, headers: { Location: signed } })
            : new Response(null, {
                status: 302,
                headers: { Location: '/api/projects/acme/board?x=1' },
              }),
      },
    });
    const app = makeApp();
    const res = await request(app)
      .get('/api/sessions/s-art/artifacts/a1/content?redirect=1')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(signed);
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('ok');
    // The gateway itself never followed it, so the key went nowhere else.
    expect(calls().every((c) => c.url.startsWith(HUB_A))).toBe(true);
    const forwarded = (fetchMock.mock.calls as Array<[string, RequestInit]>).at(-1)![1];
    expect(forwarded.redirect).toBe('manual');

    // A redirect within the Hub comes back to this server, with local ids.
    const inner = await request(app)
      .get('/api/sessions/s-art/artifacts/a1/content')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .redirects(0);
    expect(inner.status).toBe(302);
    expect(inner.headers.location).toBe('/api/projects/local-a/board?x=1');
  });

  it('loads and saves linked project settings on the Hub while preserving the local link and folder', async () => {
    let preview = { enabled: true };
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme': () => json({ id: 'acme', cwd: '/hub/repo', prEnv: preview }),
        'PATCH /api/projects/acme': (init) => {
          const body = JSON.parse(init.body as string);
          expect(body).toEqual({ prEnv: { enabled: false } });
          preview = body.prEnv;
          return json({ id: 'acme', cwd: '/hub/repo', prEnv: preview });
        },
        'GET /api/projects': () =>
          json([{ id: 'acme', cwd: '/hub/repo', prEnv: preview, agents: [] }]),
      },
      [HUB_B]: { 'GET /api/projects': () => json([]) },
    });
    const app = makeApp();
    const original = structuredClone(projects[0]);
    const before = await request(app).get('/api/projects/local-a/settings');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      id: 'local-a',
      cwd: '/tmp/local-a',
      remoteLink: original.remoteLink,
      prEnv: { enabled: true },
    });
    const saved = await request(app)
      .patch('/api/projects/local-a/settings')
      .send({ prEnv: { enabled: false } });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      id: 'local-a',
      cwd: '/tmp/local-a',
      prEnv: { enabled: false },
    });
    expect(projects[0]).toEqual(original);
    localLists = { projects, agents: [] };
    const list = await request(app).get('/api/projects');
    expect(list.body[0]).toMatchObject({
      id: 'local-a',
      cwd: '/tmp/local-a',
      remoteLink: original.remoteLink,
      prEnv: { enabled: false },
    });
  });

  it('rejects link or local-folder writes through the settings gateway without contacting the Hub', async () => {
    const app = makeApp();
    for (const body of [{ cwd: '/other' }, { remoteLink: null }, { prEnv: {}, cwd: '/other' }]) {
      const res = await request(app).patch('/api/projects/local-a/settings').send(body);
      expect(res.status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serves the default branch sync of a linked project locally', async () => {
    const app = makeApp();
    for (const method of ['get', 'post'] as const) {
      const res = await request(app)[method]('/api/projects/local-a/default-branch-sync');
      expect(res.body.local).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not turn a DELETE of the settings resource into a Hub project deletion', async () => {
    const res = await request(makeApp()).delete('/api/projects/local-a/settings');
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports an offline Hub instead of saving linked settings locally', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    const res = await request(makeApp())
      .patch('/api/projects/local-a/settings')
      .send({ awsEnabled: true });
    expect(res.status).toBe(502);
    expect(projects[0].awsEnabled).toBeUndefined();
  });

  it('keeps the bare project row, unlinked projects and non-gateway links local', async () => {
    projects.push(linked('old-link', HUB_A, 'acme', false));
    const app = makeApp();
    for (const path of [
      '/api/projects/local-a',
      '/api/projects/plain/board',
      '/api/projects/old-link/board',
      '/api/projects/missing/board',
    ]) {
      const res = await request(app).get(path);
      expect(res.body).toEqual({ local: true, path });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does nothing outside the desktop server', async () => {
    process.env.AGENT_HUB_MODE = 'server';
    const res = await request(makeApp()).get('/api/projects/local-a/board');
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('finalize.sh in a desktop-run session', () => {
    const SID = 'cloud-sess-1';
    beforeEach(() => {
      localSessions.add(SID);
      sessionProjects.set(SID, 'local-a');
    });
    afterEach(() => clearDesktopRunnerSystemPrompt(SID));

    it("reads the session's latest run and step output from its Hub", async () => {
      setDesktopRunnerSystemPrompt(SID, 'SYSTEM');
      fakeHubs({
        [HUB_A]: {
          [`GET /api/sessions/${SID}/finalize-runs/latest`]: () =>
            json({ run: { id: 'run-9', project_id: 'acme', phase: 'review' }, steps: [] }),
          'GET /api/projects/acme/finalize/run-9/steps/2/output': () =>
            json({ lines: [{ stream: 'stdout', text: 'ok' }] }),
        },
      });
      const app = makeApp({ agentCaller: true });
      const latest = await request(app)
        .get(`/api/sessions/${SID}/finalize-runs/latest`)
        .set('x-agent-hub-session-id', SID);
      expect(latest.body).toEqual({
        run: { id: 'run-9', project_id: 'local-a', phase: 'review' },
        steps: [],
      });
      const output = await request(app)
        .get('/api/projects/local-a/finalize/run-9/steps/2/output')
        .set('x-agent-hub-session-id', SID);
      expect(output.body).toEqual({ lines: [{ stream: 'stdout', text: 'ok' }] });
      expect(calls().map((c) => new URL(c.url).pathname)).toEqual([
        `/api/sessions/${SID}/finalize-runs/latest`,
        '/api/projects/acme/finalize/run-9/steps/2/output',
      ]);
      expect(calls()[0].headers.get('x-api-key')).toBe(KEYS[HUB_A]);
    });

    it('keeps a session this app never ran a Hub turn for local', async () => {
      // Once a Hub turn ran, the id stays marked, so this test uses its own.
      const local = 'plain-local-sess';
      localSessions.add(local);
      sessionProjects.set(local, 'local-a');
      const app = makeApp({ agentCaller: true });
      const res = await request(app)
        .get(`/api/sessions/${local}/finalize-runs/latest`)
        .set('x-agent-hub-session-id', local);
      expect(res.body).toEqual({
        local: true,
        path: `/api/sessions/${local}/finalize-runs/latest`,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads QA results and screenshots from the Hub, bytes untouched', async () => {
      setDesktopRunnerSystemPrompt(SID, 'SYSTEM');
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);
      fakeHubs({
        [HUB_A]: {
          [`GET /api/sessions/${SID}/finalize-qa`]: () => json({ runId: 'run-9', report: null }),
          [`GET /api/sessions/${SID}/finalize-qa/q1/screenshots/a1`]: () =>
            new Response(png, { headers: { 'content-type': 'image/png' } }),
        },
      });
      const app = makeApp({ agentCaller: true });
      const get = (p: string) => request(app).get(p).set('x-agent-hub-session-id', SID);
      expect((await get(`/api/sessions/${SID}/finalize-qa`)).body).toMatchObject({
        runId: 'run-9',
      });
      const shot = await get(`/api/sessions/${SID}/finalize-qa/q1/screenshots/a1`).buffer(true);
      expect(shot.body).toEqual(png);
      const other = await get('/api/sessions/someone-else/finalize-qa/q1/screenshots/a1');
      expect(other.body).toMatchObject({ local: true });
    });

    it("keeps another session's run, and writes, local", async () => {
      setDesktopRunnerSystemPrompt(SID, 'SYSTEM');
      const app = makeApp({ agentCaller: true });
      const other = await request(app)
        .get('/api/sessions/someone-else/finalize-runs/latest')
        .set('x-agent-hub-session-id', SID);
      expect(other.body).toMatchObject({ local: true });
      const write = await request(app)
        .post('/api/projects/local-a/finalize/run-9/steps/2/output')
        .set('x-agent-hub-session-id', SID)
        .send({});
      expect(write.body).toMatchObject({ local: true });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('the session header without an agent key', () => {
    it("sends a person's Session forward to the Hub, and keeps an agent's local", async () => {
      fakeHubs({
        [HUB_A]: {
          'POST /api/projects/acme/sessions/dispatch': () => json({ sessionId: 'new-1' }, 201),
          'GET /api/projects/acme/board': () => json({ columns: [] }),
        },
      });
      const app = makeApp();
      const forward = await request(app)
        .post('/api/projects/local-a/sessions/dispatch')
        .set('X-Agent-Hub-Session-Id', 'parent-sess')
        .send({ prompt: 'go' });
      expect(forward.status).toBe(201);
      expect(forward.body).toEqual({ sessionId: 'new-1' });

      const agent = await request(app)
        .post('/api/projects/local-a/sessions/dispatch')
        .set('X-Agent-Hub-Session-Id', 'parent-sess')
        .set('x-api-key', 'ahub_spawn')
        .send({ prompt: 'go' });
      expect(agent.body).toMatchObject({ local: true });

      const board = await request(app)
        .get('/api/projects/local-a/board')
        .set('X-Agent-Hub-Session-Id', 'parent-sess');
      expect(board.body).toEqual({ columns: [] });

      expect(calls().map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
        'POST /api/projects/acme/sessions/dispatch',
        'GET /api/projects/acme/board',
      ]);
    });
  });

  describe('agent callers (wrappers in a Local session)', () => {
    it('forwards board, wiki and skill calls and reads of notes and memory to the Hub', async () => {
      fakeHubs({
        [HUB_A]: {
          'GET /api/projects/acme/board': () => json({ columns: [], projectId: 'acme' }),
          'GET /api/projects/acme/wiki/search': () => json({ results: [] }),
          'POST /api/projects/acme/skills': () => json({ id: 'sk' }, 201),
          'GET /api/projects/acme/notes': () => json([]),
          'GET /api/projects/acme/memory': () => json({ memory: '' }),
        },
      });
      const app = makeApp({ agentCaller: true });
      const board = await request(app).get('/api/projects/local-a/board');
      expect(board.body).toEqual({ columns: [], projectId: 'local-a' });
      expect((await request(app).get('/api/projects/local-a/wiki/search?q=x')).status).toBe(200);
      expect((await request(app).post('/api/projects/local-a/skills').send({})).status).toBe(201);
      expect((await request(app).get('/api/projects/local-a/notes')).status).toBe(200);
      expect((await request(app).get('/api/projects/local-a/memory')).status).toBe(200);
      expect(calls().map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
        'GET /api/projects/acme/board',
        'GET /api/projects/acme/wiki/search',
        'POST /api/projects/acme/skills',
        'GET /api/projects/acme/notes',
        'GET /api/projects/acme/memory',
      ]);
      expect(calls()[0].headers.get('x-api-key')).toBe(KEYS[HUB_A]);
    });

    it('keeps every other path local, and notes and memory read-only', async () => {
      const app = makeApp({ agentCaller: true });
      for (const [method, path] of [
        ['get', '/api/projects/local-a/sessions'],
        ['get', '/api/projects/local-a/settings'],
        ['post', '/api/projects/local-a/notes'],
        ['get', '/api/projects/local-a/memory/x'],
        ['get', '/api/projects/local-a/board/%2e%2e'],
        ['get', '/api/sessions/s1'],
        ['get', '/api/projects'],
      ] as const) {
        const res = await request(app)[method](path);
        expect(res.body.local).toBe(true);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not send an agent's decision on acceptance cases, which the Hub would take for the person's", async () => {
      const app = makeApp({ agentCaller: true });
      for (const path of ['approve', 'Not-Needed/']) {
        const res = await request(app)
          .post(`/api/projects/local-a/board/cards/c1/acceptance-cases/${path}`)
          .send({});
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('person_only');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not let an agent decide what caused an escaped defect', async () => {
      const app = makeApp({ agentCaller: true });
      const link = '/api/projects/local-a/board/cards/c1/escaped-defects/l1';
      for (const call of [
        request(app).post(`${link}/confirm`),
        request(app).put(`${link}/cause`).send({ causeCardId: 'c2' }),
        request(app).delete(link),
        request(app).post(`${link}/proposed-case`),
        request(app).delete(`${link}/proposed-case`),
      ]) {
        const res = await call;
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('person_only');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not let an agent decide on a proposed check', async () => {
      const app = makeApp({ agentCaller: true });
      for (const action of ['approve', 'Dismiss/']) {
        const res = await request(app).post(`/api/projects/local-a/check-proposals/c1/${action}`);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('person_only');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('tells the Hub whether the window or an agent sent a call, whatever the caller claims', async () => {
      fakeHubs({ [HUB_A]: { 'POST /api/projects/acme/board/phases/p1/run': () => json({}) } });
      const run = (app: express.Express) =>
        request(app).post('/api/projects/local-a/board/phases/p1/run');
      await run(makeApp());
      await run(makeApp({ agentCaller: true })).set('x-agent-hub-gateway-caller', 'person');
      await run(makeApp()).set('x-agent-hub-session-id', 'agent-session');
      expect(calls().map((c) => c.headers.get('x-agent-hub-gateway-caller'))).toEqual([
        'person',
        'agent',
        'agent',
      ]);
    });

    it('does not let an agent choose who approves the acceptance cases of its session', async () => {
      const res = await request(makeApp({ agentCaller: true }))
        .patch('/api/sessions/s1')
        .send({ acceptance_case_approval: 'auto' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('person_only');
      const project = await request(makeApp({ agentCaller: true }))
        .patch('/api/projects/local-a')
        .send({ acceptanceCases: 'off' });
      expect(project.status).toBe(403);
      expect(project.body.code).toBe('person_only');
      for (const path of ['', '/settings']) {
        const signals = await request(makeApp({ agentCaller: true }))
          .patch(`/api/projects/local-a${path}`)
          .send({ signals: { sources: { logIssues: { fileCards: true } } } });
        expect(signals.status).toBe(403);
        expect(signals.body.code).toBe('person_only');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("links a card a Local session creates to its Hub session id, and drops any other session's id", async () => {
      const { setDesktopRunnerSystemPrompt, clearDesktopRunnerSystemPrompt } =
        await import('./desktop-runner/turn-context.js');
      setDesktopRunnerSystemPrompt('hub-sess-1', 'prompt');
      clearDesktopRunnerSystemPrompt('hub-sess-1');
      fakeHubs({
        [HUB_A]: {
          'POST /api/projects/acme/board/cards': () => json({ id: 'c1' }, 201),
          'POST /api/projects/acme/board/epics': () => json({ id: 'e1' }, 201),
          'PUT /api/projects/acme/board/cards/c1': () => json({ id: 'c1' }),
        },
      });
      const app = makeApp({ agentCaller: true });
      await request(app)
        .post('/api/projects/local-a/board/cards')
        .set('X-Agent-Hub-Session-Id', 'hub-sess-1')
        .send({ title: 't' });
      await request(app)
        .post('/api/projects/local-a/board/epics')
        .set('X-Agent-Hub-Session-Id', 'hub-sess-1')
        .send({ title: 'e' });
      await request(app)
        .put('/api/projects/local-a/board/cards/c1')
        .set('X-Agent-Hub-Session-Id', 'plain-local-session')
        .send({ title: 'u', sessionId: 'plain-local-session' });
      const sent = calls();
      expect(sent[0].body).toEqual({ title: 't', session_id: 'hub-sess-1' });
      expect(sent[1].body).toEqual({ title: 'e', sessionId: 'hub-sess-1' });
      expect(sent[2].body).toEqual({ title: 'u' });
      expect(sent.every((c) => !c.headers.has('x-agent-hub-session-id'))).toBe(true);
    });

    it('sends a legacy link still waiting for migration to its Hub, and keeps unlinked projects local', async () => {
      projects.push(linked('legacy', HUB_A, 'old', false));
      fakeHubs({
        [HUB_A]: {
          'GET /api/projects/old/board': () => json({ columns: [] }),
          'POST /api/projects/old/wiki': () => json({ ok: true }),
        },
      });
      const app = makeApp({ agentCaller: true });
      expect((await request(app).get('/api/projects/plain/board')).body.local).toBe(true);
      expect((await request(app).get('/api/projects/legacy/board')).body).toEqual({ columns: [] });
      expect((await request(app).post('/api/projects/legacy/wiki').send({})).body).toEqual({
        ok: true,
      });
      // The UI still reads a legacy project's own data until it migrates.
      expect((await request(makeApp()).get('/api/projects/legacy/board')).body.local).toBe(true);
      expect(calls().map((c) => c.url)).toEqual([
        `${HUB_A}/api/projects/old/board`,
        `${HUB_A}/api/projects/old/wiki`,
      ]);
    });
  });

  it('refuses dot segments', async () => {
    const app = makeApp();
    for (const path of [
      '/api/projects/local-a/board/%2e%2e%2fsecrets',
      '/api/projects/local-a/board%2F..%2Fsecrets',
      '/api/sessions/%2e%2e',
    ]) {
      const res = await request(app).get(path);
      expect(res.body.local).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards only safe headers each way', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/pulls': () =>
          json([], 200, {
            'Set-Cookie': 'hub=1',
            'X-Api-Key': 'leak',
            Authorization: 'Bearer x',
            ETag: '"v1"',
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Retry-After': '5',
          }),
      },
    });
    const res = await request(makeApp())
      .get('/api/projects/local-a/pulls')
      .set('Cookie', 'local=1')
      .set('Authorization', 'Bearer local');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['x-api-key']).toBeUndefined();
    expect(res.headers['authorization']).toBeUndefined();
    expect(res.headers.etag).toBe('"v1"');
    expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['retry-after']).toBe('5');
    const [call] = calls();
    expect(call.headers.get('cookie')).toBeNull();
    expect(call.headers.get('authorization')).toBeNull();
  });
});

describe('session, agent and message routing', () => {
  describe('Session forward cards pressed in the window', () => {
    const dispatch = '/api/projects/local-a/sessions/dispatch';
    const started = () => json({ sessionId: 'new', agentId: 'dev' }, 201);

    it('sends a forward pressed in a Hub session to the Hub, naming that session', async () => {
      fakeHubs({ [HUB_A]: { 'POST /api/projects/acme/sessions/dispatch': started } });
      const app = makeApp();
      const res = await request(app)
        .post(dispatch)
        .set('X-Agent-Hub-Session-Id', 'hub-sess-1')
        .send({ prompt: 'p' });
      expect(res.status).toBe(201);
      expect(calls()).toHaveLength(1);
      expect(calls()[0].headers.get('x-agent-hub-session-id')).toBe('hub-sess-1');
      expect(calls()[0].body).toEqual({ prompt: 'p' });
    });

    it('sends a forward pressed in a runner row to the Hub that owns it', async () => {
      fakeHubs({ [HUB_A]: { 'POST /api/projects/acme/sessions/dispatch': started } });
      localSessions.add('runner-1');
      runnerSessions.add('runner-1');
      const res = await request(makeApp())
        .post(dispatch)
        .set('X-Agent-Hub-Session-Id', 'runner-1')
        .send({ prompt: 'p' });
      expect(res.status).toBe(201);
      expect(calls()[0].headers.get('x-agent-hub-session-id')).toBe('runner-1');
    });

    it('keeps a forward pressed in a Local session on this computer', async () => {
      localSessions.add('local-1');
      const res = await request(makeApp())
        .post(dispatch)
        .set('X-Agent-Hub-Session-Id', 'local-1')
        .send({ prompt: 'p' });
      expect(res.body).toEqual({ local: true, path: dispatch });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps a Local chat's card for a local agent on this computer", async () => {
      localSessions.add('local-1');
      const res = await request(makeApp())
        .post(dispatch)
        .set('X-Agent-Hub-Session-Id', 'local-1')
        .send({ prompt: 'p', agentId: 'dev', idempotencyKey: 'session-forward:local-1:m:f:0' });
      expect(res.body).toEqual({ local: true, path: dispatch });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe("a Local chat's card picked for the Hub", () => {
      const key = 'session-forward:local-1:m:f:0';
      const body = { prompt: 'p', agentId: `${NS_A}dev`, idempotencyKey: key };
      function holder(result: 'held' | 'busy' | 'started' = 'held') {
        const settled: unknown[] = [];
        const claimed: Array<[string, string]> = [];
        const hold: HubGatewayDeps['holdLocalForward'] = (chat, k) => {
          claimed.push([chat, k]);
          if (result === 'busy') return { kind: 'busy' };
          if (result === 'started') {
            return {
              kind: 'started',
              started: {
                sessionId: 'hub-s-0',
                agentId: `${NS_A}dev`,
                projectId: 'local-a',
                name: 'n',
                mode: 'manual',
              },
            };
          }
          return { kind: 'held', record: (started) => settled.push(started) };
        };
        return { hold, settled, claimed };
      }

      beforeEach(() => localSessions.add('local-1'));

      it('starts it on the Hub and records the Hub session against the card here', async () => {
        fakeHubs({
          [HUB_A]: {
            'POST /api/projects/acme/sessions/dispatch': () =>
              json(
                {
                  sessionId: 'hub-s-1',
                  agentId: 'dev',
                  projectId: 'acme',
                  name: 'n',
                  mode: 'review',
                },
                201,
              ),
          },
        });
        const h = holder();
        const res = await request(makeApp({ holdLocalForward: h.hold }))
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'local-1')
          .send(body);
        expect(res.status).toBe(201);
        expect(res.body.sessionId).toBe('hub-s-1');
        expect(res.body.agentId).toBe(`${NS_A}dev`);
        expect(calls()).toHaveLength(1);
        expect(calls()[0].body).toEqual({ prompt: 'p', agentId: 'dev', idempotencyKey: key });
        // A Local session's id means nothing on the Hub.
        expect(calls()[0].headers.get('x-agent-hub-session-id')).toBeNull();
        expect(h.claimed).toEqual([['local-1', key]]);
        expect(h.settled).toEqual([
          {
            sessionId: 'hub-s-1',
            agentId: `${NS_A}dev`,
            projectId: 'local-a',
            name: 'n',
            mode: 'review',
          },
        ]);
      });

      it('keeps the card held, and does not retry, when the Hub refuses it', async () => {
        fakeHubs({
          [HUB_A]: {
            'POST /api/projects/acme/sessions/dispatch': () => json({ error: 'no' }, 400),
          },
        });
        const h = holder();
        const res = await request(makeApp({ holdLocalForward: h.hold }))
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'local-1')
          .send(body);
        expect(res.status).toBe(400);
        await new Promise((r) => setTimeout(r, 50));
        expect(h.settled).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      describe('with the real hold and local dispatch', () => {
        const owner = 'owner-gw';
        const realHold: HubGatewayDeps['holdLocalForward'] = (chat, k) =>
          holdLocalForward(
            {
              ...getStmts(),
              getSession: {
                get: (id: string) => (id === chat ? { owner_user_id: owner } : undefined),
              },
            } as unknown as Parameters<typeof holdLocalForward>[0],
            chat,
            k,
          );
        const localStart = (k: string) =>
          dispatchProjectSession({ stmts: getStmts() } as unknown as SessionDispatchDeps, {
            project: { id: 'local-a', agents: [] } as unknown as Project,
            ownerUserId: owner,
            callingSession: undefined,
            body: { prompt: 'p', agentId: 'dev', idempotencyKey: k },
          });

        const press = (app: ReturnType<typeof makeApp>, k: string) =>
          request(app)
            .post(dispatch)
            .set('X-Agent-Hub-Session-Id', 'local-1')
            .send({ ...body, idempotencyKey: k });

        it('never lets this computer start a card whose Hub start may have committed', async () => {
          // The Hub commits the start but its answer is lost; the next press is
          // then refused before the Hub reads the key (access revoked).
          const k = 'session-forward:local-1:lost404:f:0';
          let attempts = 0;
          fakeHubs({
            [HUB_A]: {
              'POST /api/projects/acme/sessions/dispatch': () => {
                attempts += 1;
                if (attempts === 1) throw new TypeError('fetch failed');
                return json({ error: 'Project not found' }, 404);
              },
            },
          });
          const app = makeApp({ holdLocalForward: realHold });
          await press(app, k);
          expect((await press(app, k)).status).toBe(404);
          // Auto start or a This computer press is refused, not started here.
          const out = localStart(k);
          expect(out.status).toBe(409);
          expect(out.body.code).toBe('dispatch_in_progress');
        });

        it('sends nothing of its own after an older attempt fails behind a newer refused press', async () => {
          const k = 'session-forward:local-1:race:f:0';
          let attempts = 0;
          let failOlder!: () => void;
          const olderFails = new Promise<void>((r) => (failOlder = r));
          fakeHubs({
            [HUB_A]: {
              'POST /api/projects/acme/sessions/dispatch': async () => {
                attempts += 1;
                if (attempts === 1) {
                  // Still in flight when the newer press is decided.
                  await olderFails;
                  throw new TypeError('fetch failed');
                }
                if (attempts === 2) return json({ error: 'no' }, 400);
                return json({ sessionId: 'stale', agentId: 'dev', projectId: 'acme' }, 201);
              },
            },
          });
          const app = makeApp({ holdLocalForward: realHold });
          const older = press(app, k).then((r) => r);
          await vi.waitFor(() => expect(attempts).toBe(1));
          expect((await press(app, k)).status).toBe(400);
          failOlder();
          await older;
          await new Promise((r) => setTimeout(r, 100));
          // No retry chain exists to send a third start.
          expect(attempts).toBe(2);
          expect(localStart(k).status).toBe(409);
          const row = getStmts().getSessionDispatchKey.get(owner, k) as {
            session_id: string | null;
          };
          expect(row.session_id).toBeNull();
        });
      });

      it('keeps the hold when the window goes before the Hub answers, and records the Hub session', async () => {
        // The Hub commits the start, but answers only after the window closed the request.
        let answer!: () => void;
        const answered = new Promise<void>((r) => (answer = r));
        fakeHubs({
          [HUB_A]: {
            'POST /api/projects/acme/sessions/dispatch': async () => {
              await answered;
              return json({ sessionId: 'hub-s-2', agentId: 'dev', projectId: 'acme' }, 201);
            },
          },
        });
        const h = holder();
        const server = makeApp({ holdLocalForward: h.hold }).listen(0);
        try {
          const { port } = server.address() as AddressInfo;
          const req = http.request({
            host: '127.0.0.1',
            port,
            path: dispatch,
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-agent-hub-session-id': 'local-1' },
          });
          req.on('error', () => {});
          req.end(JSON.stringify(body));
          await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
          req.destroy();
          await new Promise((r) => setTimeout(r, 50));
          // Gone window, no answer yet: the card is still held, never released.
          expect(h.settled).toEqual([]);
          answer();
          await vi.waitFor(() => expect(h.settled).toHaveLength(1));
          expect(h.settled[0]).toMatchObject({ sessionId: 'hub-s-2', agentId: `${NS_A}dev` });
        } finally {
          server.close();
        }
      });

      it('keeps the hold when the Hub answer is lost, and records the session the next press gets', async () => {
        let attempts = 0;
        fakeHubs({
          [HUB_A]: {
            'POST /api/projects/acme/sessions/dispatch': () => {
              attempts += 1;
              // The first start commits on the Hub, but its answer never arrives.
              if (attempts === 1) throw new TypeError('fetch failed');
              return json({ sessionId: 'hub-s-3', agentId: 'dev', projectId: 'acme' }, 200);
            },
          },
        });
        const h = holder();
        const app = makeApp({ holdLocalForward: h.hold });
        const send = () =>
          request(app).post(dispatch).set('X-Agent-Hub-Session-Id', 'local-1').send(body);
        expect((await send()).status).toBeGreaterThanOrEqual(500);
        await new Promise((r) => setTimeout(r, 50));
        // Nothing is sent on the person's behalf.
        expect(attempts).toBe(1);
        expect(h.settled).toEqual([]);
        // Pressing Hub again: the Hub's idempotency key answers with its session.
        expect((await send()).status).toBe(200);
        expect(h.settled).toHaveLength(1);
        expect(h.settled[0]).toMatchObject({ sessionId: 'hub-s-3' });
      });

      it('keeps the hold while the Hub says the start is still deciding', async () => {
        fakeHubs({
          [HUB_A]: {
            'POST /api/projects/acme/sessions/dispatch': () =>
              json({ error: 'busy', code: 'dispatch_in_progress' }, 409),
          },
        });
        const h = holder();
        await request(makeApp({ holdLocalForward: h.hold }))
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'local-1')
          .send(body);
        expect(h.settled).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      it('answers from the hold without calling the Hub when the card already started', async () => {
        const h = holder('started');
        const res = await request(makeApp({ holdLocalForward: h.hold }))
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'local-1')
          .send(body);
        expect(res.status).toBe(200);
        expect(res.body.sessionId).toBe('hub-s-0');
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('refuses while another start of the card is in flight', async () => {
        const h = holder('busy');
        const res = await request(makeApp({ holdLocalForward: h.hold }))
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'local-1')
          .send(body);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('dispatch_in_progress');
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("refuses an agent of another Hub than the project's", async () => {
        const h = holder();
        const res = await request(makeApp({ holdLocalForward: h.hold }))
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'local-1')
          .send({ ...body, agentId: `${NS_B}dev` });
        expect(res.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(h.claimed).toEqual([]);
      });
    });

    it("sends a Hub chat's card to the Hub, a This computer pick included", async () => {
      fakeHubs({ [HUB_A]: { 'POST /api/projects/acme/sessions/dispatch': started } });
      const res = await request(makeApp())
        .post(dispatch)
        .set('X-Agent-Hub-Session-Id', 'hub-sess-1')
        .send({
          prompt: 'p',
          agentId: `${NS_A}dev`,
          runner: { kind: 'desktop', machineId: 'mac-1' },
        });
      expect(res.status).toBe(201);
      expect(calls()[0].body).toEqual({
        prompt: 'p',
        agentId: 'dev',
        runner: { kind: 'desktop', machineId: 'mac-1' },
      });
      expect(calls()[0].headers.get('x-agent-hub-session-id')).toBe('hub-sess-1');
    });

    it("keeps an agent's dispatch local, as before", async () => {
      for (const app of [makeApp({ agentCaller: true }), makeApp()]) {
        const res = await request(app)
          .post(dispatch)
          .set('X-Agent-Hub-Session-Id', 'hub-sess-1')
          .set('x-api-key', 'k')
          .send({ prompt: 'p' });
        expect(res.body.local).toBe(true);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("sends Finalize on a linked project's Local session to its Hub, target branch included", async () => {
    let sent: unknown;
    fakeHubs({
      [HUB_A]: {
        'POST /api/projects/acme/sessions/hub-local-1/finalize': (init) => {
          sent = JSON.parse(String(init.body));
          return json({ ok: true, runId: 'r1' });
        },
      },
    });
    const res = await request(makeApp())
      .post('/api/projects/local-a/sessions/hub-local-1/finalize')
      .send({ automation: 'merge', targetBranch: 'release/2' });
    expect(res.body).toEqual({ ok: true, runId: 'r1' });
    expect(sent).toEqual({ automation: 'merge', targetBranch: 'release/2' });
    expect(calls().map((c) => c.url)).toEqual([
      `${HUB_A}/api/projects/acme/sessions/hub-local-1/finalize`,
    ]);
  });

  it('routes a session id seen in an earlier Hub response', async () => {
    fakeHubs({
      [HUB_B]: {
        'GET /api/projects/beta/sessions': () =>
          json([{ id: 's-b', agent_id: 'beta-dev', project_id: 'beta' }]),
        'GET /api/sessions/s-b/messages': () =>
          json([{ id: 'm1', session_id: 's-b', role: 'user', content: 'hi' }]),
        'GET /api/messages/m1/events': () => json([]),
      },
    });
    const app = makeApp();
    await request(app).get('/api/projects/local-b/sessions').expect(200);
    const msgs = await request(app).get('/api/sessions/s-b/messages');
    expect(msgs.body[0].content).toBe('hi');
    await request(app).get('/api/messages/m1/events').expect(200);
    expect(calls().map((c) => c.url)).toEqual([
      `${HUB_B}/api/projects/beta/sessions`,
      `${HUB_B}/api/sessions/s-b/messages`,
      `${HUB_B}/api/messages/m1/events`,
    ]);
  });

  it('finds an unknown session on a cold start by asking each linked Hub', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme', engine: 'claude' }]),
      },
      [HUB_B]: {
        'GET /api/sessions/s-cold': () => json({ id: 's-cold', agent_id: 'beta-dev' }),
        'GET /api/agents': () => json([{ id: 'beta-dev', projectId: 'beta', engine: 'claude' }]),
        'PATCH /api/sessions/s-cold': () => json({ ok: true }),
      },
    });
    const app = makeApp();
    const res = await request(app).patch('/api/sessions/s-cold').send({ name: 'x' });
    expect(res.body).toEqual({ ok: true });
    expect(calls().at(-1)?.url).toBe(`${HUB_B}/api/sessions/s-cold`);
    expect(calls().at(-1)?.method).toBe('PATCH');

    // Remembered: the next call goes straight to the Hub.
    fetchMock.mockClear();
    await request(app).patch('/api/sessions/s-cold').send({ name: 'y' });
    expect(calls().map((c) => c.url)).toEqual([`${HUB_B}/api/sessions/s-cold`]);
  });

  it("sends a runner copy's settings and Finalize runs to its Hub, machine surfaces stay local", async () => {
    localSessions.add('r1');
    runnerSessions.add('r1');
    sessionProjects.set('r1', 'local-a');
    await rememberHubSession('r1');
    let patched: unknown;
    fakeHubs({
      [HUB_A]: {
        'PATCH /api/sessions/r1': (init) => {
          patched = JSON.parse(String(init.body));
          // The Hub's own wire row: it never knows this computer's runner rows.
          return json({
            id: 'r1',
            agent_id: 'dev',
            use_worktree: 1,
            finalize_automation: 'merge',
            hub_runner_session: false,
          });
        },
        'GET /api/sessions/r1/finalize-runs/latest': () => json({ run: null }),
      },
    });
    const app = makeApp();
    const res = await request(app).patch('/api/sessions/r1').send({ automation: 'merge' });
    expect(res.body).toMatchObject({ id: 'r1', finalize_automation: 'merge' });
    // Clients merge this over the local row, so the marker must survive.
    expect(res.body.hub_runner_session).toBe(true);
    expect(patched).toEqual({ automation: 'merge' });
    await request(app).get('/api/sessions/r1/finalize-runs/latest').expect(200);
    expect(calls().map((c) => `${c.method} ${c.url}`)).toEqual([
      `PATCH ${HUB_A}/api/sessions/r1`,
      `GET ${HUB_A}/api/sessions/r1/finalize-runs/latest`,
    ]);

    // Machine-owned surfaces keep using the local row.
    fetchMock.mockClear();
    expect((await request(app).get('/api/sessions/r1/background-shells')).body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps settings of a plain local session local', async () => {
    localSessions.add('s-local');
    fakeHubs({});
    const res = await request(makeApp())
      .patch('/api/sessions/s-local')
      .send({ automation: 'merge' });
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps local sessions and unknown ids local', async () => {
    localSessions.add('s-local');
    fakeHubs({});
    const app = makeApp();
    expect((await request(app).get('/api/sessions/s-local')).body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await request(app).get('/api/sessions/nowhere')).body.local).toBe(true);
  });

  it('honours the project header', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-x': () => json({ id: 's-x', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme', engine: 'claude' }]),
      },
    });
    const app = makeApp();
    const res = await request(app).get('/api/sessions/s-x').set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.body).toEqual({ id: 's-x', agent_id: `${NS_A}acme-dev` });
    // Ownership is confirmed on the hinted Hub once, then the call is forwarded.
    expect(calls().map((c) => c.url)).toEqual([
      `${HUB_A}/api/sessions/s-x`,
      `${HUB_A}/api/agents`,
      `${HUB_A}/api/sessions/s-x`,
    ]);
    fetchMock.mockClear();
    await request(app).get('/api/sessions/s-x').set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(calls().map((c) => c.url)).toEqual([`${HUB_A}/api/sessions/s-x`]);

    fetchMock.mockClear();
    const local = await request(app).get('/api/sessions/s-y').set(GATEWAY_PROJECT_HEADER, 'plain');
    expect(local.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps agent ids without the Hub namespace local', async () => {
    fakeHubs({});
    const res = await request(makeApp()).post('/api/agents/dev/sessions').send({});
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives identical agent ids on two Hubs distinct local ids and routes each to its Hub', async () => {
    const created: string[] = [];
    localLists = {
      projects: [
        { id: 'local-a', agents: [] },
        { id: 'local-b', agents: [] },
      ],
      agents: [],
    };
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects': () =>
          json([{ id: 'acme', agents: [{ id: 'dev', projectId: 'acme' }] }]),
        'POST /api/agents/dev/sessions': () => (
          created.push('a'),
          json({ id: 's-a', agent_id: 'dev' }, 201)
        ),
        'GET /api/sessions/s-a': () => json({ id: 's-a', agent_id: 'dev' }),
      },
      [HUB_B]: {
        'GET /api/projects': () =>
          json([{ id: 'beta', agents: [{ id: 'dev', projectId: 'beta' }] }]),
        'POST /api/agents/dev/sessions': () => (
          created.push('b'),
          json({ id: 's-b', agent_id: 'dev' }, 201)
        ),
        'GET /api/sessions/s-b': () => json({ id: 's-b', agent_id: 'dev' }),
      },
    });
    const app = makeApp();
    // What the UI loads: each project's agents, with ids unique on this machine.
    const list = await request(app).get('/api/projects');
    const ids = list.body.map((p: { agents: Array<{ id: string }> }) => p.agents[0].id);
    expect(ids).toEqual([`${NS_A}dev`, `${NS_B}dev`]);

    // Open each agent and start a session, with no project header.
    const b = await request(app).post(`/api/agents/${ids[1]}/sessions`).send({ agentId: ids[1] });
    expect(b.status).toBe(201);
    expect(b.body).toEqual({ id: 's-b', agent_id: `${NS_B}dev` });
    const a = await request(app).post(`/api/agents/${ids[0]}/sessions`).send({});
    expect(a.body).toEqual({ id: 's-a', agent_id: `${NS_A}dev` });
    expect(created).toEqual(['b', 'a']);
    const postB = calls().find((c) => c.url === `${HUB_B}/api/agents/dev/sessions`);
    expect(postB?.body).toEqual({ agentId: 'dev' });

    // Each new session is then read from its own Hub.
    fetchMock.mockClear();
    await request(app).get('/api/sessions/s-a').expect(200);
    await request(app).get('/api/sessions/s-b').expect(200);
    expect(calls().map((c) => c.url)).toEqual([
      `${HUB_A}/api/sessions/s-a`,
      `${HUB_B}/api/sessions/s-b`,
    ]);
  });

  it('lists agents by project and rewrites agent references in bodies and queries', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/agents': () =>
          json([
            { id: 'acme-dev', projectId: 'acme', engine: 'claude' },
            { id: 'other-dev', projectId: 'other', engine: 'claude' },
          ]),
        'POST /api/projects/acme/board/cards': (init) =>
          json({ id: 'c1', ...(JSON.parse(String(init.body)) as object) }, 201),
        'GET /api/projects/acme/skills': (_init, u) =>
          json({ agentId: u.searchParams.get('agentId') }),
      },
    });
    const app = makeApp();
    const list = await request(app).get('/api/agents?projectId=local-a');
    expect(list.body).toEqual([{ id: `${NS_A}acme-dev`, projectId: 'local-a', engine: 'claude' }]);
    const card = await request(app)
      .post('/api/projects/local-a/board/cards')
      .send({ title: 'T', agent_id: `${NS_A}acme-dev`, agentIds: [`${NS_A}acme-dev`] });
    expect(calls().at(-1)?.body).toEqual({
      title: 'T',
      agent_id: 'acme-dev',
      agentIds: ['acme-dev'],
    });
    expect(card.body).toMatchObject({ agent_id: `${NS_A}acme-dev` });
    const skills = await request(app).get(`/api/projects/local-a/skills?agentId=${NS_A}acme-dev`);
    expect(calls().at(-1)?.url).toBe(`${HUB_A}/api/projects/acme/skills?agentId=acme-dev`);
    expect(skills.body).toEqual({ agentId: `${NS_A}acme-dev` });
  });

  it("hands each linked project's Hub agents to the agents listener before answering", async () => {
    localLists = { projects: [], agents: [] };
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects': () =>
          json([{ id: 'acme', agents: [{ id: 'acme-reviewer', role: 'reviewer' }] }]),
      },
      // The Hub no longer lists this project: nothing to mirror.
      [HUB_B]: { 'GET /api/projects': () => json([]) },
    });
    const seen: Array<[string, unknown]> = [];
    setHubGatewayAgentsListener(async (target, agents) => {
      seen.push([target.project.id, agents]);
    });
    try {
      await request(makeApp()).get('/api/projects').expect(200);
    } finally {
      setHubGatewayAgentsListener(null);
    }
    expect(seen).toEqual([['local-a', [{ id: 'acme-reviewer', role: 'reviewer' }]]]);
  });

  it("lists a linked project's Hub agents in the project and agent lists", async () => {
    localLists = {
      projects: [
        { id: 'local-a', name: 'local-a', agents: [{ id: 'stale-local' }] },
        { id: 'plain', name: 'plain', agents: [{ id: 'p-dev', projectId: 'plain' }] },
      ],
      agents: [
        { id: 'stale-local', projectId: 'local-a' },
        { id: 'p-dev', projectId: 'plain' },
      ],
    };
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects': () =>
          json([
            {
              id: 'acme',
              name: 'Acme',
              agents: [{ id: 'hub-dev', name: 'Hub Dev', projectId: 'acme', cwd: '/srv/acme' }],
            },
            { id: 'other', agents: [{ id: 'not-mine', projectId: 'other' }] },
          ]),
        'POST /api/agents/hub-dev/sessions': () => json({ id: 's-h', agent_id: 'hub-dev' }, 201),
      },
      [HUB_B]: { 'GET /api/projects': () => json([{ id: 'beta', agents: [] }]) },
    });
    const app = makeApp();
    const list = await request(app).get('/api/projects');
    const a = list.body.find((p: { id: string }) => p.id === 'local-a');
    expect(a.agents).toEqual([
      {
        id: `${NS_A}hub-dev`,
        name: 'Hub Dev',
        projectId: 'local-a',
        projectName: 'local-a',
        cwd: '/tmp/local-a',
        ahw: '/tmp/local-a',
      },
      { id: 'stale-local', projectId: 'local-a', local: true },
    ]);
    expect(list.body.find((p: { id: string }) => p.id === 'plain').agents).toEqual([
      { id: 'p-dev', projectId: 'plain' },
    ]);

    const agents = await request(app).get('/api/agents');
    expect(agents.body.map((x: { id: string }) => x.id)).toEqual([
      'p-dev',
      `${NS_A}hub-dev`,
      'stale-local',
    ]);

    const created = await request(app).post(`/api/agents/${NS_A}hub-dev/sessions`).send({});
    expect(created.status).toBe(201);
    expect(calls().at(-1)?.url).toBe(`${HUB_A}/api/agents/hub-dev/sessions`);
  });

  it("handles another project's agent on the same Hub (a session advisor) both ways", async () => {
    projects.push(linked('local-c', HUB_A, 'gamma'));
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-adv': () =>
          json({
            id: 's-adv',
            agent_id: 'acme-dev',
            agents: [
              { participantId: 'p1', id: 'acme-dev', projectId: 'acme' },
              { participantId: 'p2', id: 'g-dev', projectId: 'gamma' },
            ],
            links: ['/api/projects/gamma/board'],
          }),
        'POST /api/sessions/s-adv/agents': (init) => json(JSON.parse(String(init.body)), 201),
        'PATCH /api/agents/g-dev': () => json({ id: 'g-dev', projectId: 'gamma' }),
        'GET /api/sessions/s-adv/messages': () => json([]),
        'GET /api/agents': () =>
          json([
            { id: 'acme-dev', projectId: 'acme' },
            { id: 'g-dev', projectId: 'gamma' },
          ]),
      },
    });
    const app = makeApp();
    const session = await request(app)
      .get('/api/sessions/s-adv')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(session.status).toBe(200);
    expect(session.body.agents).toEqual([
      { participantId: 'p1', id: `${NS_A}acme-dev`, projectId: 'local-a' },
      { participantId: 'p2', id: `${NS_A}g-dev`, projectId: 'local-c' },
    ]);
    expect(session.body.links).toEqual(['/api/projects/local-c/board']);

    // The advisor's id works on its own, and adding it sends the Hub's id.
    const agent = await request(app).patch(`/api/agents/${NS_A}g-dev`).send({});
    expect(agent.body).toEqual({ id: `${NS_A}g-dev`, projectId: 'local-c' });
    const added = await request(app)
      .post('/api/sessions/s-adv/agents')
      .send({ agentId: `${NS_A}g-dev`, projectId: 'local-c' });
    expect(calls().at(-1)?.body).toEqual({ agentId: 'g-dev', projectId: 'gamma' });
    expect(added.body).toEqual({ agentId: `${NS_A}g-dev`, projectId: 'local-c' });
  });

  it('returns hub_offline for an agent whose Hub cannot be asked', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const res = await request(makeApp()).get(`/api/agents/${NS_B}dev/sessions`);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'hub_offline', projectId: 'local-b' });
  });

  it('creates an agent in a linked project on its Hub, then starts a session with it', async () => {
    let hubAgents = [{ id: 'acme-dev', projectId: 'acme' }];
    localLists = { projects: [{ id: 'local-a', agents: [] }], agents: [] };
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects': () => json([{ id: 'acme', agents: hubAgents }]),
        'POST /api/agents': (init) => {
          const body = JSON.parse(String(init.body)) as { id: string; projectId: string };
          hubAgents = [...hubAgents, { id: body.id, projectId: body.projectId }];
          return json({ id: body.id, projectId: body.projectId, name: 'Writer' }, 201);
        },
        'POST /api/agents/writer/sessions': () => json({ id: 's-w', agent_id: 'writer' }, 201),
      },
    });
    const app = makeApp();
    // Lists are cached before the create.
    await request(app).get('/api/projects').expect(200);

    const created = await request(app)
      .post('/api/agents')
      .send({ id: 'writer', projectId: 'local-a', name: 'Writer' });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: `${NS_A}writer`, projectId: 'local-a', name: 'Writer' });
    expect(calls().at(-1)?.body).toEqual({ id: 'writer', projectId: 'acme', name: 'Writer' });

    const list = await request(app).get('/api/projects');
    expect(list.body[0].agents.map((a: { id: string }) => a.id)).toEqual([
      `${NS_A}acme-dev`,
      `${NS_A}writer`,
    ]);

    const session = await request(app).post(`/api/agents/${created.body.id}/sessions`).send({});
    expect(session.status).toBe(201);
    expect(session.body).toEqual({ id: 's-w', agent_id: `${NS_A}writer` });
    expect(calls().at(-1)?.url).toBe(`${HUB_A}/api/agents/writer/sessions`);
  });

  it('keeps creating an agent in an unlinked project local', async () => {
    fakeHubs({});
    const res = await request(makeApp()).post('/api/agents').send({ id: 'p2', projectId: 'plain' });
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends an unseen id to the hinted project without asking every Hub', async () => {
    fakeHubs({
      [HUB_B]: {
        'GET /api/sessions/s-new2': () => json({ id: 's-new2', agent_id: 'beta-dev' }),
        'GET /api/agents': () => json([{ id: 'beta-dev', projectId: 'beta', engine: 'claude' }]),
      },
    });
    const res = await request(makeApp())
      .get('/api/sessions/s-new2')
      .set(GATEWAY_PROJECT_HEADER, 'local-b');
    expect(res.body).toEqual({ id: 's-new2', agent_id: `${NS_B}beta-dev` });
    expect(calls().every((c) => c.url.startsWith(HUB_B))).toBe(true);
  });

  it('routes a known id to its owner even when the UI shows another project', async () => {
    fakeHubs({
      [HUB_B]: {
        'GET /api/projects/beta/sessions': () => json([{ id: 's-b2', agent_id: 'beta-dev' }]),
        'GET /api/sessions/s-b2': () => json({ id: 's-b2' }),
      },
    });
    const app = makeApp();
    await request(app).get('/api/projects/local-b/sessions').expect(200);
    const res = await request(app).get('/api/sessions/s-b2').set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.body).toEqual({ id: 's-b2' });
  });
});

describe('Hub-level surfaces', () => {
  const PATHS: Array<[method: 'get' | 'post' | 'put' | 'delete', path: string]> = [
    ['get', '/api/me/reminders?status=all'],
    ['post', '/api/me/reminders'],
    ['get', '/api/me/todos'],
    ['get', '/api/me/server-agent/offers?status=open'],
    ['post', '/api/me/hub-session'],
    ['put', '/api/me/hub-model'],
    ['get', '/api/me/notification-preferences'],
    ['get', '/api/me/approvals'],
    ['get', '/api/notifications/unread-count'],
    ['post', '/api/notifications/read-all'],
    ['get', '/api/google/gmail/threads?max=5'],
    ['get', '/api/auth/google/status'],
    ['get', '/api/chat/channels'],
    ['post', '/api/chat/channels/c1/messages'],
    // Site policy and summaries follow the same Hub as the approvals they judge.
    ['get', '/api/me/approval-rules'],
    ['delete', '/api/me/approval-rules/r1'],
    ['get', '/api/me/browser-profiles'],
    ['put', '/api/me/browser-profiles/p1/domain-policies/example.com'],
    ['get', '/api/me/dashboard'],
    ['get', '/api/me/work'],
  ];

  it('forwards each prefix to the Hub of the project the UI shows, as the signed-in user', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      json({ from: new URL(url).origin, projectId: 'acme' }),
    );
    const app = makeApp();
    for (const [method, path] of PATHS) {
      const res = await request(app)[method](path).set(GATEWAY_PROJECT_HEADER, 'local-a').send({});
      expect(res.status, path).toBe(200);
      // Same path on the Hub; ids in the answer are made local.
      expect(res.body, path).toEqual({ from: HUB_A, projectId: 'local-a' });
    }
    const sent = calls();
    expect(
      sent.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`),
    ).toEqual(PATHS.map(([m, p]) => `${m.toUpperCase()} ${p}`));
    for (const c of sent) {
      expect(c.url.startsWith(`${HUB_A}/`)).toBe(true);
      expect(c.headers.get('x-api-key')).toBe(KEYS[HUB_A]);
    }
  });

  it('switches Hub with the project header', async () => {
    fetchMock.mockImplementation(async (url: string) => json({ from: new URL(url).origin }));
    const app = makeApp();
    const a = await request(app).get('/api/me/reminders').set(GATEWAY_PROJECT_HEADER, 'local-a');
    const b = await request(app).get('/api/me/reminders').set(GATEWAY_PROJECT_HEADER, 'local-b');
    expect(a.body).toEqual({ from: HUB_A });
    expect(b.body).toEqual({ from: HUB_B });
  });

  it("sends a Hub project's voice audio to its Hub, bytes untouched, and keeps a local project's here", async () => {
    fetchMock.mockImplementation(async () => json({ transcript: 'hello' }));
    const app = makeApp();
    const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff]);
    const res = await request(app)
      .post('/api/transcribe')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .set('Content-Type', 'audio/webm')
      .send(audio);
    expect(res.body).toEqual({ transcript: 'hello' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${HUB_A}/api/transcribe`);
    expect(new Headers(init.headers).get('content-type')).toBe('audio/webm');
    expect(new Headers(init.headers).get('x-api-key')).toBe(KEYS[HUB_A]);
    const sent = Buffer.from(await new Response(init.body as BodyInit).arrayBuffer());
    expect(sent.equals(audio)).toBe(true);

    fetchMock.mockClear();
    const local = await request(app)
      .post('/api/transcribe')
      .set(GATEWAY_PROJECT_HEADER, 'plain')
      .set('Content-Type', 'audio/webm')
      .send(audio);
    expect(local.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers locally for a local project, no project, an unknown project or a non-gateway link', async () => {
    projects.push(linked('not-gateway', HUB_A, 'old', false));
    const app = makeApp();
    for (const [method, path] of PATHS) {
      for (const hint of ['plain', null, 'missing', 'not-gateway']) {
        const req = request(app)[method](path);
        const res = await (hint ? req.set(GATEWAY_PROJECT_HEADER, hint) : req).send({});
        expect(res.body.local, `${path} ${hint}`).toBe(true);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the picker groups, all-project rules and the Google OAuth callback local', async () => {
    const app = makeApp();
    for (const path of [
      '/api/me/project-groups',
      '/api/me/rules',
      '/api/me',
      '/api/auth/google/callback?code=x',
      '/api/chatty',
    ]) {
      const res = await request(app).get(path).set(GATEWAY_PROJECT_HEADER, 'local-a');
      expect(res.body.local, path).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never forwards an agent caller', async () => {
    const app = makeApp({ agentCaller: true });
    for (const [method, path] of PATHS) {
      const res = await request(app)[method](path).set(GATEWAY_PROJECT_HEADER, 'local-a').send({});
      expect(res.body.local, path).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps an offline Hub to hub_offline and a dead sign-in to hub_auth, never a local 401', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const app = makeApp();
    const off = await request(app).get('/api/me/reminders').set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(off.status).toBe(502);
    expect(off.body).toMatchObject({ code: 'hub_offline', projectId: 'local-a' });

    fakeHubs({ [HUB_B]: { 'GET /api/notifications': () => json({ error: 'no' }, 401) } });
    const rejected = await request(app)
      .get('/api/notifications')
      .set(GATEWAY_PROJECT_HEADER, 'local-b');
    expect(rejected.status).toBe(422);
    expect(rejected.body).toMatchObject({ code: 'hub_auth', projectId: 'local-b' });

    bridgeSignedOut.add(HUB_A);
    const signedOut = await request(app)
      .get('/api/chat/channels')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(signedOut.status).toBe(422);
    expect(signedOut.body).toMatchObject({ code: 'hub_auth', projectId: 'local-a' });
  });

  it('does not attribute sessions named in other Hub-level answers to the shown project', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/notifications': () =>
          json({ notifications: [{ id: 'n1', session_id: 'elsewhere-s', agent_id: 'x' }] }),
      },
    });
    const res = await request(makeApp())
      .get('/api/notifications')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.status).toBe(200);
    expect(await lookupGatewayOwners('session', 'elsewhere-s')).toEqual([]);
  });

  it('names the Server Agent alike in session and agent, so its session lists come from that Hub', async () => {
    const hubAgent = { id: '__hub_assistant__', name: 'Server Agent', projectId: '__hub__' };
    fakeHubs({
      [HUB_A]: {
        'GET /api/me/hub-session': () =>
          json({
            session: { id: 'hub-s1', agent_id: '__hub_assistant__', engine: 'claude-code' },
            agent: hubAgent,
          }),
        'GET /api/agents/__hub_assistant__/sessions': () =>
          json([{ id: 'hub-s1', agent_id: '__hub_assistant__' }]),
        'GET /api/agents/__hub_assistant__/archived-sessions': () => json([]),
      },
    });
    const app = makeApp();
    const res = await request(app)
      .get('/api/me/hub-session')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    const agentId = `${NS_A}__hub_assistant__`;
    expect(res.body.agent.id).toBe(agentId);
    expect(res.body.session.agent_id).toBe(agentId);

    const sessions = await request(app)
      .get(`/api/agents/${encodeURIComponent(res.body.agent.id)}/sessions`)
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(sessions.body).toEqual([{ id: 'hub-s1', agent_id: agentId }]);
    const archived = await request(app)
      .get(`/api/agents/${encodeURIComponent(res.body.agent.id)}/archived-sessions`)
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(archived.status).toBe(200);
    expect(calls().map((c) => `${new URL(c.url).origin}${new URL(c.url).pathname}`)).toEqual([
      `${HUB_A}/api/me/hub-session`,
      `${HUB_A}/api/agents/__hub_assistant__/sessions`,
      `${HUB_A}/api/agents/__hub_assistant__/archived-sessions`,
    ]);
  });

  it('learns the Server Agent session it hands out, so its calls reach that Hub', async () => {
    fakeHubs({
      [HUB_A]: {
        'POST /api/me/hub-session': () =>
          json({ session: { id: 'hub-s1', agent_id: 'server-agent' } }),
        'GET /api/sessions/hub-s1/messages': () => json([]),
      },
    });
    const app = makeApp();
    const res = await request(app)
      .post('/api/me/hub-session')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.body.session.agent_id).toBe(`${NS_A}server-agent`);
    const msgs = await request(app).get('/api/sessions/hub-s1/messages');
    expect(msgs.status).toBe(200);
    expect(calls().map((c) => new URL(c.url).pathname)).toEqual([
      '/api/me/hub-session',
      '/api/sessions/hub-s1/messages',
    ]);
  });
});

describe('PR actions on an Agent Hub-hosted PR', () => {
  it('sends a merge of a linked project PR to its Hub as the signed-in user, prUrl unchanged', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      json({ ok: true, method: 'agenthub', from: new URL(url).origin }),
    );
    const res = await request(makeApp())
      .post('/api/pr/merge')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .send({ prUrl: '/projects/acme/pulls/3152', mergeMethod: 'squash' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, method: 'agenthub', from: HUB_A });
    const [sent] = calls();
    expect(sent.url).toBe(`${HUB_A}/api/pr/merge`);
    expect(sent.headers.get('x-api-key')).toBe(KEYS[HUB_A]);
    expect(sent.body).toEqual({ prUrl: '/projects/acme/pulls/3152', mergeMethod: 'squash' });
  });

  it('finds the Hub by the remote project id when no project is shown, for reads too', async () => {
    fetchMock.mockImplementation(async (url: string) => json({ from: new URL(url).origin }));
    const res = await request(makeApp())
      .get('/api/pr/status')
      .query({ prUrl: '/projects/beta/pulls/7' });
    expect(res.body).toEqual({ from: HUB_B });
    expect(calls()[0].url).toBe(`${HUB_B}/api/pr/status?prUrl=%2Fprojects%2Fbeta%2Fpulls%2F7`);
  });

  it('keeps GitHub PRs, unlinked ids and unlinked local projects local', async () => {
    projects.push({ id: 'acme', name: 'acme', cwd: '/tmp/acme', agents: [] } as unknown as Project);
    const app = makeApp();
    for (const prUrl of [
      'https://github.com/o/r/pull/1',
      '/projects/nowhere/pulls/1',
      '/projects/acme/pulls/1',
    ]) {
      const res = await request(app).post('/api/pr/merge').send({ prUrl });
      expect(res.body.local, prUrl).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks for the project when two Hubs link the same remote id', async () => {
    projects.push(linked('local-c', HUB_B, 'acme'));
    const res = await request(makeApp())
      .post('/api/pr/close')
      .send({ prUrl: '/projects/acme/pulls/1' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('project_ambiguous');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never forwards for an agent caller', async () => {
    const res = await request(makeApp({ agentCaller: true }))
      .post('/api/pr/merge')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .send({ prUrl: '/projects/acme/pulls/1' });
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('file bodies', () => {
  it('keeps a JSON Google Chat attachment byte for byte, both ways', async () => {
    const file = '{"projectId":"local-a","agent_id":"' + NS_A + 'dev"}';
    let sent = '';
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/content')) {
        return new Response(file, { headers: { 'Content-Type': 'application/json' } });
      }
      sent = await new Response(init.body).text();
      return json({ attachmentDataRef: { resourceName: 'r1' } });
    });
    const app = makeApp();
    await request(app)
      .post('/api/google/chat/spaces/AAA/attachments')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .set('Content-Type', 'application/json')
      .set('X-Filename', 'data.json')
      .send(file);
    expect(sent).toBe(file);
    const down = await request(app)
      .get('/api/google/chat/spaces/AAA/messages/m1/attachments/a1/content')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(down.text).toBe(file);
  });

  it('treats every raw-body route the gateway forwards as a file route', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = new URL('.', import.meta.url).pathname;
    const sources = [
      ...readdirSync(`${dir}routes`).map((f) => `${dir}routes/${f}`),
      ...readdirSync(dir).map((f) => `${dir}${f}`),
    ].filter((f) => f.endsWith('.ts') && !f.includes('.test.'));
    const RAW_ROUTE_RE =
      /(?:router|app)\.(post|put|patch)\(\s*'([^']+)',\s*(?:[^,]*,\s*)?express\.raw/g;
    const found: Array<[string, string]> = [];
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes('express.raw')) continue;
      for (const m of stripComments(file, text).matchAll(RAW_ROUTE_RE)) {
        found.push([m[1].toUpperCase(), m[2].replace(/:[A-Za-z]+/g, 'x')]);
      }
    }
    expect(found.length).toBeGreaterThan(3);
    localSessions = new Set();
    await rememberHubSession('x');
    const deps = {
      findProject: (id: string) =>
        projects.find((p) => p.id === id) ?? (id === 'x' ? projects[0] : null),
      getProjects: () => projects,
      hasLocalSession: () => false,
      hasLocalMessage: () => false,
    };
    for (const [method, path] of found) {
      const [pathname, search = ''] = path.split('?');
      const route = await resolveRoute(
        deps,
        method,
        pathname,
        new URLSearchParams(search || 'sessionId=x'),
        'local-a',
      ).catch(() => null);
      if (!route) continue;
      expect(isFileRoute(method, route.path), `${method} ${path}`).toBe(true);
    }
  });
});

describe('errors', () => {
  it('returns hub_offline per project when the Hub does not answer', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const res = await request(makeApp()).get('/api/projects/local-a/board');
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      code: 'hub_offline',
      projectId: 'local-a',
      hub: 'a.example.com',
    });
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('offline');
  });

  it('returns hub_auth when the Hub rejects the key or there is no sign-in', async () => {
    fakeHubs({ [HUB_A]: { 'GET /api/projects/acme/board': () => json({ error: 'no' }, 401) } });
    const app = makeApp();
    const res = await request(app).get('/api/projects/local-a/board');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'hub_auth', projectId: 'local-a' });

    bridgeSignedOut.add(HUB_B);
    const res2 = await request(app).get('/api/projects/local-b/board');
    expect(res2.status).toBe(422);
    expect(res2.body).toMatchObject({ code: 'hub_auth', projectId: 'local-b' });
    expect(hubGatewayStatus(targetOf('local-b'))).toBe('signed_out');
  });

  it('returns hub_offline on a cold lookup when a Hub cannot be asked', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith(HUB_A)) return json({ error: 'not found' }, 404);
      throw new TypeError('fetch failed');
    });
    const res = await request(makeApp()).get('/api/sessions/s-cold2/messages');
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'hub_offline', projectId: 'local-b' });
  });

  it('returns hub_auth on a cold lookup when a Hub rejects the sign-in', async () => {
    fakeHubs({
      [HUB_A]: { 'GET /api/sessions/s-cold3': () => json({ error: 'no' }, 401) },
    });
    bridgeSignedOut.add(HUB_B);
    const res = await request(makeApp()).get('/api/sessions/s-cold3');
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('hub_auth');
    expect(['local-a', 'local-b']).toContain(res.body.projectId);
  });

  it('falls through to the local server when every Hub says the id is not theirs', async () => {
    fakeHubs({});
    const res = await request(makeApp()).get('/api/sessions/s-none');
    expect(res.body.local).toBe(true);
  });

  it('bounds cold discovery and forwarding by one deadline for the request', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (url.startsWith(HUB_A)) return Promise.resolve(json({ error: 'not found' }, 404));
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const started = Date.now();
    const res = await request(makeApp({ timeoutMs: 150 })).get('/api/sessions/s-slow');
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'hub_offline', projectId: 'local-b' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('reaches a known owner when the hinted Hub is down', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith(HUB_A)) throw new TypeError('fetch failed');
      if (url === `${HUB_B}/api/projects/beta/sessions`)
        return json([{ id: 's-b9', agent_id: 'x' }]);
      if (url === `${HUB_B}/api/sessions/s-b9`) return json({ id: 's-b9' });
      return json({ error: 'not found' }, 404);
    });
    const app = makeApp();
    await request(app).get('/api/projects/local-b/sessions').expect(200);
    const res = await request(app).get('/api/sessions/s-b9').set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 's-b9' });
  });

  it('reaches a known owner within the deadline when the hinted Hub hangs', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (url.startsWith(HUB_A)) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      if (url === `${HUB_B}/api/projects/beta/sessions`)
        return Promise.resolve(json([{ id: 's-b10', agent_id: 'x' }]));
      if (url === `${HUB_B}/api/sessions/s-b10`) return Promise.resolve(json({ id: 's-b10' }));
      return Promise.resolve(json({ error: 'not found' }, 404));
    });
    const app = makeApp({ timeoutMs: 800 });
    await request(app).get('/api/projects/local-b/sessions').expect(200);
    const started = Date.now();
    const res = await request(app)
      .get('/api/sessions/s-b10')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 's-b10' });
    expect(Date.now() - started).toBeLessThan(600);
  });

  it("returns the hinted Hub's error when no other Hub has the id", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith(HUB_A)) throw new TypeError('fetch failed');
      return json({ error: 'not found' }, 404);
    });
    const res = await request(makeApp())
      .get('/api/sessions/s-none2')
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'hub_offline', projectId: 'local-a' });
  });

  it('passes other Hub errors through', async () => {
    fakeHubs({
      [HUB_A]: { 'GET /api/projects/acme/board/cards/x': () => json({ error: 'nope' }, 403) },
    });
    const res = await request(makeApp()).get('/api/projects/local-a/board/cards/x');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'nope' });
  });

  it('gives up at the deadline instead of hanging', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const started = Date.now();
    const err = await hubGatewayFetch(
      { project: projects[0], link: projects[0].remoteLink! },
      '/api/projects/acme/board',
      {},
      { timeoutMs: 50 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubGatewayError);
    expect((err as HubGatewayError).code).toBe('hub_offline');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('never writes a key to a response or a log line', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const app = makeApp();
    fetchMock.mockRejectedValueOnce(new Error(`boom ${KEYS[HUB_A]}`));
    const r1 = await request(app).get('/api/projects/local-a/board');
    fakeHubs({ [HUB_A]: { 'GET /api/projects/acme/board': () => json({ error: 'x' }, 401) } });
    const r2 = await request(app).get('/api/projects/local-a/board');
    for (const r of [r1, r2]) {
      expect(r.text).not.toContain(KEYS[HUB_A]);
      expect(JSON.stringify(r.headers)).not.toContain(KEYS[HUB_A]);
    }
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain('ahub_');
    }
  });
});

describe('relinking', () => {
  function relink(id: string, hubUrl: string, remote: string) {
    const p = projects.find((x) => x.id === id)!;
    p.remoteLink = { ...p.remoteLink!, hubUrl, projectId: remote };
  }

  it('keeps an agent id naming the same Hub agent after relinking on that Hub', async () => {
    const patched: string[] = [];
    fakeHubs({
      [HUB_A]: {
        'PATCH /api/agents/dev': () => (
          patched.push('dev'),
          json({ id: 'dev', projectId: 'acme' })
        ),
      },
    });
    const app = makeApp();
    await request(app).patch(`/api/agents/${NS_A}dev`).send({}).expect(200);
    relink('local-a', HUB_A, 'other');
    // Same Hub, same agent: the id still names it, never another Hub's `dev`.
    const res = await request(app).patch(`/api/agents/${NS_A}dev`).send({});
    expect(res.body).toEqual({ id: `${NS_A}dev`, projectId: 'acme' });
    expect(patched).toEqual(['dev', 'dev']);
  });

  it('does not send an agent id to another Hub after relinking there', async () => {
    const patched: string[] = [];
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects': () =>
          json([{ id: 'acme', agents: [{ id: 'dev', projectId: 'acme' }] }]),
        'PATCH /api/agents/dev': () => (patched.push('a'), json({ hub: 'a' })),
      },
      [HUB_B]: {
        'GET /api/projects': () =>
          json([
            { id: 'beta', agents: [{ id: 'beta-dev', projectId: 'beta' }] },
            { id: 'gamma', agents: [{ id: 'dev', projectId: 'gamma' }] },
          ]),
        'PATCH /api/agents/dev': () => (patched.push('b'), json({ hub: 'b' })),
      },
    });
    projects = projects.filter((p) => p.id !== 'local-b');
    const app = makeApp();
    await request(app).patch(`/api/agents/${NS_A}dev`).send({}).expect(200);
    relink('local-a', HUB_B, 'beta');
    const res = await request(app).patch(`/api/agents/${NS_A}dev`).send({});
    expect(res.body.local).toBe(true);
    expect(patched).toEqual(['a']);
  });

  it('follows a session to the local project that links its Hub project now', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/sessions': () => json([{ id: 's-1', agent_id: 'dev' }]),
        'GET /api/sessions/s-1': () => json({ id: 's-1' }),
      },
    });
    const app = makeApp();
    await request(app).get('/api/projects/local-a/sessions').expect(200);
    relink('local-a', HUB_A, 'gone');
    projects.push(linked('local-c', HUB_A, 'acme'));
    fetchMock.mockClear();
    await request(app).get('/api/sessions/s-1').expect(200);
    expect(calls().map((c) => c.url)).toEqual([`${HUB_A}/api/sessions/s-1`]);
  });

  it('forgets the status and the cached agents of the old link', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects': () =>
          json([
            { id: 'acme', agents: [{ id: 'acme-dev', projectId: 'acme' }] },
            { id: 'other', agents: [{ id: 'other-dev', projectId: 'other' }] },
          ]),
      },
    });
    localLists = { projects: [{ id: 'local-a', agents: [] }], agents: [] };
    const app = makeApp();
    let list = await request(app).get('/api/projects');
    expect(list.body[0].agents.map((a: { id: string }) => a.id)).toEqual([`${NS_A}acme-dev`]);
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await request(app).get('/api/projects/local-a/board');
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('offline');

    relink('local-a', HUB_A, 'other');
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('unknown');
    list = await request(app).get('/api/projects');
    expect(list.body[0].agents.map((a: { id: string }) => a.id)).toEqual([`${NS_A}other-dev`]);
  });
});

describe('status route and helpers', () => {
  it('lists linked projects with their last status', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const app = makeApp();
    await request(app).get('/api/projects/local-a/board');
    const res = await request(app).get('/api/local/hub-gateway/projects');
    expect(res.body.projects).toEqual([
      {
        projectId: 'local-a',
        hub: 'a.example.com',
        hubUrl: HUB_A,
        remoteProjectId: 'acme',
        status: 'offline',
        rejectedSignIns: [],
      },
      {
        projectId: 'local-b',
        hub: 'b.example.com',
        hubUrl: HUB_B,
        remoteProjectId: 'beta',
        status: 'unknown',
        rejectedSignIns: [],
      },
    ]);
  });

  it('ignores a rejection of a key a new sign-in replaced, and retries with the new key', async () => {
    {
      const target = { project: projects[0], link: projects[0].remoteLink! };
      setHubGatewayStatus(target, 'signed_out', 'live', 'old');
      let hubId = 'old';
      const marked: string[] = [];
      setRemoteHubBridge({
        available: () => true,
        request: (async (op: string, args: { url: string; hubId?: string }) => {
          if (op === 'getKey') return { url: args.url, hubId, key: `key-${hubId}` };
          if (op === 'markSignedOut') {
            marked.push(args.hubId ?? '');
            return {};
          }
          throw new Error(`unexpected op ${op}`);
        }) as RemoteHubBridge['request'],
      });
      fakeHubs({
        [HUB_A]: {
          'GET /api/projects/acme/board': (init) => {
            if (new Headers(init.headers).get('X-API-Key') === 'key-new') return json({ ok: 1 });
            // The person signs in while the old key's request is out.
            hubId = 'new';
            return json({ error: 'no' }, 401);
          },
        },
      });
      const res = await request(makeApp()).get('/api/projects/local-a/board');
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(marked).toEqual(['old']);
      // Only the live rejection of the old key is held.
      expect(hubGatewayRejectedSignIns(target)).toEqual(['old']);
      expect(hubGatewayTransportStatus(target, 'rest')).toBe('ok');
    }
  });

  it('names the rejected sign-in and tells the UI when another key is rejected', () => {
    const events: Array<[string, string, string[]]> = [];
    try {
      const target = { project: projects[0], link: projects[0].remoteLink! };
      setHubGatewayStatusListener((id, status, ids) => events.push([id, status, ids]));
      setHubGatewayStatus(target, 'signed_out', 'live', 'h1');
      // The person signs in again (h2) and that key is refused too, with no ok between.
      setHubGatewayStatus(target, 'signed_out', 'live', 'h2');
      setHubGatewayStatus(target, 'signed_out', 'rest', 'h2');
      expect(hubGatewayRejectedSignIns(target)).toEqual(['h2']);
      expect(events).toEqual([
        ['local-a', 'signed_out', ['h1']],
        ['local-a', 'signed_out', ['h2']],
      ]);
      setHubGatewayStatus(target, 'ok', 'live');
      setHubGatewayStatus(target, 'ok', 'rest');
      expect(hubGatewayRejectedSignIns(target)).toEqual([]);
      expect(events.at(-1)).toEqual(['local-a', 'ok', []]);
    } finally {
      setHubGatewayStatusListener(null);
    }
  });

  it('rewrites nested ids and leaves other projects alone', () => {
    const target = { project: projects[0], link: projects[0].remoteLink! };
    expect(
      toLocalIds(
        { items: [{ projectId: 'acme' }, { projectId: 'zeta' }], link: '/api/projects/acme?x=1' },
        target,
      ),
    ).toEqual({
      items: [{ projectId: 'local-a' }, { projectId: 'zeta' }],
      link: '/api/projects/local-a?x=1',
    });
    expect(toRemoteIds({ project_id: 'local-a' }, target)).toEqual({ project_id: 'acme' });
  });

  it('collects session and message ids', () => {
    const ids = collectGatewayIds([
      { id: 's1', agent_id: 'a1' },
      { id: 'c1', session_id: 's2' },
      { id: 'm1', session_id: 's1', role: 'user' },
    ]);
    expect(ids).toEqual(
      expect.arrayContaining([
        { kind: 'session', id: 's1' },
        { kind: 'session', id: 's2' },
        { kind: 'message', id: 'm1' },
      ]),
    );
    expect(ids.some((i) => i.id === 'a1')).toBe(false);
  });

  it('maps Hub redirect locations under a path prefix', () => {
    const p = linked('pref', 'https://hub.example.com/hub', 'acme');
    const scope = [{ project: p, link: p.remoteLink! }];
    expect(localRedirectLocation('/hub/api/projects/acme/x', scope)).toBe('/api/projects/pref/x');
    expect(localRedirectLocation('https://hub.example.com/other/y', scope)).toBeNull();
    expect(localRedirectLocation('https://cdn.example.net/f', scope)).toBe(
      'https://cdn.example.net/f',
    );
  });

  it('leaves user content and other sites alone, rewriting only navigation paths', async () => {
    const text = 'See /api/projects/local-a/board and https://x.example/api/projects/local-a/y';
    const remoteText = 'See /api/projects/acme/board and https://x.example/api/projects/acme/y';
    fakeHubs({
      [HUB_A]: {
        'PUT /api/projects/acme/wiki/page': (init) => json(JSON.parse(String(init.body))),
        'GET /api/projects/acme/board/cards/c1': () =>
          json({
            id: 'c1',
            description: remoteText,
            url: '/api/projects/acme/board/cards/c1',
            links: ['/api/projects/acme/wiki/x', 'https://x.example/api/projects/acme/z'],
            sessionUrl: 'https://a.example.com/#/projects/acme',
          }),
      },
    });
    const app = makeApp();
    await request(app).put('/api/projects/local-a/wiki/page').send({ content: text });
    expect(calls().at(-1)?.body).toEqual({ content: text });

    const card = await request(app).get('/api/projects/local-a/board/cards/c1');
    expect(card.body).toEqual({
      id: 'c1',
      description: remoteText,
      url: '/api/projects/local-a/board/cards/c1',
      links: ['/api/projects/local-a/wiki/x', 'https://x.example/api/projects/acme/z'],
      sessionUrl: 'https://a.example.com/#/projects/acme',
    });
  });

  it('passes JSON files through byte for byte, both ways', async () => {
    const file = '{ "agentId": "dev",\n  "projectId": "acme", "url": "/api/projects/acme/x" }\n';
    let uploaded: string | null = null;
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-f': () => json({ id: 's-f', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        'GET /api/sessions/s-f/artifacts/a1/content': () =>
          new Response(file, { headers: { 'Content-Type': 'application/json' } }),
        'GET /api/projects/acme/wiki-files/w1/download': () =>
          new Response(file, { headers: { 'Content-Type': 'application/json' } }),
        'GET /api/projects/acme/transfer/export': () =>
          new Response(file, {
            headers: {
              'Content-Type': 'application/json',
              'Content-Disposition': 'attachment; filename="x.json"',
            },
          }),
        'POST /api/projects/acme/wiki-files': async (init) => {
          uploaded = await new Response(init.body).text();
          return json({ id: 'w2' }, 201);
        },
      },
    });
    const app = makeApp();
    const raw = (r: request.Test) =>
      r.buffer(true).parse((res, cb) => {
        let data = '';
        res.on('data', (c: Buffer) => (data += c.toString('utf8')));
        res.on('end', () => cb(null, data));
      });
    const artifact = await raw(
      request(app)
        .get('/api/sessions/s-f/artifacts/a1/content')
        .set(GATEWAY_PROJECT_HEADER, 'local-a'),
    );
    expect(artifact.body).toBe(file);
    const wiki = await raw(request(app).get('/api/projects/local-a/wiki-files/w1/download'));
    expect(wiki.body).toBe(file);
    const exported = await raw(request(app).get('/api/projects/local-a/transfer/export'));
    expect(exported.body).toBe(file);

    await request(app)
      .post('/api/projects/local-a/wiki-files')
      .set('Content-Type', 'application/json')
      .send(file)
      .expect(201);
    expect(uploaded).toBe(file);
  });

  it("passes the previewed app's own JSON through both ways", async () => {
    const appBody = '{"agentId":"dev","projectId":"local-a","url":"/api/projects/local-a/x"}';
    const appAnswer = '{"agentId":"dev","projectId":"acme","url":"/api/projects/acme/x"}';
    let received: string | null = null;
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-p': () => json({ id: 's-p', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        'POST /api/sessions/s-p/preview/proxy/api/save': async (init) => {
          received = await new Response(init.body).text();
          return new Response(appAnswer, { headers: { 'Content-Type': 'application/json' } });
        },
      },
    });
    const res = await request(makeApp())
      .post('/api/sessions/s-p/preview/proxy/api/save')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .set('Content-Type', 'application/json')
      .send(appBody)
      .buffer(true)
      .parse((r, cb) => {
        let data = '';
        r.on('data', (c: Buffer) => (data += c.toString('utf8')));
        r.on('end', () => cb(null, data));
      });
    expect(received).toBe(appBody);
    expect(res.body).toBe(appAnswer);
  });

  it('ends the response when the Hub stream fails part way', async () => {
    const enc = new TextEncoder();
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/events': () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(enc.encode('data: one\n\n'));
                setTimeout(() => c.error(new Error('connection reset')), 20);
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
      },
    });
    const app = makeApp();
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const outcome = await new Promise<string>((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/projects/local-a/events`, (res) => {
          let data = '';
          res.on('data', (c: Buffer) => (data += c.toString()));
          res.on('end', () => resolve(`end:${data}`));
          res.on('error', () => resolve(`error:${data}`));
          res.on('close', () => resolve(`close:${data}`));
        });
        req.on('error', () => resolve('request-error'));
      });
      expect(outcome).toMatch(/data: one/);
      await vi.waitFor(() => expect(hubGatewayStatus(targetOf('local-a'))).toBe('offline'));
    } finally {
      server.close();
    }
  });

  it('cancels the Hub stream when the client goes away', async () => {
    const enc = new TextEncoder();
    let cancelled!: () => void;
    const wasCancelled = new Promise<void>((r) => (cancelled = r));
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/events': () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(enc.encode('data: one\n\n'));
              },
              cancel() {
                cancelled();
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
      },
    });
    const server = makeApp().listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const req = http.get(`http://127.0.0.1:${port}/api/projects/local-a/events`, (res) => {
        res.once('data', () => req.destroy());
      });
      req.on('error', () => {});
      await wasCancelled;
    } finally {
      server.close();
    }
  });

  it('never hands the Hub key to the previewed app, and keeps the preview signed in', async () => {
    const appSaw: Array<Record<string, string | string[]>> = [];
    const hubSaw: Headers[] = [];
    const previewPath = '/api/sessions/s-pv/preview/proxy/';
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-pv': () => json({ id: 's-pv', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        'POST /api/sessions/s-pv/preview/ticket': () => json({ ticket: 't-1' }),
        [`GET ${previewPath}`]: (init, u) => {
          const headers = new Headers(init.headers);
          hubSaw.push(headers);
          // The Hub's own proxy turns what it received into the app's request.
          const msg = { headers: Object.fromEntries(headers) } as unknown as IncomingMessage;
          appSaw.push(upstreamRequestHeaders(msg, '127.0.0.1', 5173));
          const first = u.searchParams.get('ticket') === 't-1';
          return new Response('<html>app</html>', {
            headers: {
              'Content-Type': 'text/html',
              ...(first
                ? {
                    'Set-Cookie':
                      'ahpv_s=tok; Path=/api/sessions/s-pv/preview/proxy/; Domain=a.example.com; HttpOnly',
                  }
                : {}),
            },
          });
        },
      },
    });
    const app = makeApp();
    const ticket = await request(app)
      .post('/api/sessions/s-pv/preview/ticket')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .send({});
    expect(ticket.body).toEqual({ ticket: 't-1' });
    const ticketCall = (fetchMock.mock.calls as Array<[string, RequestInit]>).at(-1)!;
    expect(new Headers(ticketCall[1].headers).get('x-api-key')).toBe(KEYS[HUB_A]);

    const first = await request(app)
      .get(`${previewPath}?ticket=t-1`)
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .set('Authorization', 'Bearer app-token');
    expect(first.status).toBe(200);
    expect(first.text).toBe('<html>app</html>');
    expect(first.headers['set-cookie']).toEqual([
      'ahpv_s=tok; Path=/api/sessions/s-pv/preview/proxy/; HttpOnly',
    ]);
    await request(app)
      .get(previewPath)
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .set('Cookie', 'ahpv_s=tok; app=1');

    expect(hubSaw).toHaveLength(2);
    for (const h of hubSaw) expect(h.get('x-api-key')).toBeNull();
    expect(hubSaw[1].get('cookie')).toBe('ahpv_s=tok; app=1');
    // The app's own token still reaches it; the Hub key never does.
    expect(appSaw[0].authorization).toBe('Bearer app-token');
    for (const h of appSaw) expect(JSON.stringify(h)).not.toContain('ahub_');
  });

  it("keeps the previewed app's paths and query parameters as they are", async () => {
    let seen: URL | null = null;
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-q': () => json({ id: 's-q', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        [`GET /api/sessions/s-q/preview/proxy/api/users/${NS_A}dev`]: (_init, u) => {
          seen = u;
          return json({ ok: true });
        },
      },
    });
    const query = `projectId=local-a&agentId=${encodeURIComponent(`${NS_A}dev`)}&project_id=local-a`;
    const res = await request(makeApp())
      .get(`/api/sessions/s-q/preview/proxy/api/users/${NS_A}dev?${query}`)
      .set(GATEWAY_PROJECT_HEADER, 'local-a');
    expect(res.status).toBe(200);
    expect(seen!.search).toBe(`?${query}`);
    const forwarded = (fetchMock.mock.calls as Array<[string, RequestInit]>).at(-1)!;
    expect(new Headers(forwarded[1].headers).get('x-api-key')).toBeNull();
  });

  it('keeps a preview redirect on the Hub pointed at this server', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-r': () => json({ id: 's-r', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        'GET /api/sessions/s-r/preview/proxy/login': () =>
          new Response(null, {
            status: 302,
            headers: { Location: `${HUB_A}/api/sessions/s-r/preview/proxy/home?x=1` },
          }),
        'GET /api/sessions/s-r/preview/proxy/out': () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://idp.example.org/auth' },
          }),
      },
    });
    const app = makeApp();
    const inner = await request(app)
      .get('/api/sessions/s-r/preview/proxy/login')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .redirects(0);
    expect(inner.status).toBe(302);
    expect(inner.headers.location).toBe('/api/sessions/s-r/preview/proxy/home?x=1');
    const out = await request(app)
      .get('/api/sessions/s-r/preview/proxy/out')
      .set(GATEWAY_PROJECT_HEADER, 'local-a')
      .redirects(0);
    expect(out.headers.location).toBe('https://idp.example.org/auth');
  });

  it('resolves relative and query-only preview redirects against the request', async () => {
    const p = '/api/sessions/s-rel/preview/proxy';
    fakeHubs({
      [HUB_A]: {
        'GET /api/sessions/s-rel': () => json({ id: 's-rel', agent_id: 'acme-dev' }),
        'GET /api/agents': () => json([{ id: 'acme-dev', projectId: 'acme' }]),
        [`GET ${p}/auth/login`]: () =>
          new Response(null, { status: 302, headers: { Location: 'home' } }),
        [`GET ${p}/auth/form`]: () =>
          new Response(null, { status: 303, headers: { Location: '?step=2' } }),
        [`GET ${p}/auth/up`]: () =>
          new Response(null, { status: 302, headers: { Location: '../start' } }),
      },
    });
    const app = makeApp();
    const go = (path: string) =>
      request(app).get(path).set(GATEWAY_PROJECT_HEADER, 'local-a').redirects(0);
    expect((await go(`${p}/auth/login`)).headers.location).toBe(`${p}/auth/home`);
    expect((await go(`${p}/auth/form`)).headers.location).toBe(`${p}/auth/form?step=2`);
    expect((await go(`${p}/auth/up`)).headers.location).toBe(`${p}/start`);
    expect(localRedirectLocation('x', [targetOf('local-a')], '/api/projects/acme/a/b')).toBe(
      '/api/projects/local-a/a/x',
    );
  });

  it('gives up on a download whose Hub stops sending, but not on an event stream', async () => {
    const enc = new TextEncoder();
    const stalled = () =>
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('part'));
        },
      });
    fakeHubs({
      [HUB_A]: {
        'GET /api/projects/acme/files/big': () =>
          new Response(stalled(), { headers: { 'Content-Type': 'application/octet-stream' } }),
        'GET /api/projects/acme/events': () =>
          new Response(stalled(), { headers: { 'Content-Type': 'text/event-stream' } }),
      },
    });
    const server = makeApp({ timeoutMs: 150 }).listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const fetchRaw = (path: string, waitMs: number) =>
        new Promise<string>((resolve) => {
          const req = http.get(`http://127.0.0.1:${port}${path}`, (res) => {
            res.on('data', () => {});
            res.on('end', () => resolve('ended'));
            res.on('error', () => resolve('aborted'));
            res.on('close', () => resolve('aborted'));
          });
          req.on('error', () => resolve('aborted'));
          setTimeout(() => {
            req.destroy();
            resolve('still open');
          }, waitMs);
        });
      expect(await fetchRaw('/api/projects/local-a/files/big', 1500)).toBe('aborted');
      await vi.waitFor(() => expect(hubGatewayStatus(targetOf('local-a'))).toBe('offline'));
      expect(await fetchRaw('/api/projects/local-a/events', 600)).toBe('still open');
    } finally {
      server.close();
    }
  });
});

describe('personal rules', () => {
  const rule = (projectId: string | null) => ({ id: 'r1', projectId, name: 'terse' });

  it('reads and writes a linked project rules on its Hub, rewriting the project id', async () => {
    fakeHubs({
      [HUB_A]: {
        'GET /api/me/rules': () => json({ rules: [rule('acme'), rule(null)] }),
        'POST /api/me/rules': () => json(rule('acme'), 201),
        'PUT /api/me/rules/r1': () => json(rule('acme')),
        'DELETE /api/me/rules/r1': () => new Response(null, { status: 204 }),
      },
    });
    const app = makeApp();

    const list = await request(app).get('/api/me/rules?projectId=local-a');
    expect(list.status).toBe(200);
    expect(list.body.rules).toEqual([rule('local-a'), rule(null)]);

    const created = await request(app)
      .post('/api/me/rules')
      .send({ projectId: 'local-a', name: 'terse', body: 'x' });
    expect(created.status).toBe(201);
    expect(created.body.projectId).toBe('local-a');

    const updated = await request(app)
      .put('/api/me/rules/r1?projectId=local-a')
      .send({ enabled: false });
    expect(updated.status).toBe(200);
    const deleted = await request(app).delete('/api/me/rules/r1?projectId=local-a');
    expect(deleted.status).toBe(204);

    const sent = calls();
    expect(sent.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${HUB_A}/api/me/rules?projectId=acme`,
      `POST ${HUB_A}/api/me/rules`,
      `PUT ${HUB_A}/api/me/rules/r1?projectId=acme`,
      `DELETE ${HUB_A}/api/me/rules/r1?projectId=acme`,
    ]);
    expect(sent[1].body).toEqual({ projectId: 'acme', name: 'terse', body: 'x' });
    expect(sent.every((c) => c.headers.get('x-api-key') === KEYS[HUB_A])).toBe(true);
  });

  it('sends an all-project rule created from a linked project settings to its Hub', async () => {
    fakeHubs({ [HUB_A]: { 'POST /api/me/rules': () => json(rule(null), 201) } });
    const res = await request(makeApp())
      .post('/api/me/rules?projectId=local-a')
      .send({ projectId: null, name: 'terse', body: 'x' });
    expect(res.status).toBe(201);
    const sent = calls();
    expect(sent.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${HUB_A}/api/me/rules?projectId=acme`,
    ]);
    expect(sent[0].body).toEqual({ projectId: null, name: 'terse', body: 'x' });
  });

  it('keeps all-project rules and unlinked projects local, even with a linked project hint', async () => {
    const app = makeApp();
    const local = [
      request(app).get('/api/me/rules').set(GATEWAY_PROJECT_HEADER, 'local-a'),
      request(app)
        .post('/api/me/rules')
        .set(GATEWAY_PROJECT_HEADER, 'local-a')
        .send({ projectId: null, name: 'all', body: 'x' }),
      request(app).put('/api/me/rules/r1').set(GATEWAY_PROJECT_HEADER, 'local-a').send({}),
      request(app).delete('/api/me/rules/r1'),
      request(app).get('/api/me/rules?projectId=plain'),
      request(app).post('/api/me/rules').send({ projectId: 'plain', name: 'p', body: 'x' }),
    ];
    for (const res of await Promise.all(local)) {
      expect(res.body.local).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves agent callers on the local server', async () => {
    const res = await request(makeApp({ agentCaller: true })).get(
      '/api/me/rules?projectId=local-a',
    );
    expect(res.body.local).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('hubGatewayFetch on a dropped connection', () => {
  const ENSURE = '/api/sessions/s1/workspace/ensure';
  const dropped = (code: string) =>
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(code), { code }),
    });
  const post: RequestInit = { method: 'POST', body: '{}' };

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
  });

  it.each([
    ['a read whose connection was reset', '/api/projects/acme/board', {}, 'ECONNRESET'],
    ['workspace preparation whose connection was reset', ENSURE, post, 'ECONNRESET'],
    ['a write that never left this machine', '/api/sessions/s1/messages', post, 'ENOTFOUND'],
  ])('retries %s and stays online', async (_name, path, init, code) => {
    fetchMock.mockRejectedValueOnce(dropped(code)).mockResolvedValueOnce(json({ ok: true }));
    const { res, done } = await hubGatewayFetch(targetOf('local-a'), path, init);
    done();
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('ok');
  });

  it('does not resend a write the Hub may have received', async () => {
    fetchMock.mockRejectedValue(dropped('ECONNRESET'));
    await expect(
      hubGatewayFetch(targetOf('local-a'), '/api/sessions/s1/messages', post),
    ).rejects.toMatchObject({ code: 'hub_offline' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('that never answers', () => {
    let server: http.Server;
    let seen: string[];
    let silent: number;
    let target: ReturnType<typeof targetOf>;

    beforeEach(async () => {
      vi.stubGlobal('fetch', realFetch);
      seen = [];
      silent = 1;
      server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        if (seen.length <= silent) return;
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const hubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      KEYS[hubUrl] = 'ahub_secretkeyL0000000000';
      const project = linked('local-live', hubUrl, 'acme');
      target = { project, link: project.remoteLink! };
    });
    afterEach(async () => {
      delete KEYS[target.link.hubUrl];
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    it.each([
      ['a read', '/api/projects/acme/board', {}],
      ['workspace preparation', ENSURE, post],
    ])('sends %s again and uses the answer', async (_name, path, init) => {
      const { res, done } = await hubGatewayFetch(target, path, init, {
        stallMs: 50,
        timeoutMs: 5_000,
      });
      await expect(res.json()).resolves.toEqual({ ok: true });
      done();
      expect(seen).toHaveLength(2);
      expect(hubGatewayStatus(target)).toBe('ok');
    });

    it('sends any other write once and reports the timeout', async () => {
      await expect(
        hubGatewayFetch(target, '/api/sessions/s1/messages', post, {
          stallMs: 50,
          timeoutMs: 400,
        }),
      ).rejects.toMatchObject({ code: 'hub_offline' });
      expect(seen).toHaveLength(1);
      expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toMatch(/: timeout$/);
    });

    it('lets a slow first preview load finish on its single-use ticket', async () => {
      let ticketUsed = false;
      server.removeAllListeners('request');
      server.on('request', (_req, res) => {
        seen.push('preview');
        if (ticketUsed) {
          res.statusCode = 401;
          res.end('ticket already used');
          return;
        }
        ticketUsed = true;
        setTimeout(() => {
          res.setHeader('Set-Cookie', 'ahpv_s=tok; Path=/');
          res.end('app');
        }, 300);
      });
      const { res, done } = await hubGatewayFetch(
        target,
        '/api/sessions/s1/preview/proxy/?ticket=t-1',
        {},
        { anonymous: true, stallMs: 50, timeoutMs: 5_000 },
      );
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual(['ahpv_s=tok; Path=/']);
      await expect(res.text()).resolves.toBe('app');
      done();
      expect(seen).toHaveLength(1);
    });

    it('does not send a second copy of a request that answers in time', async () => {
      silent = 0;
      const { res, done } = await hubGatewayFetch(
        target,
        '/api/projects/acme/board',
        {},
        {
          stallMs: 200,
        },
      );
      await res.json();
      done();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(seen).toHaveLength(1);
    });
  });

  it('does not resend a preview load the Hub may have received', async () => {
    fetchMock.mockRejectedValue(dropped('ECONNRESET'));
    await expect(
      hubGatewayFetch(
        targetOf('local-a'),
        '/api/sessions/s1/preview/proxy/?ticket=t-1',
        {},
        { anonymous: true },
      ),
    ).rejects.toMatchObject({ code: 'hub_offline' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails at once while the Hub is already known offline', async () => {
    setHubGatewayStatus(targetOf('local-a'), 'offline');
    fetchMock.mockRejectedValue(dropped('ECONNREFUSED'));
    await expect(
      hubGatewayFetch(targetOf('local-a'), '/api/projects/acme/board'),
    ).rejects.toMatchObject({ code: 'hub_offline' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps retries inside the request deadline and logs the cause without the query', async () => {
    fetchMock.mockRejectedValue(dropped('ECONNREFUSED'));
    const started = Date.now();
    await expect(
      hubGatewayFetch(
        targetOf('local-a'),
        '/api/projects/acme/board?ticket=secret',
        {},
        { timeoutMs: 400 },
      ),
    ).rejects.toMatchObject({ code: 'hub_offline' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('offline');
    const logged = vi.mocked(console.warn).mock.calls.flat().join(' ');
    expect(logged).toContain('/api/projects/acme/board did not reach a.example.com: ECONNREFUSED');
    expect(logged).not.toContain('secret');
  });

  it('does not call the Hub offline when the caller cancels', async () => {
    const cancel = new AbortController();
    fetchMock.mockImplementation(async () => {
      cancel.abort();
      throw dropped('ECONNRESET');
    });
    await expect(
      hubGatewayFetch(
        targetOf('local-a'),
        '/api/projects/acme/board',
        {},
        { signal: cancel.signal },
      ),
    ).rejects.toMatchObject({ code: 'hub_offline' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('unknown');
  });
});

describe('a request that outlasts the deadline', () => {
  const ENSURE = '/api/sessions/s1/workspace/ensure';
  let healthy: boolean;
  let answerAfterMs: number;
  const send = (slowLimitMs?: number) =>
    hubGatewayFetch(
      targetOf('local-a'),
      ENSURE,
      { method: 'POST', body: '{}' },
      { timeoutMs: 60, slowLimitMs },
    );

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    healthy = true;
    answerAfterMs = 250;
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (url === `${HUB_A}/api/health`) {
        expect(new Headers(init.headers).has('x-api-key')).toBe(false);
        return Promise.resolve(json({}, healthy ? 200 : 502));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(json({ ok: true })), answerAfterMs);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    });
  });

  it('keeps waiting while the Hub answers its health check', async () => {
    const { res, done } = await send(5_000);
    await expect(res.json()).resolves.toEqual({ ok: true });
    done();
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('ok');
  });

  it('keeps waiting for the retry after a new sign-in replaced a rejected key', async () => {
    let hubId = 'old';
    setRemoteHubBridge({
      available: () => true,
      request: (async (op: string, args: { url: string }) =>
        op === 'getKey'
          ? { url: args.url, hubId, key: `key-${hubId}` }
          : {}) as RemoteHubBridge['request'],
    });
    const slowHub = fetchMock.getMockImplementation()!;
    const keys: Array<string | null> = [];
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (url === `${HUB_A}/api/health`) return slowHub(url, init);
      const key = new Headers(init.headers).get('x-api-key');
      keys.push(key);
      if (key === 'key-new') return slowHub(url, init);
      hubId = 'new';
      return Promise.resolve(json({ error: 'no' }, 401));
    });
    const { res, done } = await send(5_000);
    await expect(res.json()).resolves.toEqual({ ok: true });
    done();
    expect(keys).toEqual(['key-old', 'key-new']);
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('ok');
  });

  it('waits for a slow request that came through the middleware', async () => {
    const res = await request(makeApp({ timeoutMs: 60 })).get('/api/projects/local-a/board');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('reports the Hub offline when the health check fails', async () => {
    healthy = false;
    await expect(send(5_000)).rejects.toMatchObject({ code: 'hub_offline', status: 502 });
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('offline');
  });

  it('gives up at the limit without calling the Hub offline', async () => {
    answerAfterMs = 60_000;
    await expect(send(150)).rejects.toMatchObject({ code: 'hub_slow', status: 504 });
    expect(hubGatewayStatus(targetOf('local-a'))).toBe('ok');
  });

  it('keeps the deadline final for calls that do not opt in', async () => {
    await expect(send()).rejects.toMatchObject({ code: 'hub_offline' });
  });
});

describe('an API answer whose body does not arrive whole', () => {
  let hub: http.Server;
  let local: http.Server;
  let seen: string[];
  let answer: (n: number, res: http.ServerResponse) => void;
  const live = () => {
    const project = projects.find((p) => p.id === 'local-live')!;
    return { project, link: project.remoteLink! };
  };
  const url = (path: string) =>
    `http://127.0.0.1:${(local.address() as AddressInfo).port}/api/projects/local-live${path}`;
  /** Headers and half a body, then the connection goes. */
  const breakOff = (res: http.ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
    res.write('{"ok":');
    setTimeout(() => res.destroy(), 20);
  };
  const whole = (res: http.ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  };

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', realFetch);
    seen = [];
    hub = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
      answer(seen.length, res);
    });
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
    const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    KEYS[hubUrl] = 'ahub_secretkeyL0000000000';
    projects.push(linked('local-live', hubUrl, 'acme'));
    local = makeApp().listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => local.once('listening', () => resolve()));
  });
  afterEach(async () => {
    delete KEYS[live().link.hubUrl];
    for (const server of [local, hub]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    vi.mocked(console.warn).mockRestore();
  });

  it('reads it again and keeps the project online', async () => {
    answer = (n, res) => (n === 1 ? breakOff(res) : whole(res));
    const res = await realFetch(url('/board?ticket=secret'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(seen).toHaveLength(2);
    expect(hubGatewayStatus(live())).toBe('ok');
    const logged = vi.mocked(console.warn).mock.calls.flat().join(' ');
    expect(logged).toMatch(/GET \/api\/projects\/acme\/board answer from .* broke off: \w+/);
    expect(logged).not.toContain('secret');
  });

  it('reports the Hub offline when the second answer breaks off too', async () => {
    answer = (_n, res) => breakOff(res);
    const res = await realFetch(url('/board'));
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({ code: 'hub_offline' });
    expect(seen).toHaveLength(2);
    expect(hubGatewayStatus(live())).toBe('offline');
  });

  it('never sends a write again', async () => {
    answer = (_n, res) => breakOff(res);
    const res = await realFetch(url('/board/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"title":"x"}',
    });
    expect(res.status).toBe(502);
    expect(seen).toHaveLength(1);
  });

  it('does not call the Hub offline when the window drops the request', async () => {
    let started!: () => void;
    let closed!: () => void;
    const bodyStarted = new Promise<void>((r) => (started = r));
    const hubClosed = new Promise<void>((r) => (closed = r));
    answer = (_n, res) => {
      res.on('close', () => closed());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
      res.write('{"ok":');
      started();
    };
    const statuses: string[] = [];
    setHubGatewayStatusListener((_id, status) => statuses.push(status));
    try {
      const cancel = new AbortController();
      const pending = realFetch(url('/board'), { signal: cancel.signal }).catch(() => {});
      await bodyStarted;
      await vi.waitFor(() => expect(hubGatewayStatus(live())).toBe('ok'));
      cancel.abort();
      await pending;
      await hubClosed;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      setHubGatewayStatusListener(null);
    }
    expect(statuses).toEqual(['ok']);
    expect(seen).toHaveLength(1);
  });
});
