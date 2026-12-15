import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import createLocalRemoteHubsRoutes from './local-remote-hubs.js';
import {
  RemoteHubBridgeError,
  setRemoteHubBridge,
  type RemoteHub,
  type RemoteHubBridge,
} from '../remote-hubs.js';
import type { HubProjectSyncDeps } from '../hub-project-sync.js';
import type { RemoteProjectEntry } from '../remote-project-link.js';
import type { Project } from '../types.js';

const SECRET = 'ahub_thisshouldneverleave000';

const hub: RemoteHub = {
  id: 'h1',
  url: 'https://hub.example.com',
  label: 'hub.example.com',
  keyId: 'k1',
  keyPrefix: SECRET.slice(0, 12),
  mintedByUs: true,
  user: { id: 'u1', email: 'dev@example.com', username: null },
  addedAt: '2026-12-01T00:00:00.000Z',
  lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  status: 'ok',
  statusMessage: null,
};

let requestMock: ReturnType<typeof vi.fn>;
let available = true;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
const broadcast = vi.fn();
const onKeyChanged = vi.fn();

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(createLocalRemoteHubsRoutes({ broadcast, onKeyChanged }));
  return app;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  available = true;
  broadcast.mockReset();
  onKeyChanged.mockReset();
  requestMock = vi.fn(async (op: string) => {
    if (op === 'list') return [hub];
    if (op === 'candidates') return [{ url: 'https://other.example.com', kind: 'session' }];
    if (op === 'addManual' || op === 'addReuse' || op === 'addLogin') {
      return { hub, replacedKeyRevoke: { status: 'skipped' } };
    }
    if (op === 'verify') return hub;
    if (op === 'remove') return { hub, remoteRevoke: { status: 'revoked' } };
    if (op === 'setRunnerAllowed')
      return { ...hub, runner: { allowed: true, state: 'connecting', message: null } };
    throw new Error(`unexpected op ${op}`);
  });
  prevBridge = setRemoteHubBridge({
    available: () => available,
    request: requestMock as unknown as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  setRemoteHubBridge(prevBridge);
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('local remote hubs routes', () => {
  it('turns local sessions on through main and rejects a non-boolean', async () => {
    const res = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ allowed: true });
    expect(res.status).toBe(200);
    expect(res.body.hub.runner).toEqual({ allowed: true, state: 'connecting', message: null });
    expect(requestMock).toHaveBeenCalledWith('setRunnerAllowed', { id: 'h1', allowed: true });
    expect(broadcast).toHaveBeenCalledWith({ type: 'remote_hubs_updated' });

    const bad = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ allowed: 'yes' });
    expect(bad.status).toBe(400);

    const agent = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .set('x-agent-hub-session-id', 's1')
      .send({ allowed: true });
    expect(agent.status).toBe(403);
  });

  it('switches automated turns through main without touching the local sessions opt-in', async () => {
    const res = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ automatedTurns: false });
    expect(res.status).toBe(200);
    expect(requestMock).toHaveBeenCalledWith('setRunnerAllowed', {
      id: 'h1',
      automatedTurns: false,
    });

    const empty = await request(makeApp()).put('/api/local/remote-hubs/h1/runner').send({});
    expect(empty.status).toBe(400);
    const bad = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ automatedTurns: 'no' });
    expect(bad.status).toBe(400);
  });

  it('passes the epic worker cap to main, null for the Hub default, and refuses non-numbers', async () => {
    const set = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ workerSessionCap: 3 });
    expect(set.status).toBe(200);
    expect(requestMock).toHaveBeenLastCalledWith('setRunnerAllowed', {
      id: 'h1',
      workerSessionCap: 3,
    });
    const cleared = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ workerSessionCap: null });
    expect(cleared.status).toBe(200);
    expect(requestMock).toHaveBeenLastCalledWith('setRunnerAllowed', {
      id: 'h1',
      workerSessionCap: null,
    });
    requestMock.mockClear();
    const bad = await request(makeApp())
      .put('/api/local/remote-hubs/h1/runner')
      .send({ workerSessionCap: 'four' });
    expect(bad.status).toBe(400);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('refuses outside local mode', async () => {
    delete process.env.AGENT_HUB_MODE;
    const res = await request(makeApp()).get('/api/local/remote-hubs');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('remote_hubs_require_local_mode');
    const add = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'manual', url: 'https://hub.example.com', apiKey: SECRET });
    expect(add.status).toBe(400);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('refuses agent callers', async () => {
    const res = await request(makeApp())
      .get('/api/local/remote-hubs')
      .set('X-Agent-Hub-Session-Id', 'sess-1');
    expect(res.status).toBe(403);
  });

  it('reports unavailable outside Electron so the UI hides the section', async () => {
    available = false;
    const res = await request(makeApp()).get('/api/local/remote-hubs');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, hubs: [], reuseCandidates: [] });
    const add = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'reuse', url: 'https://hub.example.com' });
    expect(add.status).toBe(503);
  });

  it('lists hubs and reuse candidates', async () => {
    const res = await request(makeApp()).get('/api/local/remote-hubs');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.hubs).toEqual([hub]);
    expect(res.body.reuseCandidates).toHaveLength(1);
  });

  it('adds by pasted key without echoing the key back', async () => {
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'manual', url: 'https://hub.example.com', apiKey: SECRET });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(requestMock).toHaveBeenCalledWith('addManual', {
      url: 'https://hub.example.com',
      apiKey: SECRET,
      label: undefined,
    });
    expect(broadcast).toHaveBeenCalledWith({ type: 'remote_hubs_updated' });
  });

  it('adds by reusing a saved sign-in', async () => {
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'reuse', url: 'https://hub.example.com' });
    expect(res.status).toBe(201);
    expect(requestMock).toHaveBeenCalledWith('addReuse', {
      url: 'https://hub.example.com',
      label: undefined,
    });
  });

  it('signs in through the Hub login page and answers with the hub, no key', async () => {
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'login', url: 'https://hub.example.com' });
    expect(res.status).toBe(201);
    expect(requestMock).toHaveBeenCalledWith('addLogin', {
      url: 'https://hub.example.com',
      label: undefined,
    });
    expect(res.body.hub.id).toBe('h1');
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(broadcast).toHaveBeenCalledWith({ type: 'remote_hubs_updated' });
    // A signed-out Hub's projects reconnect with the new key without waiting.
    expect(onKeyChanged).toHaveBeenCalledTimes(1);
  });

  it('maps a closed sign-in window to 400 cancelled and a stale one to 504', async () => {
    requestMock.mockRejectedValueOnce(
      new RemoteHubBridgeError('cancelled', 'The sign-in window was closed.'),
    );
    const cancelled = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'login', url: 'https://hub.example.com' });
    expect(cancelled.status).toBe(400);
    expect(cancelled.body).toEqual({ error: 'The sign-in window was closed.', code: 'cancelled' });

    requestMock.mockRejectedValueOnce(new RemoteHubBridgeError('timeout', 'too long'));
    const late = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'login', url: 'https://hub.example.com' });
    expect(late.status).toBe(504);
    expect(broadcast).not.toHaveBeenCalled();
    expect(onKeyChanged).not.toHaveBeenCalled();
  });

  it('refuses a login sign-in without a url', async () => {
    const res = await request(makeApp()).post('/api/local/remote-hubs').send({ source: 'login' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('passes through a failed revoke of the key the add replaced', async () => {
    requestMock.mockResolvedValueOnce({
      hub,
      replacedKeyRevoke: { status: 'failed', message: 'fetch failed' },
    });
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'manual', url: 'https://hub.example.com', apiKey: SECRET });
    expect(res.status).toBe(201);
    expect(res.body.replacedKeyRevoke).toEqual({ status: 'failed', message: 'fetch failed' });
  });

  it('validates the body', async () => {
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'manual', url: 'https://hub.example.com' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
  });

  it('maps a rejected key to 422 signed_out, never 401', async () => {
    requestMock.mockRejectedValueOnce(
      new RemoteHubBridgeError('signed_out', 'The Hub rejected this key.'),
    );
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'manual', url: 'https://hub.example.com', apiKey: SECRET });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'The Hub rejected this key.', code: 'signed_out' });
  });

  it('maps unavailable secure storage to 503', async () => {
    requestMock.mockRejectedValueOnce(
      new RemoteHubBridgeError('keystore_unavailable', 'no keyring'),
    );
    const res = await request(makeApp())
      .post('/api/local/remote-hubs')
      .send({ source: 'manual', url: 'https://hub.example.com', apiKey: SECRET });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('keystore_unavailable');
  });

  it('re-verifies and removes, reporting the remote revoke', async () => {
    const verify = await request(makeApp()).post('/api/local/remote-hubs/h1/verify');
    expect(verify.status).toBe(200);
    expect(requestMock).toHaveBeenCalledWith('verify', { id: 'h1' });
    const del = await request(makeApp()).delete('/api/local/remote-hubs/h1');
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true, remoteRevoke: { status: 'revoked' } });
  });

  describe('remote projects (uses the stored key)', () => {
    afterEach(() => vi.unstubAllGlobals());

    function bridgeWithKey() {
      requestMock.mockImplementation(async (op: string) => {
        if (op === 'list') return [hub];
        if (op === 'getKey') return { url: hub.url, key: SECRET };
        if (op === 'markSignedOut') return { ...hub, status: 'signed_out' };
        throw new Error(`unexpected op ${op}`);
      });
    }

    it('lists projects on the Hub without exposing the key', async () => {
      bridgeWithKey();
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              { id: 'p1', name: 'Proj', cwd: '/x', agents: [{ id: 'p1-dev' }, { name: 'x' }] },
            ]),
            { status: 200 },
          ),
      );
      vi.stubGlobal('fetch', fetchMock);
      const res = await request(makeApp()).get('/api/local/remote-hubs/h1/projects');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ projects: [{ id: 'p1', name: 'Proj', agentIds: ['p1-dev'] }] });
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      const [url] = fetchMock.mock.calls[0] as unknown as [string];
      expect(url).toBe('https://hub.example.com/api/projects');
    });

    it('answers 502 instead of an empty list when the Hub body is not a project list', async () => {
      bridgeWithKey();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"projects":[', { status: 200 })),
      );
      const res = await request(makeApp()).get('/api/local/remote-hubs/h1/projects');
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('unreachable');
    });

    it('marks the Hub signed out when the Hub rejects a revoked key', async () => {
      bridgeWithKey();
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ error: 'Invalid API key.', code: 'invalid_session' }), {
              status: 401,
            }),
        ),
      );
      const res = await request(makeApp()).get('/api/local/remote-hubs/h1/projects');
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('signed_out');
      expect(requestMock).toHaveBeenCalledWith('markSignedOut', {
        url: 'https://hub.example.com',
        message: 'The Hub answered HTTP 401 to the saved key.',
      });
    });

    it('reports an already signed-out Hub without calling it', async () => {
      requestMock.mockImplementation(async (op: string) => {
        if (op === 'list') return [hub];
        throw new RemoteHubBridgeError('signed_out', 'Signed out of https://hub.example.com.');
      });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const res = await request(makeApp()).get('/api/local/remote-hubs/h1/projects');
      expect(res.status).toBe(422);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('answers 409 while another change to the same Hub runs', async () => {
    requestMock.mockRejectedValueOnce(
      new RemoteHubBridgeError('busy', 'Another change is running.'),
    );
    const res = await request(makeApp()).post('/api/local/remote-hubs/h1/verify');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('busy');
  });

  it('returns 404 for an unknown hub', async () => {
    requestMock.mockRejectedValueOnce(new RemoteHubBridgeError('unknown_hub', 'No remote Hub'));
    const res = await request(makeApp()).delete('/api/local/remote-hubs/nope');
    expect(res.status).toBe(404);
  });
});

describe('sign-in brings in the Hub projects', () => {
  function projectSyncDeps(projects: Project[], entries: RemoteProjectEntry[]): HubProjectSyncDeps {
    return {
      getProjects: () => projects,
      saveProjects: vi.fn(),
      broadcast: vi.fn(),
      idTaken: (id) => projects.some((p) => p.id === id),
      buildProject: (row) => ({ id: row.id, name: row.name, cwd: row.cwd, ahw: '', agents: [] }),
      removeProjectData: vi.fn(),
      busySessionIds: () => [],
      listHubs: async () => [hub],
      listEntries: async () => entries,
      infoOf: async (_hub, entry) => ({
        id: entry.id,
        name: String(entry.name ?? entry.id),
        source: 'hub',
        hosted: true,
        cloneUrl: null,
        githubRepo: null,
        devAgentId: null,
      }),
    };
  }

  it('answers the sign-in with what it imported, and a later sync finds nothing new', async () => {
    const projects: Project[] = [];
    const hubProjects = projectSyncDeps(projects, [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ]);
    const app = express();
    app.use(express.json());
    app.use(createLocalRemoteHubsRoutes({ broadcast, onKeyChanged, hubProjects }));

    const signIn = await request(app)
      .post('/api/local/remote-hubs')
      .send({ source: 'login', url: 'https://hub.example.com' });
    expect(signIn.status).toBe(201);
    expect(signIn.body.sync).toMatchObject({ hubId: 'h1', added: ['alpha', 'beta'] });
    expect(projects.map((p) => p.id)).toEqual(['alpha', 'beta']);

    const again = await request(app).post('/api/local/remote-hubs/h1/sync');
    expect(again.status).toBe(200);
    expect(again.body.added).toEqual([]);
    expect(projects).toHaveLength(2);
  });

  it('keeps the sign-in when the sync fails', async () => {
    const hubProjects = projectSyncDeps([], []);
    hubProjects.listEntries = async () => {
      throw new Error('down');
    };
    const app = express();
    app.use(express.json());
    app.use(createLocalRemoteHubsRoutes({ broadcast, onKeyChanged, hubProjects }));
    const res = await request(app)
      .post('/api/local/remote-hubs')
      .send({ source: 'login', url: 'https://hub.example.com' });
    expect(res.status).toBe(201);
    expect(res.body.sync).toBeNull();
  });
});
