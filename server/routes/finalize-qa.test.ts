/** `GET /api/sessions/:id/finalize-qa` and the screenshots a session may read through it. */
import '../test/setup.js';
import { randomUUID } from 'crypto';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import {
  addQaCase,
  approveQaPlan,
  recordQaResult,
  startQaRun,
  markQaRunRunning,
} from '../qa-status.js';
import { getRequest } from '../test/helpers.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
let request: supertest.Agent;
beforeAll(async () => {
  request = await getRequest();
});

const session = (id: string) =>
  getStmts().createSession.run(id, 'agent-x', 'S', 'claude-code', 'sonnet', 0, 0, 1);
const upload = async (sessionId: string): Promise<string> =>
  (
    await request
      .post(`/api/sessions/${sessionId}/artifacts`)
      .set('Content-Type', 'image/png')
      .set('X-Filename', 'shot.png')
      .send(PNG)
      .expect(200)
  ).body.id;

/** A Finalize run of a new session whose QA run failed its only case. */
async function seed() {
  const own = `own-${randomUUID()}`;
  const qa = `qa-${randomUUID()}`;
  session(own);
  session(qa);
  const runId = randomUUID();
  const s = getStmts();
  s.insertFinalizeRun.run(
    ...[runId, 'card', own, 'proj', 'b', 'a'.repeat(40), runId, 'running', null, 'ui_button'],
    ...[null, 'u', 'n', 'e', null, Date.now(), 'full'],
  );
  const env = randomUUID();
  createQaEnvironmentStore(getDb()).insert({
    id: env,
    runId,
    sessionId: own,
    projectId: 'proj',
    orgId: 'org',
    headSha: 'a'.repeat(40),
    attempt: 1,
    source: 'preview',
    runnerKind: 'local',
    runnerRef: 'r',
    waitingReason: null,
    createdAt: Date.now(),
    deadlineAt: Date.now() + 1000,
  });
  const planId = randomUUID();
  s.insertQaPlan.run(planId, 'proj', 'P', '', '', null, null, null, 0, 5, null);
  const qaCase = addQaCase(planId, { title: 'Add', steps: 'Go', expected: 'Shown' });
  approveQaPlan(planId, 'u');
  const { run } = startQaRun(planId);
  s.setQaRunSession.run(qa, run.id);
  s.setQaRunFinalizeEnvironment.run(env, 'a'.repeat(40), run.id);
  markQaRunRunning(run.id);
  const shot = await upload(qa);
  const unlisted = await upload(qa);
  recordQaResult(run.id, qaCase.id, {
    verdict: 'fail',
    actual: 'Not shown',
    screenshotArtifactIds: [shot],
  });
  const outcome = (over: object) =>
    getDb()
      .prepare('UPDATE finalize_runs SET qa_outcome = ? WHERE id = ?')
      .run(
        JSON.stringify({
          status: 'failed',
          mode: 'required',
          headSha: 'a'.repeat(40),
          testedHeadSha: 'a'.repeat(40),
          reasonCode: 'cases_failed',
          qaRunId: run.id,
          ...over,
        }),
        runId,
      );
  outcome({});
  return { own, qa, runId, env, qaRunId: run.id, shot, unlisted, outcome };
}

describe('GET /api/sessions/:sessionId/finalize-qa', () => {
  it('returns the cases, also while the next round is running', async () => {
    const { own, qaRunId, shot, outcome } = await seed();
    const expected = {
      qaRunId,
      testedHeadSha: 'a'.repeat(40),
      cases: [
        {
          number: 1,
          title: 'Add',
          verdict: 'fail',
          actual: 'Not shown',
          screenshots: [{ id: shot }],
          // One attempt says nothing yet about the change.
          result: 'not_verified',
          attempts: [{ qaRunId, verdict: 'fail', screenshots: [{ id: shot }] }],
        },
      ],
    };
    const first = await request.get(`/api/sessions/${own}/finalize-qa`).expect(200);
    expect(first.body.report).toMatchObject(expected);
    outcome({ status: 'not_verified', reasonCode: 'in_progress', headSha: 'b', qaRunId: null });
    const next = await request.get(`/api/sessions/${own}/finalize-qa`).expect(200);
    expect(next.body.report).toMatchObject(expected);
  });

  it('is empty for a session that never ran Finalize', async () => {
    const res = await request.get('/api/sessions/none/finalize-qa').expect(200);
    expect(res.body).toEqual({ runId: null, runStatus: null, report: null });
  });
});

describe('GET /api/sessions/:sessionId/finalize-qa/:qaRunId/screenshots/:artifactId', () => {
  it('serves only screenshots of QA runs of the session itself', async () => {
    const a = await seed();
    const b = await seed();
    const get = (sessionId: string, qaRunId: string, artifactId: string) =>
      request.get(`/api/sessions/${sessionId}/finalize-qa/${qaRunId}/screenshots/${artifactId}`);

    const ok = await get(a.own, a.qaRunId, a.shot).expect(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.body).toEqual(PNG);

    await get(b.own, a.qaRunId, a.shot).expect(404);
    await get(a.own, a.qaRunId, b.shot).expect(404);
    await get(a.own, b.qaRunId, b.shot).expect(404);
    // In the QA session, but not attached to a result.
    await get(a.own, a.qaRunId, a.unlisted).expect(404);
  });
});

describe('one round of a session', () => {
  it('is read by its QA run, only from the session it tested', async () => {
    const a = await seed();
    const b = await seed();
    a.outcome({ qaRunId: 'a newer round' });
    const res = await request
      .get(`/api/sessions/${a.own}/finalize-qa?qaRunId=${a.qaRunId}`)
      .expect(200);
    expect(res.body.report.cases).toMatchObject([
      { number: 1, steps: 'Go', attempts: [{ qaRunId: a.qaRunId, actual: 'Not shown' }] },
    ]);
    await request.get(`/api/sessions/${b.own}/finalize-qa?qaRunId=${a.qaRunId}`).expect(404);
  });

  it('comes with the latest run, so a reload keeps it', async () => {
    const { own, qaRunId, env, outcome } = await seed();
    outcome({
      status: 'not_verified',
      reasonCode: 'in_progress',
      qaRunId: null,
      round: 2,
      recordedAt: 0,
    });
    const res = await request.get(`/api/sessions/${own}/finalize-runs/latest`).expect(200);
    expect(res.body.qa_progress).toMatchObject({
      round: 2,
      active: true,
      outcome: null,
      qaRunId,
      environment: { id: env },
    });
  });

  it('gives the start log, only to the session it belongs to', async () => {
    const a = await seed();
    const b = await seed();
    createQaEnvironmentStore(getDb()).appendLog(a.env, ['==> Build', '\u001b[31mBoom\u001b[0m']);
    const url = (own: string) => `/api/sessions/${own}/finalize-qa/environments/${a.env}/log`;
    const res = await request.get(url(a.own)).expect(200);
    expect(res.body.lines).toEqual(['==> Build', 'Boom']);
    await request.get(url(b.own)).expect(404);
  });
});
