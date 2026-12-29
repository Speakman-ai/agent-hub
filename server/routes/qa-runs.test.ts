import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express, { type Express } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from '../db.js';
import { maybeArchiveQaRunSession } from '../qa-run-session-archive.js';
import { addQaCase, approveQaPlan, cancelQaRun, startQaRun } from '../qa-status.js';
import type { Agent, Project, RouteDeps } from '../types.js';
import createQaGoneRoutes from './qa-gone.js';
import createQaRunRoutes from './qa-runs.js';

const broadcast = vi.fn();
const project = (id: string): Project =>
  ({ id, name: id, agents: [{ id: `${id}-qa`, name: 'QA', role: 'qa' } as Agent] }) as Project;
const projects: Record<string, Project> = { proj: project('proj'), other: project('other') };
const SESSION = 'run-session';

let app: Express;

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-run-routes-')));
  app = express();
  app.use(express.json());
  const deps = { broadcast, findProject: (id: string) => projects[id] ?? null };
  app.use(createQaRunRoutes(deps as unknown as RouteDeps));
  app.use(createQaGoneRoutes());
});

beforeEach(() => {
  getDb().exec('DELETE FROM qa_plans; DELETE FROM artifacts; DELETE FROM sessions');
  vi.clearAllMocks();
});

/** A running run of a two-case Finalize plan, in its own hidden session. */
function runningRun(opts: { environment?: boolean; session?: boolean } = {}) {
  const s = getStmts();
  const planId = `plan-${Math.random().toString(36).slice(2)}`;
  s.insertQaPlan.run(planId, 'proj', 'Checkout', '', '', null, null, null, 0, 5, null);
  getDb().prepare(`UPDATE qa_plans SET kind = 'finalize' WHERE id = ?`).run(planId);
  const caseIds = ['Login', 'Pay'].map((title) => addQaCase(planId, { title }).id);
  approveQaPlan(planId);
  const runId = startQaRun(planId).run.id;
  if (opts.environment !== false) {
    s.setQaRunFinalizeEnvironment.run('env', 'a'.repeat(40), runId);
  }
  if (opts.session !== false) {
    s.createSession.run(SESSION, 'proj-qa', 'QA run', 'claude-code', 'sonnet', 0, 0, 1);
    s.updateSessionMode.run('qa', SESSION);
    s.markSessionHidden.run(SESSION);
    s.setQaRunSession.run(SESSION, runId);
  }
  s.setQaRunStatus.run({ status: 'running', id: runId });
  const base = `/api/projects/proj/qa/plans/${planId}/runs/${runId}`;
  const post = (body: object, status = 200) =>
    request(app).post(`${base}/results`).send(body).expect(status);
  return { planId, runId, caseIds: caseIds as [string, string], base, post };
}

function addArtifact(id: string, sessionId: string, filename = `${id}.png`): void {
  getDb()
    .prepare(
      `INSERT INTO artifacts (id, session_id, filename, content_type, size, storage_kind, storage_key)
       VALUES (?, ?, ?, 'image/png', 1, 'local', ?)`,
    )
    .run(id, sessionId, filename, id);
}

const summaries = () =>
  getDb()
    .prepare(`SELECT content, metadata FROM messages WHERE session_id = ? AND role = 'assistant'`)
    .all(SESSION) as Array<{ content: string; metadata: string }>;
const actions = () => broadcast.mock.calls.map(([e]) => e.action).filter(Boolean);

describe('results', () => {
  it('finish the run once every case has one, and post a summary', async () => {
    const { planId, runId, caseIds, base, post } = runningRun();
    addArtifact('shot-1', SESSION, 'login.png');
    const first = await post({
      caseId: caseIds[0],
      verdict: 'pass',
      screenshotArtifactIds: ['shot-1'],
    });
    expect(first.body).toMatchObject({
      result: { caseId: caseIds[0], verdict: 'pass', blockedReason: null },
      run: { id: runId, status: 'running', caseIds },
    });
    expect(summaries()).toEqual([]);

    const last = await post({ caseId: caseIds[1], verdict: 'fail', actual: 'No total' });
    expect(last.body.run).toMatchObject({ status: 'failed', finishedAt: expect.any(String) });
    expect(actions()).toEqual(['result_recorded', 'result_recorded', 'run_finished']);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'message_added', sessionId: SESSION }),
    );
    const [summary, ...more] = summaries();
    expect(more).toEqual([]);
    expect(JSON.parse(summary!.metadata)).toEqual({ kind: 'qa_run_summary', planId, runId });
    expect(summary!.content).toContain('QA run #1 failed');
    expect(summary!.content).toContain('2 case(s): 1 passed, 1 failed.');
    expect(summary!.content).toContain('1. **Login**: pass · screenshots: `login.png`');
    expect(summary!.content).toMatch(/2\. \*\*Pay\*\*: fail$/m);

    const read = await request(app).get(base).expect(200);
    expect(read.body.run.status).toBe('failed');
    expect(read.body.results).toHaveLength(2);
    // Nothing changes a finished run.
    expect((await post({ caseId: caseIds[1], verdict: 'pass' }, 409)).body.code).toBe(
      'run_not_running',
    );
    // No finding card: the failure goes back to the session through Finalize.
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM kanban_cards').get()).toEqual({ n: 0 });
  });

  it('finishing early counts the missing cases', async () => {
    const { caseIds, base, post } = runningRun();
    await post({ caseId: caseIds[0], verdict: 'blocked' });
    const res = await request(app).post(`${base}/finish`).expect(200);
    expect(res.body.run.status).toBe('failed');
    expect(summaries()[0]!.content).toContain(
      '2 case(s): 0 passed, 0 failed, 1 blocked, 1 without a result.',
    );
    await request(app).post(`${base}/finish`).expect(409);
  });

  it('take only screenshots the run session uploaded', async () => {
    const { caseIds, base, post } = runningRun();
    addArtifact('own', SESSION);
    addArtifact('foreign', 'some-other-session');
    const result = { caseId: caseIds[0], verdict: 'pass' };
    for (const ids of [['foreign'], ['own', 'missing']]) {
      const res = await post({ ...result, screenshotArtifactIds: ids }, 400);
      expect(res.body).toMatchObject({
        code: 'artifact_not_owned',
        artifactIds: ids.filter((id) => id !== 'own'),
      });
    }
    expect((await request(app).get(base).expect(200)).body.results).toEqual([]);
    const ok = await post({ ...result, screenshotArtifactIds: ['own', 'own'] });
    expect(ok.body.result).toMatchObject({
      screenshotArtifactIds: ['own'],
      screenshots: [{ id: 'own', filename: 'own.png', contentType: 'image/png' }],
    });
  });

  it('refuse screenshots on a run that has no session', async () => {
    const { caseIds, post } = runningRun({ session: false });
    addArtifact('loose', 'anything');
    const res = await post(
      { caseId: caseIds[0], verdict: 'pass', screenshotArtifactIds: ['loose'] },
      400,
    );
    expect(res.body.code).toBe('artifact_not_owned');
  });

  it('take missing test data only described, and with blocked', async () => {
    const { caseIds, post } = runningRun();
    const missing = {
      caseId: caseIds[0],
      verdict: 'blocked',
      blockedReason: 'missing_test_data',
      missingData: ' An overdue invoice ',
    };
    for (const over of [
      { missingData: undefined },
      { missingData: '  ' },
      { verdict: 'fail' },
      { blockedReason: undefined },
    ]) {
      const res = await post({ ...missing, ...over }, 400);
      expect(res.body.code).toBe('invalid_blocked_reason');
    }
    await post({ ...missing, blockedReason: 'other' }, 400);
    expect((await post(missing)).body.result).toMatchObject({
      blockedReason: 'missing_test_data',
      missingData: 'An overdue invoice',
    });
    // Posting again replaces all of it.
    const again = await post({ caseId: caseIds[0], verdict: 'blocked' });
    expect(again.body.result).toMatchObject({ blockedReason: null, missingData: null });
  });

  it('answer 404 across projects, plans and unknown cases, and 400 for a bad verdict', async () => {
    const { planId, runId, caseIds, post } = runningRun();
    const other = runningRun({ session: false });
    for (const url of [
      `/api/projects/other/qa/plans/${planId}/runs/${runId}`,
      `/api/projects/none/qa/plans/${planId}/runs/${runId}`,
      `/api/projects/proj/qa/plans/${planId}/runs/${other.runId}`,
    ]) {
      await request(app).get(url).expect(404);
      await request(app)
        .post(`${url}/results`)
        .send({ caseId: caseIds[0], verdict: 'pass' })
        .expect(404);
    }
    await post({ caseId: other.caseIds[0], verdict: 'pass' }, 404);
    await post({ caseId: caseIds[0], verdict: 'maybe' }, 400);
  });
});

describe('a run without an environment', () => {
  it('takes nothing, whoever started it', async () => {
    const { runId, caseIds, base, post } = runningRun({ environment: false });
    const refused = [
      await post({ caseId: caseIds[0], verdict: 'pass' }, 409),
      await request(app).get(base).expect(409),
      await request(app).post(`${base}/finish`).expect(409),
      await request(app)
        .post(`${base}/sign-ins`)
        .send({ accountId: 'a', result: 'signed_in' })
        .expect(409),
    ];
    for (const res of refused) expect(res.body.code).toBe('no_environment');
    expect(getStmts().getQaRun.get(runId)!.status).toBe('running');
    expect(getStmts().listQaResultsByRun.all(runId)).toEqual([]);
  });
});

describe('the session of a run', () => {
  const archive = (sessionId: string) =>
    maybeArchiveQaRunSession({ stmts: getStmts(), broadcast }, { sessionId }).archived;

  it('is archived once the run is over, and kept while its plan is', () => {
    const { planId, runId } = runningRun();
    expect(archive(SESSION)).toBe(false);
    cancelQaRun(runId);
    expect(archive(SESSION)).toBe(true);
    expect(archive(SESSION)).toBe(false);
    expect(broadcast).toHaveBeenCalledWith({ type: 'session_deleted', sessionId: SESSION });

    getDb().exec(`UPDATE sessions SET deleted_at = datetime('now', '-2 days')`);
    const expired = () =>
      (getStmts().getExpiredArchivedSessions.all() as Array<{ id: string }>).map((r) => r.id);
    expect(expired()).not.toContain(SESSION);
    getDb().prepare('DELETE FROM qa_plans WHERE id = ?').run(planId);
    expect(expired()).toContain(SESSION);
  });

  it('is the only kind that is', () => {
    getStmts().createSession.run('dev', 'proj-dev', 'Work', 'claude-code', 'sonnet', 0, 0, 1);
    expect(archive('dev')).toBe(false);
  });
});

describe('the removed QA module', () => {
  it('tells an old mobile app to update instead of answering with the web page', async () => {
    for (const p of [
      'plans',
      'plans/p1',
      'settings',
      'release-sweeps',
      'release-sweeps/settings',
    ]) {
      const res = await request(app).get(`/api/projects/proj/qa/${p}`).expect(410);
      expect(res.body.error).toBe('Update the app to see QA results.');
    }
  });
});
