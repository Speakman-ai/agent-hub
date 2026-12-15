/**
 * GET /api/sessions/:id/finalize-readiness and POST /api/sessions/:id/cancel
 * on the sessions router: readiness facts come from the session's worktree,
 * its running turn and its latest Finalize run; cancel calls the same
 * handler as the chat socket's `cancel` frame. Git is answered by a fake
 * worktree and the worktree status helpers are mocked.
 */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteDeps, SessionRow } from '../types.js';
import { agentActivity } from '../devtools/agent-activity.js';
import { beginTurnTail, endTurnTail } from '../session-turn-tail.js';

const mocks = vi.hoisted(() => ({
  checkWorktreeChanges: vi.fn(),
  hasPublishableChanges: vi.fn(),
  resolveDefaultBranchIn: vi.fn(),
}));

vi.mock('../auto-git.js', async () => ({
  ...(await vi.importActual<typeof import('../auto-git.js')>('../auto-git.js')),
  checkWorktreeChanges: mocks.checkWorktreeChanges,
}));
vi.mock('../finalize/net-diff.js', async () => ({
  ...(await vi.importActual<typeof import('../finalize/net-diff.js')>('../finalize/net-diff.js')),
  hasPublishableChanges: mocks.hasPublishableChanges,
}));
vi.mock('../git-default-branch.js', async () => ({
  ...(await vi.importActual<typeof import('../git-default-branch.js')>('../git-default-branch.js')),
  resolveDefaultBranchIn: mocks.resolveDefaultBranchIn,
}));

const { default: createSessionRoutes } = await import('./sessions.js');

function makeApp(opts: {
  id?: string;
  behind?: string;
  revListFails?: boolean;
  running?: boolean;
  latestRun?: { id: string; status: string };
  session?: Partial<SessionRow>;
}) {
  const session = {
    id: opts.id ?? 'sess-1',
    agent_id: 'agent-1',
    worktree_path: '/tmp/wt',
    worktree_branch: 'feature/x',
    session_mode: 'chat',
    ask_mode: 0,
    finalize_automation: 'manual',
    deleted_at: null,
    ...opts.session,
  } as SessionRow;
  const git = vi.fn(async (args: string[]) =>
    args[0] === 'rev-list'
      ? opts.revListFails
        ? { exitCode: 128, stdout: '', stderr: 'bad revision' }
        : { exitCode: 0, stdout: `${opts.behind ?? '0'}\n`, stderr: '' }
      : { exitCode: 0, stdout: '', stderr: '' },
  );
  const activeProcesses = new Map<string, unknown>();
  if (opts.running) activeProcesses.set('sess-1', {});
  const handleCancel = vi.fn();
  const deps = {
    stmts: {
      getSession: { get: vi.fn(() => session) },
      getKanbanCardBySession: { get: vi.fn(() => undefined) },
      getKanbanEpic: { get: vi.fn(() => undefined) },
      clearSessionPendingRetarget: { run: vi.fn() },
      getLatestFinalizeRunForSession: { get: vi.fn(() => opts.latestRun) },
      getPushedFinalizeRunForSession: { get: vi.fn(() => undefined) },
    },
    config: { publicUrl: null },
    activeProcesses,
    handleCancel,
    getSessionWorktreeIo: vi.fn(async () => ({ sharing: 'host-shared', hostPath: '/tmp/wt', git })),
    findAgent: vi.fn(() => ({
      project: { id: 'agent-hub', name: 'agent-hub', mode: 'dev', agents: [] },
      agent: { id: 'agent-1', role: 'dev' },
    })),
    broadcast: vi.fn(),
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  app.use(createSessionRoutes(deps));
  return { app, git, handleCancel };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkWorktreeChanges.mockResolvedValue({
    hasUncommitted: false,
    hasUnpushed: true,
    branch: 'feature/x',
    commitsAhead: 1,
    headSha: 'abc',
  });
  mocks.hasPublishableChanges.mockResolvedValue(true);
  mocks.resolveDefaultBranchIn.mockResolvedValue('main');
});

describe('GET /api/sessions/:id/finalize-readiness', () => {
  it('is ready for a committed, current, idle session and names its project', async () => {
    const { app, git } = makeApp({});
    const res = await request(app).get('/api/sessions/sess-1/finalize-readiness').expect(200);
    expect(res.body).toMatchObject({
      sessionId: 'sess-1',
      projectId: 'agent-hub',
      ready: true,
      blockers: [],
      baseBranch: 'main',
      behindBase: 0,
      finalizeAutomation: 'manual',
    });
    expect(git).toHaveBeenCalledWith(['rev-list', '--count', 'HEAD..origin/main']);
  });

  it('reports uncommitted work, a branch behind main, a running turn and an open run', async () => {
    mocks.checkWorktreeChanges.mockResolvedValue({
      hasUncommitted: true,
      hasUnpushed: false,
      branch: 'feature/x',
      commitsAhead: 0,
      headSha: 'abc',
    });
    const { app } = makeApp({
      behind: '4',
      running: true,
      latestRun: { id: 'run-9', status: 'reviewing' },
    });
    const res = await request(app).get('/api/sessions/sess-1/finalize-readiness').expect(200);
    expect(res.body.ready).toBe(false);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toEqual([
      'uncommitted_changes',
      'behind_base',
      'turn_running',
      'run_in_progress',
    ]);
    expect(res.body.behindBase).toBe(4);
  });

  it('fails closed when the default branch cannot be found', async () => {
    mocks.resolveDefaultBranchIn.mockResolvedValue(null);
    const { app, git } = makeApp({});
    const res = await request(app).get('/api/sessions/sess-1/finalize-readiness').expect(200);
    expect(res.body.ready).toBe(false);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toEqual(['base_unresolved']);
    expect(res.body.blockers[0].message).toContain('default branch could not be found');
    expect(git).not.toHaveBeenCalledWith(expect.arrayContaining(['rev-list']));
  });

  it('fails closed when neither base ref can be compared', async () => {
    const { app, git } = makeApp({ revListFails: true });
    const res = await request(app).get('/api/sessions/sess-1/finalize-readiness').expect(200);
    expect(res.body.ready).toBe(false);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toEqual(['base_unresolved']);
    expect(res.body.blockers[0].message).toContain('could not be compared with main');
    expect(git).toHaveBeenCalledWith(['rev-list', '--count', 'HEAD..origin/main']);
    expect(git).toHaveBeenCalledWith(['rev-list', '--count', 'HEAD..main']);
  });

  // The CLI has exited, so no activeProcesses entry, but the turn goes on.
  const turnCodes = async (id: string) => {
    const { app } = makeApp({ id });
    const res = await request(app).get(`/api/sessions/${id}/finalize-readiness`).expect(200);
    return { ready: res.body.ready, codes: res.body.blockers.map((b: { code: string }) => b.code) };
  };

  it('is not ready while the exit handler runs host actions, such as an approval wait', async () => {
    const release = agentActivity.begin('sess-host-action');
    try {
      expect(await turnCodes('sess-host-action')).toEqual({
        ready: false,
        codes: ['turn_running'],
      });
    } finally {
      release();
    }
  });

  it('is not ready while a continuation is scheduled but not yet spawned', async () => {
    agentActivity.hold('sess-continuation');
    expect(await turnCodes('sess-continuation')).toEqual({
      ready: false,
      codes: ['turn_running'],
    });
  });

  it('is not ready while the turn-end tail commits and rebases', async () => {
    beginTurnTail('sess-tail');
    try {
      expect(await turnCodes('sess-tail')).toEqual({ ready: false, codes: ['turn_running'] });
    } finally {
      endTurnTail('sess-tail');
    }
  });

  it('does not read a desktop-run worktree and says where Finalize starts', async () => {
    const { app, git } = makeApp({
      session: {
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Ryans-MBP',
      } as Partial<SessionRow>,
    });
    const res = await request(app).get('/api/sessions/sess-1/finalize-readiness').expect(200);
    expect(res.body.blockers.map((b: { code: string }) => b.code)).toEqual(['desktop_run']);
    expect(res.body.blockers[0].message).toContain('Ryans-MBP');
    expect(git).not.toHaveBeenCalled();
  });
});

describe('POST /api/sessions/:id/cancel', () => {
  it("calls the chat socket's cancel handler and reports whether a turn ran", async () => {
    const { app, handleCancel } = makeApp({ running: true });
    const res = await request(app).post('/api/sessions/sess-1/cancel').expect(200);
    expect(res.body).toEqual({ ok: true, sessionId: 'sess-1', wasRunning: true });
    expect(handleCancel).toHaveBeenCalledWith('sess-1');
  });

  it('404s an archived session without cancelling', async () => {
    const { app, handleCancel } = makeApp({ session: { deleted_at: '2026-12-01' } });
    await request(app).post('/api/sessions/sess-1/cancel').expect(404);
    expect(handleCancel).not.toHaveBeenCalled();
  });
});
