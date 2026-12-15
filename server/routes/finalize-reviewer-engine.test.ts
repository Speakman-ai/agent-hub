/**
 * Review with another engine on the Finalize start route: the engine must be
 * one the session's machine reported as able to start, and it only applies to
 * a desktop-run session. Finalize hands that session to the Hub either way. The hand-off and the Hub trigger
 * are mocked, so no git, runner or CLI runs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';

const { startDesktopFinalizeHandoff, triggerFinalizeRun } = vi.hoisted(() => ({
  startDesktopFinalizeHandoff: vi.fn(),
  triggerFinalizeRun: vi.fn(),
}));

vi.mock('../session-ownership.js', () => ({
  userCanReadSession: () => true,
  userOwnsSession: () => true,
}));
vi.mock('../desktop-runner/finalize-handoff.js', () => ({ startDesktopFinalizeHandoff }));
vi.mock('../finalize/trigger-run.js', () => ({ triggerFinalizeRun }));
vi.mock('../db.js', () => ({
  getDb: () => ({ prepare: () => ({ get: vi.fn(), all: vi.fn(() => []) }) }),
  db: {},
  stmts: {},
  getStmts: () => ({}),
  initDb: () => {},
}));

import createFinalizeRoutes from './finalize.js';
import type { RouteDeps } from '../types.js';

const desktopSession = {
  id: 'sess-1',
  agent_id: 'dev',
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Ryans-MBP',
};
const cloudSession = { id: 'sess-1', agent_id: 'dev', runner_kind: null };

const failedRun = (usableEngines: string[]) => ({
  id: 'run-1',
  status: 'failed',
  phase_detail: JSON.stringify({
    kind: 'review_engine_unavailable',
    machine: 'Ryans-MBP',
    engine: 'codex-cli',
    failure: 'broken_install',
    usableEngines,
    ref: null,
  }),
});

function makeApp(
  session: Record<string, unknown>,
  latestRun: unknown,
  caller: Record<string, unknown> = {},
) {
  const stmts = {
    getKanbanCard: {
      get: vi.fn(() => ({ id: 'card-1', board_id: 'board-1', session_id: 'sess-1' })),
    },
    getKanbanBoard: { get: vi.fn(() => ({ id: 'board-1' })) },
    getKanbanCardBySession: { get: vi.fn(() => ({ id: 'card-1', card_kind: 'task' })) },
    getSession: { get: vi.fn(() => session) },
    getPushedFinalizeRunForSession: { get: vi.fn() },
    getLatestFinalizeRunForSession: { get: vi.fn(() => latestRun) },
  };
  const deps = {
    stmts,
    broadcast: vi.fn(),
    findProject: vi.fn(() => ({ id: 'proj-1', agents: [] })),
    findAgent: vi.fn(),
    activeProcesses: new Map(),
    config: { personalOAuth: null },
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, caller);
    next();
  });
  app.use(createFinalizeRoutes(deps));
  return app;
}

const post = (app: express.Express, body: Record<string, unknown>) =>
  supertest(app).post('/api/projects/proj-1/cards/card-1/finalize').send(body);

beforeEach(() => {
  startDesktopFinalizeHandoff.mockReset();
  startDesktopFinalizeHandoff.mockReturnValue({ ok: true, message: 'handing off' });
  triggerFinalizeRun.mockReset();
  triggerFinalizeRun.mockResolvedValue({
    httpStatus: 200,
    body: { run_id: 'r', status: 'queued' },
  });
});

describe('Finalize start with reviewerEngine', () => {
  it('hands an offered pick off to the Hub, whose run reviews with it', async () => {
    const app = makeApp(desktopSession, failedRun(['claude-code', 'cursor-agent']));
    const res = await post(app, {
      mode: 'full',
      machineId: 'mac-1',
      reviewerEngine: 'claude-code',
      rememberReviewerEngine: true,
    });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('handing_off');
    expect(startDesktopFinalizeHandoff).toHaveBeenCalledTimes(1);
    // The Hub run reviews with the pick; there is no machine setting to keep.
    expect(startDesktopFinalizeHandoff.mock.calls[0]![1].reviewerEngine).toBe('claude-code');
  });

  it('refuses an engine the machine did not report, naming the ones it did', async () => {
    const app = makeApp(desktopSession, failedRun(['claude-code']));
    const res = await post(app, { machineId: 'mac-1', reviewerEngine: 'grok-cli' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('reviewer_engine_not_offered');
    expect(res.body.message).toBe(
      'Grok did not pass the start check on Ryans-MBP. Pick one of Claude Code.',
    );
    expect(startDesktopFinalizeHandoff).not.toHaveBeenCalled();
  });

  it('says what to install when no engine can start on the machine', async () => {
    const app = makeApp(desktopSession, failedRun([]));
    const res = await post(app, { machineId: 'mac-1', reviewerEngine: 'claude-code' });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('Install or sign in to Claude Code, Codex, Cursor or Grok');
  });

  it('refuses a pick when no run offered one', async () => {
    const app = makeApp(desktopSession, { id: 'run-0', status: 'failed', phase_detail: null });
    const res = await post(app, { machineId: 'mac-1', reviewerEngine: 'claude-code' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('reviewer_engine_not_offered');
  });

  it('rejects an unknown engine id', async () => {
    const app = makeApp(desktopSession, failedRun(['claude-code']));
    const res = await post(app, { machineId: 'mac-1', reviewerEngine: '/usr/local/bin/codex' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_reviewer_engine');
  });

  it('refuses it for a cloud session, whose review runs on the Hub', async () => {
    const app = makeApp(cloudSession, failedRun(['claude-code']));
    const res = await post(app, { reviewerEngine: 'claude-code' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('reviewer_engine_not_local');
    expect(triggerFinalizeRun).not.toHaveBeenCalled();
  });

  it('starts as before without an engine', async () => {
    const app = makeApp(desktopSession, failedRun(['claude-code']));
    const res = await post(app, { machineId: 'mac-1' });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('handing_off');
    expect(startDesktopFinalizeHandoff.mock.calls[0]![1].reviewerEngine).toBeNull();
  });
});

describe('desktop-run Finalize hand-off caller', () => {
  it("hands the signed-in owner's id to the hand-off", async () => {
    const app = makeApp(desktopSession, undefined, {
      authUserId: 'u-1',
      authViaPersonLogin: true,
    });
    await post(app, { machineId: 'mac-1' }).expect(202);
    expect(startDesktopFinalizeHandoff.mock.calls[0]![1].userId).toBe('u-1');
  });

  it("passes no user for an agent's spawn key, though it carries the owner's id", async () => {
    // The hand-off refuses a null user, so an agent such as the Server Agent
    // cannot move a session off its owner's machine by naming its machine id.
    const app = makeApp(desktopSession, undefined, {
      authUserId: 'u-1',
      authViaUserApiKey: true,
      authSpawnSessionId: 'hub-assistant-session',
    });
    await post(app, { machineId: 'mac-1' });
    expect(startDesktopFinalizeHandoff.mock.calls[0]![1].userId).toBeNull();
  });
});
