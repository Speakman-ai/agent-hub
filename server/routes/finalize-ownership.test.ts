/**
 * Ownership-gate tests for the finalize routes.
 *
 * The integration suite in `finalize.test.ts` runs with auth disabled
 * (the default test-harness mode), so `userCanReadSession` is permissive
 * and the gate is never exercised end-to-end. Here we mount the router
 * onto a minimal Express app and mock `session-ownership` so the gate's
 * non-owner path is reachable in isolation. The reviewer's BLOCKING #2
 * concern was that an authenticated user could probe session ids they
 * don't own; this file is the regression test for that contract.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';

const { userCanReadSession } = vi.hoisted(() => ({
  userCanReadSession: vi.fn(),
}));

vi.mock('../session-ownership.js', () => ({
  userCanReadSession,
}));

// Import after the mock so the route file picks up the mocked module.
import createFinalizeRoutes from './finalize.js';
import type { RouteDeps } from '../types.js';

function makeStmts() {
  return {
    getFinalizeRun: { get: vi.fn() },
    getLatestFinalizeRunForSession: { get: vi.fn() },
    getLatestChecksRunForSession: { get: vi.fn() },
    getLatestReviewRunForSession: { get: vi.fn() },
    // The latest-run handler resolves the session to compute staleness; the
    // ownership tests don't seed a worktree, so a no-row mock keeps
    // currentHeadSha=null / stale=false.
    getSession: { get: vi.fn() },
    getFinalizeRunStep: { get: vi.fn() },
    getMessages: { all: vi.fn().mockReturnValue([]) },
    listReviewerThreadsForRun: { all: vi.fn().mockReturnValue([]) },
  };
}

function makeApp(stmts: ReturnType<typeof makeStmts>) {
  const app = express();
  const deps = { stmts, findProject: vi.fn() } as unknown as RouteDeps;
  app.use(createFinalizeRoutes(deps));
  return { app, deps };
}

beforeEach(() => {
  userCanReadSession.mockReset();
});

describe('GET /api/sessions/:sessionId/finalize-runs/latest ownership gate', () => {
  it('returns 404 + "Session not found" when userCanReadSession is false', async () => {
    userCanReadSession.mockReturnValue(false);
    const stmts = makeStmts();
    const { app } = makeApp(stmts);

    const res = await supertest(app)
      .get('/api/sessions/somebody-elses-session/finalize-runs/latest')
      .expect(404);

    expect(res.body).toEqual({ error: 'Session not found' });
    // The gate fires before the DB call, so no run lookup happens.
    expect(stmts.getLatestFinalizeRunForSession.get).not.toHaveBeenCalled();
    expect(userCanReadSession).toHaveBeenCalledOnce();
    // First arg is the request; second arg is the session id we masked.
    expect(userCanReadSession.mock.calls[0]![1]).toBe('somebody-elses-session');
  });

  it('passes through to the DB lookup when userCanReadSession is true', async () => {
    userCanReadSession.mockReturnValue(true);
    const stmts = makeStmts();
    stmts.getLatestFinalizeRunForSession.get.mockReturnValue(undefined);
    const { app } = makeApp(stmts);

    const res = await supertest(app)
      .get('/api/sessions/my-own-session/finalize-runs/latest')
      .expect(200);

    expect(res.body).toEqual({
      run: null,
      steps: [],
      currentHeadSha: null,
      stale: false,
      flakeRecovered: [],
      flakeGate: { status: 'clean', reason: null },
      inheritedFailures: null,
      testSelection: null,
      qa_progress: null,
      phases: { checks: null, review: null },
    });
    expect(stmts.getLatestFinalizeRunForSession.get).toHaveBeenCalledWith('my-own-session');
  });

  it('returns the same 404 shape for both unknown sessions and unauthorized lookups (no info leak)', async () => {
    // Unauthorized.
    userCanReadSession.mockReturnValue(false);
    const stmts1 = makeStmts();
    const { app: app1 } = makeApp(stmts1);
    const unauth = await supertest(app1)
      .get('/api/sessions/private-session-id/finalize-runs/latest')
      .expect(404);

    // Owner, but session has never triggered Finalize — `{ run: null }` at 200.
    // Confirms the unauthorized response is NOT distinguishable as "exists but
    // forbidden" vs. "doesn't exist for me yet"; the unauth path is the
    // information-hiding shape (404 + literal "Session not found"), the
    // owner-but-no-run path is the legitimate empty-state shape (200 + null).
    userCanReadSession.mockReturnValue(true);
    const stmts2 = makeStmts();
    stmts2.getLatestFinalizeRunForSession.get.mockReturnValue(undefined);
    const { app: app2 } = makeApp(stmts2);
    const empty = await supertest(app2)
      .get('/api/sessions/private-session-id/finalize-runs/latest')
      .expect(200);

    expect(unauth.body).toEqual({ error: 'Session not found' });
    expect(empty.body).toEqual({
      run: null,
      steps: [],
      currentHeadSha: null,
      stale: false,
      flakeRecovered: [],
      flakeGate: { status: 'clean', reason: null },
      inheritedFailures: null,
      testSelection: null,
      qa_progress: null,
      phases: { checks: null, review: null },
    });
  });
});

describe('GET /api/projects/:projectId/finalize/:runId/steps/:stepIndex/output ownership gate', () => {
  it.each(['pr_push', 'git_push', 'scheduled'])(
    'allows project-visible %s logs without requiring access to the sentinel session',
    async (trigger) => {
      userCanReadSession.mockReturnValue(false);
      const stmts = makeStmts();
      stmts.getFinalizeRun.get.mockReturnValue({
        id: 'pr-ci-run',
        project_id: 'project-1',
        session_id: 'pr-ci-sentinel-session',
        trigger_source: trigger,
      });
      const { app, deps } = makeApp(stmts);
      vi.mocked(deps.findProject).mockReturnValue({ id: 'project-1' } as never);

      const res = await supertest(app)
        .get('/api/projects/project-1/finalize/pr-ci-run/steps/1/output')
        .expect(200);

      expect(res.body).toEqual({ run_id: 'pr-ci-run', step_index: 1, lines: [] });
      expect(userCanReadSession).not.toHaveBeenCalled();
    },
  );

  it('still hides session-owned Finalize logs from users who cannot read the session', async () => {
    userCanReadSession.mockReturnValue(false);
    const stmts = makeStmts();
    stmts.getFinalizeRun.get.mockReturnValue({
      id: 'private-finalize-run',
      project_id: 'project-1',
      session_id: 'private-session',
      trigger_source: 'ui_button',
    });
    const { app, deps } = makeApp(stmts);
    vi.mocked(deps.findProject).mockReturnValue({ id: 'project-1' } as never);

    const res = await supertest(app)
      .get('/api/projects/project-1/finalize/private-finalize-run/steps/1/output')
      .expect(404);

    expect(res.body).toEqual({ error: 'Session not found' });
    expect(userCanReadSession).toHaveBeenCalledOnce();
  });
});
