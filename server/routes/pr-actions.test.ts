import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Project, RouteDeps } from '../types.js';

function buildApp(
  overrides: Partial<RouteDeps> = {},
  preRouter?: express.RequestHandler,
): Promise<express.Express> {
  return (async () => {
    vi.resetModules();
    const { default: createPrActionRoutes } = await import('./pr-actions.js');
    const mockDeps = {
      config: { port: 3051, dataDir: '/tmp' },
      stmts: {},
      broadcast: vi.fn() as unknown,
      findProject: vi.fn(),
      findAgent: vi.fn(),
      getEnrichedAgent: vi.fn(),
      allAgents: vi.fn(),
      saveProjects: vi.fn(),
      handleChat: vi.fn(),
      lastDispatchedReviewId: new Map(),
      scheduleAutonomousEpic: vi.fn(),
      autonomousCrons: new Map(),
      runAutonomousLoop: vi.fn(),
      getProjects: vi.fn().mockReturnValue([]),
      setProjects: vi.fn(),
      serverDir: '/tmp',
      buildTranscript: vi.fn(),
      summarizeTranscript: vi.fn(),
      ...overrides,
    } as unknown as RouteDeps;
    const app = express();
    app.use(express.json());
    if (preRouter) app.use(preRouter);
    app.use(createPrActionRoutes(mockDeps));
    return app;
  })();
}

describe('PR Actions route', () => {
  describe('parsePrUrl (via route validation)', () => {
    let app: express.Express;
    beforeEach(async () => {
      app = await buildApp();
    });

    it('rejects invalid PR URL on merge', async () => {
      const res = await request(app).post('/api/pr/merge').send({ prUrl: 'not-a-url' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid PR URL/);
    });

    it('rejects invalid PR URL on close', async () => {
      const res = await request(app).post('/api/pr/close').send({ prUrl: '' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid PR URL/);
    });

    it('rejects missing prUrl on status', async () => {
      const res = await request(app).get('/api/pr/status');
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid PR URL/);
    });

    it('rejects invalid prUrl query param on status', async () => {
      const res = await request(app).get('/api/pr/status?prUrl=garbage');
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid PR URL/);
    });
  });

  describe('mergeMethod validation', () => {
    let app: express.Express;
    beforeEach(async () => {
      app = await buildApp();
    });

    it('rejects invalid merge method (command injection attempt)', async () => {
      const res = await request(app)
        .post('/api/pr/merge')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42', mergeMethod: 'squash --admin' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid merge method/);
    });

    it('rejects arbitrary merge method strings', async () => {
      const res = await request(app)
        .post('/api/pr/merge')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42', mergeMethod: 'foo' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid merge method/);
    });
  });

  describe('user-OAuth requirement on /api/pr/{merge,close,status}', () => {
    let app: express.Express;
    beforeEach(async () => {
      app = await buildApp();
    });

    it('/api/pr/merge returns 412 github_not_connected when no user OAuth token is resolved', async () => {
      const res = await request(app)
        .post('/api/pr/merge')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42' });
      // Not 401: the caller is authenticated, so tagging this as a dead
      // session would make the web client drop its token and log out.
      expect(res.status).toBe(412);
      expect(res.body.code).toBe('github_not_connected');
      expect(res.body.error).toMatch(/Connect your GitHub account/i);
    });

    it('/api/pr/close returns 412 github_not_connected when no user OAuth token is resolved', async () => {
      const res = await request(app)
        .post('/api/pr/close')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42' });
      // Not 401: the caller is authenticated, so tagging this as a dead
      // session would make the web client drop its token and log out.
      expect(res.status).toBe(412);
      expect(res.body.code).toBe('github_not_connected');
      expect(res.body.error).toMatch(/Connect your GitHub account/i);
    });

    it('/api/pr/status returns 412 github_not_connected when no user OAuth token is resolved', async () => {
      const res = await request(app).get(
        '/api/pr/status?prUrl=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Fpull%2F42',
      );
      // Not 401: the caller is authenticated, so tagging this as a dead
      // session would make the web client drop its token and log out.
      expect(res.status).toBe(412);
      expect(res.body.code).toBe('github_not_connected');
      expect(res.body.error).toMatch(/Connect your GitHub account/i);
    });
  });

  describe('POST /api/pr/auto-merge', () => {
    it('rejects a missing/non-boolean enabled flag', async () => {
      const app = await buildApp();
      const res = await request(app)
        .post('/api/pr/auto-merge')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/enabled.*required/i);
    });

    it('rejects an invalid merge method', async () => {
      const app = await buildApp();
      const res = await request(app).post('/api/pr/auto-merge').send({
        prUrl: 'https://github.com/owner/repo/pull/42',
        enabled: true,
        mergeMethod: 'squash --admin',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid merge method/);
    });

    it('rejects an invalid PR URL', async () => {
      const app = await buildApp();
      const res = await request(app)
        .post('/api/pr/auto-merge')
        .send({ prUrl: 'not-a-url', enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid PR URL/);
    });

    it('rejects native (Agent Hub-hosted) PRs with a clear message', async () => {
      const app = await buildApp(
        {
          nativePr: { merge: vi.fn() } as never,
          findProject: vi.fn(() => ({ id: 'demo', gitHost: 'agenthub' })) as never,
        },
        // Bypass the visibility ACL (as an authenticated Owner/api-key caller would).
        (req, _res, next) => {
          (req as unknown as { authViaApiKey: boolean }).authViaApiKey = true;
          next();
        },
      );
      const res = await request(app)
        .post('/api/pr/auto-merge')
        .send({ prUrl: '/projects/demo/pulls/3', enabled: true });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not supported for Agent Hub-hosted PRs/i);
    });

    it('returns 412 github_not_connected when no user OAuth token is resolved', async () => {
      const app = await buildApp();
      const res = await request(app)
        .post('/api/pr/auto-merge')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42', enabled: true });
      // Not 401: the caller is authenticated, so tagging this as a dead
      // session would make the web client drop its token and log out.
      expect(res.status).toBe(412);
      expect(res.body.code).toBe('github_not_connected');
      expect(res.body.error).toMatch(/Connect your GitHub account/i);
    });
  });

  describe('native PR URL that cannot be resolved', () => {
    const asApiKey: express.RequestHandler = (req, _res, next) => {
      (req as unknown as { authViaApiKey: boolean }).authViaApiKey = true;
      next();
    };
    const asJwtUser: express.RequestHandler = (req, _res, next) => {
      Object.assign(req, { authUserId: 'u-other', authUser: 'other', authRole: 'User' });
      next();
    };
    const nativeUrl = '/projects/demo/pulls/3';

    type Call = { method: 'post' | 'get'; path: string };
    const calls: Call[] = [
      { method: 'post', path: '/api/pr/merge' },
      { method: 'post', path: '/api/pr/close' },
      { method: 'post', path: '/api/pr/auto-merge' },
      { method: 'get', path: '/api/pr/status' },
      { method: 'get', path: '/api/pr/data' },
      { method: 'get', path: '/api/pr/diff' },
      { method: 'get', path: '/api/pr/files' },
    ];
    function send(app: express.Express, call: Call) {
      return call.method === 'post'
        ? request(app).post(call.path).send({ prUrl: nativeUrl, enabled: true })
        : request(app).get(call.path).query({ prUrl: nativeUrl });
    }

    it.each(calls)('$path: unknown project is 404 Project not found', async (call) => {
      const app = await buildApp(
        { nativePr: { merge: vi.fn() } as never, findProject: vi.fn(() => null) as never },
        asApiKey,
      );
      const res = await send(app, call);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });

    it.each(calls)('$path: GitHub-hosted project is 400 not hosted on Agent Hub', async (call) => {
      const app = await buildApp(
        {
          nativePr: { merge: vi.fn() } as never,
          findProject: vi.fn(() => ({ id: 'demo', gitHost: 'github' })) as never,
        },
        asApiKey,
      );
      const res = await send(app, call);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Project is not hosted on Agent Hub');
    });

    it.each(calls)('$path: project the caller cannot view reads as missing', async (call) => {
      const app = await buildApp(
        {
          nativePr: { merge: vi.fn() } as never,
          findProject: vi.fn(() => ({
            id: 'demo',
            gitHost: 'agenthub',
            visibility: 'private',
            ownerUserId: 'u-owner',
          })) as never,
        },
        asJwtUser,
      );
      const res = await send(app, call);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });

    it.each(calls)('$path: server without native PRs wired is 503', async (call) => {
      const app = await buildApp(
        { findProject: vi.fn(() => ({ id: 'demo', gitHost: 'agenthub' })) as never },
        asApiKey,
      );
      const res = await send(app, call);
      expect(res.status).toBe(503);
      expect(res.body.error).not.toMatch(/Invalid PR URL/);
    });
  });

  describe('GitHub merge card metadata', () => {
    it('fetches PR metadata after merging before marking the linked card done', async () => {
      const calls: Array<{ endpoint: string; method?: string }> = [];
      const handleGithubCardOnMerge = vi.fn();

      vi.doMock('../github-oauth.js', () => ({
        githubUserApiRequest: vi.fn(
          async (args: { endpoint: string; method?: string; body?: unknown }) => {
            calls.push({ endpoint: args.endpoint, method: args.method });
            if (args.endpoint.endsWith('/merge')) return {};
            if (args.endpoint === '/repos/owner/repo/pulls/42') {
              return { title: 'Tracked card', head: { ref: 'agent-hub/dev/session-abcdef12' } };
            }
            if (args.endpoint.includes('/git/refs/heads/')) return {};
            throw new Error(`unexpected endpoint ${args.endpoint}`);
          },
        ),
      }));
      vi.doMock('./pr-list.js', () => ({
        resolveUserToken: vi.fn(async () => 'token-1'),
        parseRepoFullName: (value: string | null | undefined) => {
          if (!value) return null;
          const match = value.match(/^([^/]+)\/([^/]+)$/);
          return match ? { owner: match[1], repo: match[2] } : null;
        },
      }));
      vi.doMock('../github-card-on-merge.js', () => ({ handleGithubCardOnMerge }));

      const project = { id: 'proj-1', githubRepo: 'owner/repo' } as Project;
      const app = await buildApp({ getProjects: vi.fn(() => [project]) as never });

      const res = await request(app)
        .post('/api/pr/merge')
        .send({ prUrl: 'https://github.com/owner/repo/pull/42', mergeMethod: 'squash' });

      expect(res.status).toBe(200);
      expect(calls[0]).toMatchObject({
        endpoint: '/repos/owner/repo/pulls/42/merge',
        method: 'PUT',
      });
      expect(calls[1]).toMatchObject({ endpoint: '/repos/owner/repo/pulls/42' });
      expect(handleGithubCardOnMerge).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          projectId: 'proj-1',
          prTitle: 'Tracked card',
          headRef: 'agent-hub/dev/session-abcdef12',
        }),
      );

      vi.doUnmock('../github-oauth.js');
      vi.doUnmock('./pr-list.js');
      vi.doUnmock('../github-card-on-merge.js');
    });
  });

  describe('goals of a supervised self-running project on GitHub', () => {
    const prUrl = 'https://github.com/owner/repo/pull/42';
    const agent = { 'X-Agent-Hub-Session-Id': 's1' };
    const writes: Array<{ endpoint: string; body?: Record<string, unknown> }> = [];
    let changed: string;

    async function app(level = 'supervised') {
      writes.length = 0;
      vi.doMock('../github-oauth.js', () => ({
        githubUserApiRequest: vi.fn(
          async (args: { endpoint: string; method?: string; body?: Record<string, unknown> }) => {
            if (args.method) writes.push(args);
            if (args.endpoint.includes('/compare/')) {
              return { files: [{ filename: changed, sha: 'blob', status: 'modified' }] };
            }
            return { head: { ref: 'work', sha: 'head1' }, base: { ref: 'main' } };
          },
        ),
      }));
      vi.doMock('./pr-list.js', () => ({
        resolveUserToken: vi.fn(async () => 'token-1'),
        parseRepoFullName: () => ({ owner: 'owner', repo: 'repo' }),
      }));
      vi.doMock('../github-card-on-merge.js', () => ({ handleGithubCardOnMerge: vi.fn() }));
      vi.doMock('../pr-auto-merge.js', () => ({
        setGithubPrAutoMerge: vi.fn(async ({ enabled }) => ({ enabled, mergeMethod: 'squash' })),
      }));
      // The first project of the repository is an ordinary one.
      const projects = [
        { id: 'plain', githubRepo: 'owner/repo' },
        { id: 'p1', githubRepo: 'owner/repo', autonomy: { enabled: true, level } },
      ];
      return buildApp({
        getProjects: vi.fn(() => projects) as never,
        stmts: { listFinalizeRunsByPushedHeadSha: { all: () => [] } } as never,
      });
    }
    const merges = () => writes.filter((w) => w.endpoint.endsWith('/merge'));

    afterEach(() => {
      for (const mod of ['../github-oauth.js', './pr-list.js']) vi.doUnmock(mod);
      for (const mod of ['../github-card-on-merge.js', '../pr-auto-merge.js']) vi.doUnmock(mod);
    });

    it("does not merge an agent's change of the goals, and lets a person", async () => {
      changed = '.agent-hub/goals.md';
      const hub = await app();
      const refused = await request(hub).post('/api/pr/merge').set(agent).send({ prUrl });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/changes the project goals/);
      expect(merges()).toEqual([]);
      await request(hub).post('/api/pr/merge').send({ prUrl }).expect(200);
      expect(merges()[0]!.body).toEqual({ merge_method: 'squash' });
      const free = await app('self_running');
      await request(free).post('/api/pr/merge').set(agent).send({ prUrl }).expect(200);
    });

    it('merges any other change of an agent only at the commit it checked', async () => {
      changed = 'src/app.ts';
      await request(await app())
        .post('/api/pr/merge')
        .set(agent)
        .send({ prUrl })
        .expect(200);
      expect(merges()[0]!.body).toEqual({ merge_method: 'squash', sha: 'head1' });
    });

    it('lets only a person turn on auto-merge, and anyone turn it off', async () => {
      const hub = await app();
      const send = (enabled: boolean, headers = {}) =>
        request(hub).post('/api/pr/auto-merge').set(headers).send({ prUrl, enabled });
      expect((await send(true, agent)).status).toBe(403);
      expect((await send(false, agent)).status).toBe(200);
      expect((await send(true)).status).toBe(200);
      const free = await app('self_running');
      const res = await request(free)
        .post('/api/pr/auto-merge')
        .set(agent)
        .send({ prUrl, enabled: true });
      expect(res.status).toBe(200);
    });
  });
});
