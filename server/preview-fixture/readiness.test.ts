import { readFileSync } from 'node:fs';
import express from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { createHealthRoute } from '../routes/misc.js';
import {
  HealthNotReadyResponseComponent,
  HealthResponseComponent,
} from '../routes/misc.openapi.js';
import type { AppConfig } from '../types.js';
import { createPreviewFixtureReadiness, previewFixtureEnabled } from './readiness.js';
import {
  previewFixtureRequest,
  seedPreviewFixture,
  type HubRequest,
  type HubResponse,
  type SeedResult,
} from './seed.js';

const seeded = (importStatus: string): SeedResult => ({
  projectId: 'agent-hub',
  createdProject: true,
  createdAgents: [],
  importStatus,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('preview fixture readiness', () => {
  function health(enabled: boolean) {
    const readiness = createPreviewFixtureReadiness(enabled);
    const app = express();
    app.use(
      createHealthRoute({
        allAgents: () => [],
        getProjects: () => [],
        config: {} as AppConfig,
        previewFixture: readiness.state,
      }),
    );
    return { readiness, get: () => supertest(app).get('/api/health') };
  }

  it('leaves /api/health alone on a Hub without the fixture', async () => {
    expect(previewFixtureEnabled({})).toBe(false);
    const res = await health(false).get();
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('answers 503 until the seed has finished, then 200', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { readiness, get } = health(true);
    let finish!: (r: SeedResult) => void;
    const tracked = readiness.track(new Promise((resolve) => (finish = resolve)));
    const before = await get();
    expect(before.status).toBe(503);
    expect(before.body.status).toBe('preview fixture seeding');
    HealthNotReadyResponseComponent.parse(before.body);
    finish(seeded('completed'));
    await tracked;
    const after = await get();
    expect(after.status).toBe(200);
    HealthResponseComponent.parse(after.body);
  });

  it.each([
    ['ended', () => Promise.resolve(seeded('completed'))],
    ['failed', () => Promise.reject(new Error('import failed'))],
  ])('holds the WAL checkpoints until the seed has %s', async (_how, end) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = vi.fn();
    createPreviewFixtureReadiness(false).afterSeed(start);
    expect(start).toHaveBeenCalledTimes(1);

    const { readiness } = health(true);
    readiness.afterSeed(start);
    let finish = () => {};
    const tracked = readiness.track(new Promise<void>((resolve) => (finish = resolve)).then(end));
    await new Promise((resolve) => setImmediate(resolve));
    expect(start).toHaveBeenCalledTimes(1);
    finish();
    await tracked;
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('documents a 503 body that a real response can satisfy', () => {
    const spec = readFileSync(new URL('../../docs/api/openapi.yaml', import.meta.url), 'utf8');
    const { paths, components } = parse(spec) as {
      paths: Record<string, { get: { responses: Record<string, unknown> } }>;
      components: { schemas: Record<string, { allOf?: unknown }> };
    };
    expect(paths['/api/health'].get.responses['503']).toMatchObject({
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/HealthNotReadyResponse' } },
      },
    });
    // An allOf with HealthResponse would also require status "ok".
    expect(components.schemas.HealthNotReadyResponse.allOf).toBeUndefined();
  });

  it.each([
    ['the seed throws', () => Promise.reject(new Error('import failed'))],
    ['rows are missing', () => Promise.resolve(seeded('in_progress'))],
  ])('stays 503 when %s', async (_name, seed) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { readiness, get } = health(true);
    await readiness.track(seed());
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('preview fixture failed');
  });
});

describe('fixture sessions', () => {
  const owners = (me: HubResponse) => {
    let bundle = '';
    const request: HubRequest = async (method, url, body) => {
      if (url === '/api/auth/me') return me;
      if (body && 'ndjson' in body) {
        bundle = body.ndjson;
        return { status: 200, body: { status: 'completed' } };
      }
      return method === 'GET' ? { status: 200, body: [] } : { status: 201, body: {} };
    };
    return seedPreviewFixture({ request, cwd: '/tmp' }).then(() =>
      bundle
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; row: { owner_user_id: string | null } })
        .filter((l) => l.type === 'session')
        .map((l) => l.row.owner_user_id),
    );
  };

  it('belong to the signed-in user, who would not see them otherwise', async () => {
    expect(new Set(await owners({ status: 200, body: { user: { id: 'u1' } } }))).toEqual(
      new Set(['u1']),
    );
  });

  it('have no owner when the caller is not a user', async () => {
    expect(new Set(await owners({ status: 200, body: { user: null } }))).toEqual(new Set([null]));
  });
});

describe('previewFixtureRequest', () => {
  const env = { AGENT_HUB_DEFAULT_USERNAME: 'a@example.com', AGENT_HUB_DEFAULT_PASSWORD: 'pw' };
  const opts = { baseUrl: 'http://127.0.0.1:1', env };

  it('signs in as the provisioned Owner and seeds with that token', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"token":"jwt"}'))
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response('[]'));
    vi.stubGlobal('fetch', fetchMock);
    const request = await previewFixtureRequest({ ...opts, localMode: false });
    await request('GET', '/api/projects');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:1/api/auth/login');
    // The Hub starts no agent for a user without a Claude login.
    expect(fetchMock.mock.calls[1][0]).toBe('http://127.0.0.1:1/api/auth/me/claude-auth');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      claudeCodeOAuthToken: 'preview-stand-in',
    });
    expect(fetchMock.mock.calls[2][1].headers.authorization).toBe('Bearer jwt');
  });

  it('does not sign in when local mode has no login', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await previewFixtureRequest({ ...opts, localMode: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a refused sign-in without the response body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"x":"y"}', { status: 401 })));
    await expect(previewFixtureRequest({ ...opts, localMode: false })).rejects.toThrow(
      /signing in failed with 401$/,
    );
  });
});
