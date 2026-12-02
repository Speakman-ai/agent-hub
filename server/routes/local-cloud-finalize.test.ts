import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import createLocalCloudFinalizeRoutes from './local-cloud-finalize.js';
import { setCloudFinalizeDb } from '../local-cloud-finalize.js';
import { setRemoteHubBridge, type RemoteHubBridge } from '../remote-hubs.js';
import type { Project } from '../types.js';

let prevMode: string | undefined;
let prevBridge: RemoteHubBridge;
let db: Database.Database;
let project: Project;
const fetchMock = vi.fn();

const session = { id: 's1', agent_id: 'a1', name: 'S', use_worktree: 0 };
const sibling = { id: 's2', agent_id: 'a1', name: 'Other', use_worktree: 0 };
const sessions: Record<string, typeof session> = { s1: session, s2: sibling };

function makeApp(
  caller: 'person' | 'agent' = 'person',
  activeProcesses: Map<string, unknown> = new Map(),
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (caller === 'agent') (req as unknown as { authViaApiKey: boolean }).authViaApiKey = true;
    next();
  });
  app.use(
    createLocalCloudFinalizeRoutes({
      stmts: {
        getSession: { get: (id: string) => sessions[id] },
        getMessages: { all: () => [] },
      } as never,
      findAgent: (id) => (id === 'a1' ? ({ project, agent: { id: 'a1' } } as never) : null),
      activeProcesses,
    }),
  );
  return app;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  db = new Database(':memory:');
  setCloudFinalizeDb(db);
  project = {
    id: 'p',
    name: 'p',
    cwd: '/tmp',
    ahw: '/tmp',
    agents: [],
    workInPlace: true,
  } as unknown as Project;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async () => {
      throw new Error('no bridge calls expected');
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  setCloudFinalizeDb(null);
  db.close();
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('local cloud Finalize routes', () => {
  it('reports an unlinked project as unavailable and never calls a remote', async () => {
    const res = await request(makeApp()).get('/api/local/sessions/s1/cloud-finalize');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to finalize an unlinked project', async () => {
    const res = await request(makeApp())
      .post('/api/local/sessions/s1/cloud-finalize')
      .send({ automation: 'merge' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('not_linked');
  });

  it('refuses agent callers', async () => {
    const res = await request(makeApp('agent')).post('/api/local/sessions/s1/cloud-finalize');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('agent_caller');
  });

  it('rejects an unknown automation level', async () => {
    const res = await request(makeApp())
      .post('/api/local/sessions/s1/cloud-finalize')
      .send({ automation: 'yolo' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
  });

  it('404s an unknown session', async () => {
    const res = await request(makeApp()).get('/api/local/sessions/nope/cloud-finalize/status');
    expect(res.status).toBe(404);
  });

  it('refuses while another in-place session of the same folder has a turn running', async () => {
    project.remoteLink = {
      hubId: 'h1',
      hubUrl: 'https://hub.example.com',
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: 'agenthub',
      linkedAt: '2026-12-01T00:00:00.000Z',
    };
    const res = await request(makeApp('person', new Map([['s2', {}]])))
      .post('/api/local/sessions/s1/cloud-finalize')
      .send({ automation: 'merge' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'session_busy', busySessionId: 's2' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is refused on a hosted Hub', async () => {
    process.env.AGENT_HUB_MODE = 'hosted';
    const res = await request(makeApp()).get('/api/local/sessions/s1/cloud-finalize');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('requires_local_mode');
  });
});
