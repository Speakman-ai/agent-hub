import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express, { type Request } from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
  clearHubGatewayStatuses,
  createHubGatewayMiddleware,
  rememberGatewayIds,
  setHubGatewayDb,
} from './hub-gateway.js';
import { createHubUploadFallback } from './hub-gateway-uploads.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import type { Project } from './types.js';

const HUB_A = 'https://a.example.com';
const HUB_B = 'https://b.example.com';
const KEYS: Record<string, string> = {
  [HUB_A]: 'ahub_uploadsecretA000000000',
  [HUB_B]: 'ahub_uploadsecretB000000000',
};

function linked(id: string, hubUrl: string, remote: string): Project {
  return {
    id,
    name: id,
    cwd: `/tmp/${id}`,
    agents: [],
    remoteLink: { hubId: 'h', hubUrl, projectId: remote, gateway: true },
  } as unknown as Project;
}

let projects: Project[];
let db: Database.Database;
let dir: string;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
/** Files each fake Hub holds in its upload store. */
let hubFiles: Record<string, Map<string, Buffer>>;
const fetchMock = vi.fn();

function makeApp() {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(
    createHubGatewayMiddleware({
      findProject: (id) => projects.find((p) => p.id === id) ?? null,
      getProjects: () => projects,
      hasLocalSession: () => false,
      hasLocalMessage: () => false,
    }),
  );
  app.use('/uploads', express.static(dir));
  app.use('/uploads', createHubUploadFallback({ getProjects: () => projects }));
  return app;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  projects = [linked('local-a', HUB_A, 'acme'), linked('local-b', HUB_B, 'beta')];
  dir = mkdtempSync(path.join(tmpdir(), 'hub-uploads-'));
  db = new Database(':memory:');
  setHubGatewayDb(db);
  clearHubGatewayStatuses();
  hubFiles = { [HUB_A]: new Map(), [HUB_B]: new Map() };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const files = hubFiles[u.origin];
    const key = new Headers(init.headers).get('x-api-key');
    if (key !== KEYS[u.origin]) return new Response('no', { status: 401 });
    if (init.method === 'POST' && u.pathname === '/api/upload/file') {
      const name = 'f0e1d2c3-upload.pdf';
      files.set(name, Buffer.from(await new Response(init.body).arrayBuffer()));
      return Response.json({ url: `/uploads/${name}`, filename: name });
    }
    const m = /^\/uploads\/(.+)$/.exec(u.pathname);
    const bytes = m ? files.get(decodeURIComponent(m[1])) : undefined;
    if (!bytes) return new Response('not found', { status: 404 });
    return new Response(new Uint8Array(bytes), {
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(bytes.length) },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string, args: { url: string }) => {
      if (op === 'getKey') return { url: args.url, hubId: 'h', key: KEYS[args.url] };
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
  rmSync(dir, { recursive: true, force: true });
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('Hub upload fallback', () => {
  it('shows an attachment sent to a Hub session, from the URL the Hub returned', async () => {
    await rememberGatewayIds({ project: projects[1], link: projects[1].remoteLink! }, [
      { kind: 'session', id: 'hub-s1' },
    ]);
    const app = makeApp();
    const up = await request(app)
      .post('/api/upload/file?sessionId=hub-s1')
      .set('Content-Type', 'application/pdf')
      .set('X-Filename', 'r.pdf')
      .send(Buffer.from('%PDF-1.7 bytes'));
    expect(up.body.url).toBe('/uploads/f0e1d2c3-upload.pdf');

    // The reference stays the Hub's own, so its turn finds the file by name.
    const shown = await request(app)
      .get(up.body.url)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(shown.status).toBe(200);
    expect((shown.body as Buffer).toString()).toBe('%PDF-1.7 bytes');
    expect(shown.headers['content-type']).toContain('application/pdf');
    // This server's own upload headers apply, whatever the Hub sent.
    expect(shown.headers['x-content-type-options']).toBe('nosniff');
    expect(JSON.stringify(shown.headers)).not.toContain('ahub_');
  });

  it('serves a file held here without asking a Hub', async () => {
    writeFileSync(path.join(dir, 'local.png'), 'png');
    const res = await request(makeApp()).get('/uploads/local.png');
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes a Hub redirect to signed storage on, and 404s when no Hub has the file', async () => {
    hubFiles[HUB_A].set('x', Buffer.from(''));
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(null, {
          status: 307,
          headers: { Location: 'https://bucket.s3.amazonaws.com/x.png?X-Amz-Signature=s' },
        }),
    );
    const app = makeApp();
    const moved = await request(app).get('/uploads/x.png');
    expect(moved.status).toBe(307);
    expect(moved.headers.location).toBe('https://bucket.s3.amazonaws.com/x.png?X-Amz-Signature=s');

    const missing = await request(app).get('/uploads/nowhere.png');
    expect(missing.status).toBe(404);
  });

  it('does nothing outside the desktop or without gateway projects', async () => {
    projects = [];
    expect((await request(makeApp()).get('/uploads/a.png')).status).toBe(404);
    projects = [linked('local-a', HUB_A, 'acme')];
    process.env.AGENT_HUB_MODE = 'server';
    expect((await request(makeApp()).get('/uploads/a.png')).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
