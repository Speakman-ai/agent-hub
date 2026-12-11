/**
 * Local sessions in a project linked to a Hub run on the project's own
 * agents. The gateway lists those agents after the Hub's, keeps their
 * sessions on this computer, and forwards their agent's board calls to the
 * Hub. The Hub is a mocked `fetch` and the CLI an in-memory process; nothing
 * leaves this machine and no executable runs.
 */
import './test/setup.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { getDb, getStmts } from './db.js';
import {
  clearHubGatewayAgents,
  clearHubGatewayNotOwners,
  clearHubGatewayStatuses,
  createHubGatewayMiddleware,
  localAgentId,
  localSessionHubCards,
} from './hub-gateway.js';
import { BOARD_PROJECT_ENV, BOARD_URL_ENV } from './linked-remote.js';
import {
  LOCAL_MOVE_UNCONFIRMED_MESSAGE,
  localSessionMovePending,
} from './desktop-runner/local-session-handoff.js';
import {
  createLinkTransferBarrier,
  ensureLinkTransferSchema,
  isRunnerSessionRow,
  saveLinkTransfer,
} from './project-link-transfer.js';
import { setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import createChatHandler from './chat.js';
import createSessionRoutes from './routes/sessions.js';
import {
  findAgent,
  findProject,
  getEnrichedAgent,
  getProjects,
  setProjects,
} from './project-model.js';
import {
  createOnDemandReviewService,
  type OnDemandReviewerArgs,
} from './on-demand-review/service.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import type { Project, ProjectRemoteLink, RouteDeps } from './types.js';

const FAKE_CLI = '/fake-cli/claude';
const HUB = 'https://hub.example.com';
const NS = localAgentId(HUB, '');

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  kill() {
    return true;
  }
  finish(code: number) {
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

const spawned: Array<{ proc: FakeProc; env: Record<string, string | undefined> }> = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      const opts = (rest.find((r) => r && typeof r === 'object' && !Array.isArray(r)) ?? {}) as {
        env?: Record<string, string | undefined>;
      };
      const proc = new FakeProc();
      spawned.push({ proc, env: { ...(opts.env ?? {}) } });
      setImmediate(() => proc.emit('spawn'));
      return proc;
    }),
  };
});

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const fetchMock = vi.fn();
let hubCards: Array<Record<string, unknown>>;
let dir: string;
let project: Project;
let prevMode: string | undefined;
let prevBridge: RemoteHubBridge;
let prevProjects: Project[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The Hub: its project lists a `agent-hub-dev` of its own, and it takes card creates. */
function fakeHub() {
  fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? 'GET'} ${u.pathname}`;
    if (u.origin !== HUB) return json({ error: 'not found' }, 404);
    if (key === 'GET /api/projects') {
      return json([
        {
          id: 'hub-agent-hub',
          name: 'Agent Hub',
          agents: [{ id: 'agent-hub-dev', name: 'Hub Dev', projectId: 'hub-agent-hub' }],
        },
      ]);
    }
    if (key === 'GET /api/agents') {
      return json([{ id: 'agent-hub-dev', name: 'Hub Dev', projectId: 'hub-agent-hub' }]);
    }
    if (key === 'POST /api/projects/hub-agent-hub/board/cards') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      hubCards.push(body);
      return json({ id: 'hub-card-1', ...body }, 201);
    }
    return json({ error: 'not found' }, 404);
  });
}

function hubPaths(): string[] {
  return (fetchMock.mock.calls as Array<[string, RequestInit]>).map(
    ([url, init]) => `${init.method ?? 'GET'} ${new URL(url).pathname}`,
  );
}

function sessionProjectId(id: string): string | null {
  const session = getStmts().getSession.get(id) as { agent_id?: string } | undefined;
  return session?.agent_id ? (findAgent(session.agent_id)?.project.id ?? null) : null;
}

/**
 * The desktop server's order: gateway, transfer barrier, then the local
 * routers. The project and agent lists answer like the local routes.
 */
function makeApp(handleChat: RouteDeps['handleChat']) {
  const app = express();
  app.use(express.json());
  app.use(
    createHubGatewayMiddleware({
      findProject,
      getProjects,
      hasLocalSession: (id) => !!getStmts().getSession.get(id),
      hasLocalMessage: (id) => !!getStmts().getMessageById.get(id),
      sessionProjectId,
      isRunnerSession: (id) => isRunnerSessionRow(id),
    }),
  );
  app.use(createLinkTransferBarrier({ findProject, findAgent }));
  app.get('/api/projects', (_req, res) =>
    res.json(
      getProjects().map((p) => ({
        ...p,
        agents: p.agents.map((a) => ({ ...a, projectId: p.id, projectName: p.name })),
      })),
    ),
  );
  app.get('/api/agents', (_req, res) =>
    res.json(getProjects().flatMap((p) => p.agents.map((a) => ({ ...a, projectId: p.id })))),
  );
  app.use(
    createSessionRoutes({
      stmts: getStmts(),
      findAgent,
      findProject,
      getEnrichedAgent,
      handleChat,
      broadcast: () => {},
      activeProcesses: new Map(),
      config: { engineValidModels: {}, engineDefaultModels: {} },
    } as unknown as RouteDeps),
  );
  // Anything else reached the local server.
  app.use('/api', (req, res) => res.json({ local: true, path: req.originalUrl }));
  return app;
}

function chatHandler() {
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const { handleChat } = createChatHandler({
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent,
    getEnrichedAgent,
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    uploadsDir: dir,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => dir),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  });
  return { handleChat, activeProcesses };
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(() => {
  prevProjects = getProjects();
});

afterAll(() => {
  setProjects(prevProjects);
});

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  dir = mkdtempSync(path.join(tmpdir(), 'local-agents-'));
  const link: ProjectRemoteLink = {
    hubId: 'hub-1',
    hubUrl: HUB,
    projectId: 'hub-agent-hub',
    projectName: 'Agent Hub',
    gitRemoteName: 'agenthub',
    linkedAt: '2026-12-01T00:00:00.000Z',
    gateway: true,
  } as ProjectRemoteLink;
  project = {
    id: 'agent-hub',
    name: 'agent-hub',
    cwd: dir,
    ahw: dir,
    workInPlace: true,
    agents: [
      { id: 'agent-hub-dev', name: 'Agent Hub Dev', role: 'dev', engine: 'claude-code' },
      { id: 'agent-hub-reviewer', name: 'Reviewer', role: 'reviewer', engine: 'claude-code' },
    ],
    remoteLink: link,
  } as unknown as Project;
  setProjects([project]);
  ensureLinkTransferSchema();
  // Uploaded to the Hub earlier: the local history is the archive.
  saveLinkTransfer(project.id, {
    bundleId: randomUUID(),
    phase: 'archived',
    remoteLink: link,
    check: null,
    error: null,
  });
  spawned.length = 0;
  hubCards = [];
  clearHubGatewayAgents();
  clearHubGatewayStatuses();
  clearHubGatewayNotOwners();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  fakeHub();
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string, args: { url: string }) => {
      if (op === 'getKey')
        return { url: args.url, hubId: 'hub-1', key: 'ahub_testkey000000000000' };
      if (op === 'markSignedOut') return {};
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  getDb().prepare('DELETE FROM project_link_transfers WHERE project_id = ?').run(project.id);
  rmSync(dir, { recursive: true, force: true });
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('agent lists of a linked project', () => {
  it("lists the project's own agents after the Hub's, flagged local", async () => {
    const app = makeApp(vi.fn());
    const projects = await request(app).get('/api/projects').expect(200);
    const agents = (projects.body as Array<{ id: string; agents: unknown[] }>)[0].agents;
    expect(agents).toEqual([
      expect.objectContaining({ id: `${NS}agent-hub-dev`, projectId: 'agent-hub' }),
      expect.objectContaining({ id: 'agent-hub-dev', projectId: 'agent-hub', local: true }),
      expect.objectContaining({ id: 'agent-hub-reviewer', projectId: 'agent-hub', local: true }),
    ]);
    expect(agents[0]).not.toHaveProperty('local');

    const all = await request(app).get('/api/agents').expect(200);
    expect(all.body.map((a: { id: string; local?: boolean }) => [a.id, !!a.local])).toEqual([
      [`${NS}agent-hub-dev`, false],
      ['agent-hub-dev', true],
      ['agent-hub-reviewer', true],
    ]);

    const byProject = await request(app).get('/api/agents?projectId=agent-hub').expect(200);
    expect(byProject.body).toEqual([
      expect.objectContaining({ id: `${NS}agent-hub-dev`, projectId: 'agent-hub' }),
      expect.objectContaining({ id: 'agent-hub-dev', projectId: 'agent-hub', local: true }),
      expect.objectContaining({ id: 'agent-hub-reviewer', projectId: 'agent-hub', local: true }),
    ]);
  });

  it("serves a local agent's session list and session create on this computer", async () => {
    const app = makeApp(vi.fn());
    await request(app).get('/api/agents/agent-hub-dev/sessions').expect(200);
    const created = await request(app)
      .post('/api/agents/agent-hub-dev/sessions')
      .send({ name: 'Local' })
      .expect(200);
    expect(getStmts().getSession.get(created.body.id)).toMatchObject({
      agent_id: 'agent-hub-dev',
    });
    expect(hubPaths().filter((p) => p.includes('/sessions'))).toEqual([]);
  });
});

describe('a Local session in a linked project', () => {
  it('runs a turn whose agent creates a card on the Hub board', async () => {
    const { handleChat, activeProcesses } = chatHandler();
    const app = makeApp(handleChat as unknown as RouteDeps['handleChat']);
    const created = await request(app)
      .post('/api/agents/agent-hub-dev/sessions')
      .send({ name: 'Local', seedMessage: 'Open a card for the bug.', autoStart: true })
      .expect(200);
    const sessionId = created.body.id as string;
    await waitFor(() => spawned.length === 1);

    // The agent's wrappers aim at this server, under the local project id.
    const { env, proc } = spawned[0];
    expect(env.AGENT_HUB_SESSION_ID).toBe(sessionId);
    expect(env[BOARD_PROJECT_ENV]).toBe('agent-hub');
    expect(env[BOARD_URL_ENV]).toBe(env.AGENT_HUB_URL?.replace(/\/+$/, ''));

    // What `kanban-create-card.sh` sends from inside the turn.
    const card = await request(app)
      .post(`/api/projects/${env[BOARD_PROJECT_ENV]}/board/cards`)
      .set('X-Agent-Hub-Session-Id', sessionId)
      .send({ title: 'Bug', session_id: sessionId })
      .expect(201);
    expect(card.body.id).toBe('hub-card-1');
    expect(hubCards).toEqual([{ title: 'Bug' }]);
    const cardCall = (fetchMock.mock.calls as Array<[string, RequestInit]>).find(([u]) =>
      u.endsWith('/board/cards'),
    )!;
    expect(new Headers(cardCall[1].headers).has('x-agent-hub-session-id')).toBe(false);
    // Remembered for Finalize, which links it to the session once it moves to the Hub.
    expect(await localSessionHubCards(sessionId)).toEqual(['hub-card-1']);

    proc.finish(0);
    await waitFor(() => activeProcesses.size === 0);
    const messages = getStmts().getMessages.all(sessionId) as Array<{ role: string }>;
    expect(messages.some((m) => m.role === 'user')).toBe(true);
  });

  it('takes no turn while Finalize has not confirmed its move to the Hub', async () => {
    const { handleChat } = chatHandler();
    const sessionId = randomUUID();
    getStmts().createSession.run(
      sessionId,
      'agent-hub-dev',
      'Local',
      'claude-code',
      'auto',
      0,
      0,
      1,
    );
    localSessionMovePending(sessionId, getDb());
    getDb()
      .prepare('INSERT INTO local_session_moves (session_id, hub_session_id) VALUES (?, ?)')
      .run(sessionId, randomUUID());
    const ws = { send: vi.fn(), readyState: 1 };
    await handleChat(ws as never, {
      type: 'chat',
      agentId: 'agent-hub-dev',
      sessionId,
      content: 'one more change',
    });
    expect(spawned).toHaveLength(0);
    const sent = ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    expect(sent).toContainEqual(
      expect.objectContaining({ type: 'error', error: LOCAL_MOVE_UNCONFIRMED_MESSAGE }),
    );
  });

  it('keeps on-demand review on this computer, with the local reviewer agent', async () => {
    const sessionId = randomUUID();
    getStmts().createSession.run(
      sessionId,
      'agent-hub-dev',
      'Local',
      'claude-code',
      'auto',
      0,
      0,
      1,
    );
    getDb().prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(dir, sessionId);

    // The route is not forwarded: the session row is local and not a runner's.
    const app = makeApp(vi.fn());
    const routed = await request(app).post(`/api/sessions/${sessionId}/on-demand-review`).send({});
    expect(routed.body).toEqual({
      local: true,
      path: `/api/sessions/${sessionId}/on-demand-review`,
    });

    const runReviewer = vi.fn(async (_args: OnDemandReviewerArgs) => ({
      verdict: 'approved' as const,
      threads: [],
    }));
    const service = createOnDemandReviewService({
      db: getDb(),
      stmts: getStmts(),
      broadcast: vi.fn(),
      findAgent,
      isLocalServer: () => true,
      runReviewer,
      collectLocalDiff: async () => ({
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        changedFiles: ['a.ts'],
        unifiedDiff: 'diff --git a/a.ts b/a.ts\n+x',
        omittedFileCount: 0,
        omittedFiles: [],
        severedPatch: false,
        diffDegraded: false,
        fileListUnavailable: false,
        noChanges: false,
      }),
      localDefaultBranch: async () => 'main',
    });
    const started = service.start({ sessionId, userId: null });
    expect(started.kind).toBe('started');
    await started.done;
    expect(runReviewer).toHaveBeenCalledTimes(1);
    const reviewProject = runReviewer.mock.calls[0][0].project;
    expect(reviewProject.id).toBe('agent-hub');
    expect(reviewProject.agents.find((a) => a.role === 'reviewer')?.id).toBe('agent-hub-reviewer');
    expect(hubPaths().filter((p) => p.includes('/sessions/'))).toEqual([]);
  });
});
