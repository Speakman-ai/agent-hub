/**
 * POST /api/agents/bulk-engine writes per-user engine + model overrides —
 * never the shared `agents` row.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { CodexModelsCache } from '../codex-model-capability.js';
import type { RouteDeps, Project, Agent } from '../types.js';
import {
  HUB_PROJECT_ID,
  HUB_ASSISTANT_AGENT_ID,
  HUB_ASSISTANT_ROLE,
} from '../../shared/utils/hub.js';

const mockConfig = {
  engineValidModels: {
    'claude-code': ['claude-sonnet-4-5-20250929', 'claude-opus-4-8'],
    'codex-cli': ['test-codex-model-a', 'test-codex-model-b'],
  },
  engineDefaultModels: {
    'claude-code': 'claude-sonnet-4-5-20250929',
    'codex-cli': 'test-codex-model-b',
  },
  defaultModel: 'claude-sonnet-4-5-20250929',
};

// Preserve the real config module (notably `default.dataDir`, which db.ts
// reads at import time via its top-level `initDb(config.dataDir)` call) and
// only override `defaultModelForEngine` so the model-resolution assertions
// below run against this test's fixed engine model maps. Mocking the whole
// module would leave `config.dataDir` undefined and make db.ts throw
// `The "path" argument must be of type string` when agents.ts imports it.
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return {
    ...actual,
    defaultModelForEngine: (engine: string) =>
      mockConfig.engineDefaultModels[engine as keyof typeof mockConfig.engineDefaultModels] ??
      mockConfig.defaultModel,
  };
});

const { readCodexModelsCacheForUser } = vi.hoisted(() => ({
  readCodexModelsCacheForUser: vi.fn<() => CodexModelsCache | null>(() => null),
}));
vi.mock('../codex-model-capability.js', async () => {
  const actual = await vi.importActual<typeof import('../codex-model-capability.js')>(
    '../codex-model-capability.js',
  );
  return { ...actual, readCodexModelsCacheForUser };
});

let TMP_DIR = '';

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { getUserPreferencesRow } = await import('../user-preferences-store.js');
const { default: createAgentRoutes } = await import('./agents.js');

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: overrides.id ?? 'agent-1',
    name: overrides.name ?? 'Agent 1',
    engine: overrides.engine ?? 'claude-code',
    model: overrides.model ?? 'claude-sonnet-4-5-20250929',
    systemPrompt: '',
    color: '#abc',
    heartbeat: { enabled: false, interval: '', prompt: '' },
    ...overrides,
  };
}

describe('POST /api/agents/bulk-engine — per-user overrides', () => {
  let projects: Project[];
  let deps: RouteDeps;
  let userId: string;

  beforeEach(() => {
    TMP_DIR = mkdtempSync(path.join(tmpdir(), 'bulk-engine-per-user-'));
    setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
    initOrgsDb();
    userId = createUser({ username: 'bulk-user', passwordHash: 'x' }).id;

    projects = [
      {
        id: 'proj-shared',
        name: 'Shared',
        cwd: '/tmp',
        ahw: '/tmp/ahw',
        visibility: 'shared',
        agents: [makeAgent({ id: 'a-shared' })],
      },
      {
        id: 'proj-private',
        name: 'Private',
        cwd: '/tmp',
        ahw: '/tmp/ahw',
        visibility: 'private',
        ownerUserId: 'owner-1',
        agents: [makeAgent({ id: 'a-private', engine: 'cursor-agent', model: 'composer-2.5' })],
      },
    ];

    deps = {
      stmts: {
        getSessions: { all: vi.fn().mockReturnValue([]) },
        getLastMessage: { get: vi.fn().mockReturnValue(undefined) },
      },
      findProject: (id: string) => projects.find((p) => p.id === id) ?? null,
      findAgent: (agentId: string) => {
        for (const p of projects) {
          const a = p.agents.find((ag) => ag.id === agentId);
          if (a) return { project: p, agent: a };
        }
        return null;
      },
      allAgents: () =>
        projects.flatMap((p) =>
          p.agents.map((a) => ({
            ...a,
            projectId: p.id,
            projectName: p.name,
            cwd: p.cwd,
            ahw: p.ahw,
            workspace: p.ahw,
          })),
        ),
      getEnrichedAgent: vi.fn(),
      saveProjects: vi.fn(),
      ensureProjectRoom: vi.fn(),
      getProjects: () => projects,
      config: { ...mockConfig, dataDir: '/tmp/data' },
    } as unknown as RouteDeps;

    readCodexModelsCacheForUser.mockReturnValue(null);
  });

  function mount(authUserId: string): Express {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      Object.assign(req, { authUserId, authUser: 'bulk-user', authRole: 'User' });
      next();
    });
    app.use(createAgentRoutes(deps));
    return app;
  }

  it('writes caller overrides for visible agents only and leaves shared rows untouched', async () => {
    const app = mount(userId);
    const res = await request(app)
      .post('/api/agents/bulk-engine')
      .send({ engine: 'codex-cli', model: 'test-codex-model-a' })
      .expect(200);

    expect(res.body).toMatchObject({
      updated: 1,
      engine: 'codex-cli',
      model: 'test-codex-model-a',
    });

    const prefs = getUserPreferencesRow(userId);
    expect(prefs.agentEngineOverrides?.['a-shared']).toEqual({ engine: 'codex-cli' });
    expect(prefs.agentModelOverrides?.['a-shared']).toBe('test-codex-model-a');
    expect(prefs.agentEngineOverrides?.['a-private']).toBeUndefined();

    expect(projects[0].agents[0].engine).toBe('claude-code');
    expect(projects[0].agents[0].model).toBe('claude-sonnet-4-5-20250929');
    expect(projects[1].agents[0].engine).toBe('cursor-agent');
    expect(deps.saveProjects).not.toHaveBeenCalled();
  });

  it('falls back to engine default when model is invalid', async () => {
    const app = mount(userId);
    const res = await request(app)
      .post('/api/agents/bulk-engine')
      .send({ engine: 'codex-cli', model: 'not-a-real-model' })
      .expect(200);

    expect(res.body.model).toBe('test-codex-model-b');
    expect(getUserPreferencesRow(userId).agentModelOverrides?.['a-shared']).toBe(
      'test-codex-model-b',
    );
  });

  it('accepts a capability-gated codex model advertised by the caller cache', async () => {
    readCodexModelsCacheForUser.mockReturnValue({
      clientVersion: '0.144.0',
      modelSlugs: new Set(['gpt-6.2-sol', 'test-codex-model-b']),
      path: '/tmp/models_cache.json',
    });
    const app = mount(userId);
    const res = await request(app)
      .post('/api/agents/bulk-engine')
      .send({ engine: 'codex-cli', model: 'gpt-6.2-sol' })
      .expect(200);

    expect(res.body).toMatchObject({ updated: 1, engine: 'codex-cli', model: 'gpt-6.2-sol' });
    expect(readCodexModelsCacheForUser).toHaveBeenCalledWith(userId, '/tmp/data');
    expect(getUserPreferencesRow(userId).agentModelOverrides?.['a-shared']).toBe('gpt-6.2-sol');
  });

  it('returns 401 without authUserId', async () => {
    const app = express();
    app.use(express.json());
    app.use(createAgentRoutes(deps));
    await request(app).post('/api/agents/bulk-engine').send({ engine: 'claude-code' }).expect(401);
  });

  // Body / engine validation lives behind the auth gate, so it can only be
  // exercised with an authenticated caller. (The no-auth integration suites
  // in server/test/ never carry an authUserId, so they 401 before reaching
  // these branches — these authed cases are the canonical 400 coverage.)
  describe('400 validation (authenticated caller)', () => {
    it('rejects an unknown engine with 400', async () => {
      const app = mount(userId);
      const res = await request(app)
        .post('/api/agents/bulk-engine')
        .send({ engine: 'not-an-engine', model: 'x' })
        .expect(400);
      expect(res.body.error).toMatch(/invalid or missing engine/i);
    });

    it('rejects an empty body with 400 + Zod details', async () => {
      const app = mount(userId);
      const res = await request(app).post('/api/agents/bulk-engine').send({}).expect(400);
      expect(res.body.error).toMatch(/invalid or missing engine/i);
      expect(Array.isArray(res.body.details)).toBe(true);
    });

    it('rejects a non-string engine with 400 + Zod details', async () => {
      const app = mount(userId);
      const res = await request(app)
        .post('/api/agents/bulk-engine')
        .send({ engine: 42 })
        .expect(400);
      expect(Array.isArray(res.body.details)).toBe(true);
    });
  });

  describe('Hub singleton is skipped', () => {
    it('never writes an engine/model override for the Hub assistant', async () => {
      // The Hub project is shared/kind=system so canViewProject includes it, but
      // agentEngineOverrides[__hub_assistant__] is the same per-user slot PUT
      // /api/me/hub-model owns. A bulk switch must not clobber the Hub pick.
      projects.push({
        id: HUB_PROJECT_ID,
        name: 'Hub',
        cwd: '/tmp',
        ahw: '/tmp/ahw',
        visibility: 'shared',
        kind: 'system',
        agents: [makeAgent({ id: HUB_ASSISTANT_AGENT_ID, role: HUB_ASSISTANT_ROLE, name: 'Hub' })],
      } as unknown as Project);

      const app = mount(userId);
      const res = await request(app)
        .post('/api/agents/bulk-engine')
        .send({ engine: 'codex-cli', model: 'test-codex-model-a' })
        .expect(200);

      // Only the one real, visible agent is updated — not the Hub assistant.
      expect(res.body.updated).toBe(1);
      const prefs = getUserPreferencesRow(userId);
      expect(prefs.agentEngineOverrides?.['a-shared']).toEqual({ engine: 'codex-cli' });
      expect(prefs.agentEngineOverrides?.[HUB_ASSISTANT_AGENT_ID]).toBeUndefined();
      expect(prefs.agentModelOverrides?.[HUB_ASSISTANT_AGENT_ID]).toBeUndefined();
    });
  });
});
