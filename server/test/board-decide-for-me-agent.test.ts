import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import supertest from 'supertest';
import { describe, it, expect, vi } from 'vitest';
import createBoardRoutes from '../routes/board.js';
import type { RouteDeps, Project, AgentLookup } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';

vi.mock('../session-ownership.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-ownership.js')>();
  return {
    ...actual,
    getSessionOwner: (id: string) => (id === 'agent-session' ? 'session-owner' : null),
    setSessionOwner: (sessionId: string, ownerId: string | null) => {
      ownerWrites.push({ sessionId, ownerId });
    },
  };
});

vi.mock('../session-checkpoint-rewind.js', () => ({
  enrichSessionForClient: (row: unknown) => row,
}));

const ownerWrites = vi.hoisted(() => [] as Array<{ sessionId: string; ownerId: string | null }>);

// ═══════════════════════════════════════════════════════════════════
// POST /board/spec-items/:id/decide-for-me — explicit agent must belong
// to the project (board.ts). This route is owner-gated, so the shared
// integration app (which never sets authUserId) can't reach the agent
// check; we mount the board router behind a stub-auth middleware.
// ═══════════════════════════════════════════════════════════════════

const SPEC_ITEM = {
  id: 'spec-1',
  board_id: 'board-1',
  epic_id: 'epic-1',
  phase_id: null,
  tag: 'CHOOSE',
  title: 'pick a thing',
  decision: null,
  status: 'open',
  position: 0,
  resolved_session_id: null,
};

const PROJECT: Project = {
  id: 'proj-1',
  name: 'Project One',
  cwd: '/tmp',
  ahw: '',
  agents: [{ id: 'local-agent', name: 'Local', role: 'sub', engine: 'claude-code' }],
} as unknown as Project;

function makeDeps(findAgent: (id: string) => AgentLookup | null): RouteDeps {
  const empty = { all: () => [] };
  const stmts = {
    getKanbanBoard: { get: () => ({ id: 'board-1' }) },
    getKanbanColumns: empty,
    getKanbanCards: empty,
    getKanbanEpics: empty,
    getKanbanPhases: empty,
    getKanbanSpecItems: empty,
    getKanbanSpecItem: { get: () => ({ ...SPEC_ITEM }) },
  };
  return {
    findProject: (id: string) => (id === PROJECT.id ? PROJECT : null),
    findAgent,
    getEnrichedAgent: () => null,
    broadcast: () => {},
    stmts,
    handleChat: () => Promise.resolve(),
    lastDispatchedReviewId: new Map(),
    scheduleAutonomousEpic: () => {},
    autonomousCrons: new Map(),
    runAutonomousLoop: () => Promise.resolve(),
    config: { engineValidModels: {}, engineDefaultModels: {} },
  } as unknown as RouteDeps;
}

function buildApp(findAgent: (id: string) => AgentLookup | null) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as AuthenticatedRequest).authRole = 'Owner';
    (req as AuthenticatedRequest).authUserId = 'test-user';
    next();
  });
  app.use(createBoardRoutes(makeDeps(findAgent)));
  return supertest(app);
}

const url = '/api/projects/proj-1/board/spec-items/spec-1/decide-for-me';

describe('decide-for-me — agent project membership', () => {
  it('rejects an explicit agentId that belongs to a different project', async () => {
    const request = buildApp((id) =>
      id === 'foreign-agent'
        ? ({
            project: { id: 'other-proj' } as Project,
            agent: { id: 'foreign-agent', name: 'Foreign', engine: 'claude-code' },
          } as unknown as AgentLookup)
        : null,
    );
    const res = await request.post(url).send({ agentId: 'foreign-agent' }).expect(400);
    expect((res.body as { error: string }).error).toMatch(/does not belong to this project/i);
  });

  it('rejects an explicit agentId that resolves to no agent', async () => {
    const request = buildApp(() => null);
    const res = await request.post(url).send({ agentId: 'ghost-agent' }).expect(400);
    expect((res.body as { error: string }).error).toMatch(/does not belong to this project/i);
  });

  it('does not apply the membership guard when no agentId is supplied', async () => {
    // With no explicit agent, the route skips the membership guard and falls
    // through to the default-pick path, failing there with a *different* error
    // — proving the guard is scoped to explicit agent selection only.
    const request = buildApp(() => null);
    const res = await request.post(url).send({});
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((res.body as { error?: string }).error ?? '').not.toMatch(
      /does not belong to this project/i,
    );
  });
});

// The global API key sets no authUserId; an agent calling through it acts as
// its session's owner. Passing the auth gate is shown by reaching the agent
// membership check (400) instead of the 401.
function buildGlobalKeyApp() {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as AuthenticatedRequest).authRole = 'Owner';
    (req as AuthenticatedRequest).authViaApiKey = true;
    next();
  });
  app.use(createBoardRoutes(makeDeps(() => null)));
  return supertest(app);
}

describe('decide-for-me — global API key', () => {
  it('acts as the session owner named by X-Agent-Hub-Session-Id', async () => {
    const res = await buildGlobalKeyApp()
      .post(url)
      .set('X-Agent-Hub-Session-Id', 'agent-session')
      .send({ agentId: 'ghost-agent' });
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toMatch(/does not belong to this project/i);
  });

  it('acts as the owner of a body sessionId', async () => {
    const res = await buildGlobalKeyApp()
      .post(url)
      .send({ agentId: 'ghost-agent', sessionId: 'agent-session' });
    expect(res.status).toBe(400);
  });

  it('refuses the global key with no session', async () => {
    const res = await buildGlobalKeyApp().post(url).send({ agentId: 'ghost-agent' });
    expect(res.status).toBe(401);
    expect((res.body as { error: string }).error).toMatch(/Authentication required/);
  });

  it('refuses a session id whose owner is unknown', async () => {
    const res = await buildGlobalKeyApp()
      .post(url)
      .set('X-Agent-Hub-Session-Id', 'unowned-session')
      .send({ agentId: 'ghost-agent' });
    expect(res.status).toBe(401);
  });
});

describe('decide-for-me — global API key starts the research session', () => {
  it('creates the session for the calling session owner and dispatches research', async () => {
    ownerWrites.length = 0;
    const created: string[] = [];
    const handleChat = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps((id) =>
      id === 'local-agent'
        ? ({
            project: PROJECT,
            agent: { id: 'local-agent', name: 'Local', engine: 'claude-code' },
          } as unknown as AgentLookup)
        : null,
    );
    const noop = { run: () => {} };
    Object.assign(deps.stmts, {
      createSession: { run: (id: string) => created.push(id) },
      getSession: { get: (id: string) => ({ id, agent_id: 'local-agent', state: 'idle' }) },
      updateSessionMode: noop,
      updateSessionLinkedEpic: noop,
      updateSessionLinkedSpecItem: noop,
      updateSessionFinalizeAutomation: noop,
      updateKanbanSpecItem: noop,
    });
    deps.handleChat = handleChat as unknown as RouteDeps['handleChat'];

    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as AuthenticatedRequest).authRole = 'Owner';
      (req as AuthenticatedRequest).authViaApiKey = true;
      next();
    });
    app.use(createBoardRoutes(deps));

    const res = await supertest(app)
      .post(url)
      .set('X-Agent-Hub-Session-Id', 'agent-session')
      .send({ agentId: 'local-agent' });

    expect(res.status).toBe(200);
    const body = res.body as { sessionId: string; agentId: string };
    expect(body.agentId).toBe('local-agent');
    expect(created).toEqual([body.sessionId]);
    expect(ownerWrites).toEqual([{ sessionId: body.sessionId, ownerId: 'session-owner' }]);
    expect(handleChat).toHaveBeenCalledTimes(1);
    expect(handleChat.mock.calls[0][1]).toMatchObject({
      type: 'chat',
      agentId: 'local-agent',
      sessionId: body.sessionId,
    });
  });
});
