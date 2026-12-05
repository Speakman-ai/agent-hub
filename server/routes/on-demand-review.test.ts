/**
 * The on-demand review routes on a Hub (not the desktop app's local server),
 * and replies on on-demand findings through the finding reply route.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';
import {
  finishOnDemandReview,
  insertOnDemandReview,
  listOnDemandFindings,
  updateOnDemandReview,
} from '../on-demand-review/store.js';
import { OnDemandReviewSchema } from './on-demand-review.js';
import { FinalizeShipStateResponseSchema } from './finalize.openapi.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

function seedSession(): string {
  const id = `odr-route-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, created_at, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(id, `agent-${uuidv4().slice(0, 8)}`, 'On-demand route session');
  return id;
}

function seedReview(sessionId: string): { reviewId: string; findingId: string } {
  const db = getDb();
  const row = insertOnDemandReview(db, {
    sessionId,
    projectId: 'proj',
    startedBy: null,
    ranOn: null,
  });
  finishOnDemandReview(db, row.id, {
    status: 'changes_requested',
    verdict: 'changes_requested',
    findings: [{ file_path: 'src/a.ts', line_start: 4, line_end: 6, body: '**[5/10]** Fix it.' }],
  });
  return { reviewId: row.id, findingId: listOnDemandFindings(db, row.id)[0].id };
}

describe('on-demand review routes', () => {
  it('refuses a session this Hub runs: reviews run only on the machine with the code', async () => {
    const sessionId = seedSession();
    const res = await request.post(`/api/sessions/${sessionId}/on-demand-review`).expect(409);
    expect(res.body.error).toBe('not_on_this_machine');
    const runs = getDb()
      .prepare('SELECT COUNT(*) AS n FROM finalize_runs WHERE session_id = ?')
      .get(sessionId) as { n: number };
    expect(runs.n).toBe(0);
  });

  it('rejects an engine a review cannot run with', async () => {
    const sessionId = seedSession();
    const res = await request
      .post(`/api/sessions/${sessionId}/on-demand-review`)
      .send({ engine: 'gemini-cli' })
      .expect(400);
    expect(res.body.error).toBe('invalid_body');
  });

  it.each(['-x', 'a b', 'a..b', 'x.lock', 'a~1'])(
    'rejects the unsafe base branch %j',
    async (baseBranch) => {
      const sessionId = seedSession();
      const res = await request
        .post(`/api/sessions/${sessionId}/on-demand-review`)
        .send({ baseBranch })
        .expect(400);
      expect(res.body.error).toBe('invalid_base_branch');
    },
  );

  it('rejects a base branch that is not a string or null', async () => {
    const sessionId = seedSession();
    const res = await request
      .post(`/api/sessions/${sessionId}/on-demand-review`)
      .send({ baseBranch: 7 })
      .expect(400);
    expect(res.body.error).toBe('invalid_body');
  });

  it('refuses the branch list for a session this Hub runs', async () => {
    const sessionId = seedSession();
    const res = await request
      .get(`/api/sessions/${sessionId}/on-demand-review/branches`)
      .expect(409);
    expect(res.body.error).toBe('not_on_this_machine');
    await request.get(`/api/sessions/${sessionId}/on-demand-review/branches?limit=0`).expect(400);
  });

  it('404s for an unknown session', async () => {
    await request.post('/api/sessions/nope-missing/on-demand-review').expect(404);
  });

  it('says nothing runs when cancelling with no review', async () => {
    const sessionId = seedSession();
    const res = await request
      .post(`/api/sessions/${sessionId}/on-demand-review/cancel`)
      .expect(409);
    expect(res.body.error).toBe('not_running');
  });

  it('reads the latest review with its findings', async () => {
    const sessionId = seedSession();
    expect(
      (await request.get(`/api/sessions/${sessionId}/on-demand-review`).expect(200)).body,
    ).toEqual({ review: null, running: false, history: [], baseChoice: null });
    seedReview(sessionId);
    const res = await request.get(`/api/sessions/${sessionId}/on-demand-review`).expect(200);
    expect(res.body.running).toBe(false);
    expect(res.body.review).toMatchObject({
      status: 'changes_requested',
      findings: [{ path: 'src/a.ts', lineStart: 4, lineEnd: 6, severity: 5 }],
    });
    expect(res.body.history).toHaveLength(1);
  });

  it('returns why the review read only the diff, matching the schema', async () => {
    const sessionId = seedSession();
    const { reviewId } = seedReview(sessionId);
    let res = await request.get(`/api/sessions/${sessionId}/on-demand-review`).expect(200);
    expect(res.body.review.diffOnly).toBeNull();
    expect(OnDemandReviewSchema.safeParse(res.body.review).success).toBe(true);
    updateOnDemandReview(getDb(), reviewId, { diff_only: 'reads_failed' });
    res = await request.get(`/api/sessions/${sessionId}/on-demand-review`).expect(200);
    expect(res.body.review.diffOnly).toBe('reads_failed');
    expect(res.body.history[0].diffOnly).toBe('reads_failed');
    expect(OnDemandReviewSchema.safeParse(res.body.review).success).toBe(true);
  });

  it('takes replies on on-demand findings without an outcome, and refuses disputes', async () => {
    const sessionId = seedSession();
    const { findingId } = seedReview(sessionId);
    const reply = await request
      .post(`/api/sessions/${sessionId}/finalize-findings/${findingId}/replies`)
      .send({ body: 'Will do' })
      .expect(201);
    expect(reply.body.reply.body).toBe('Will do');
    expect(reply.body.reply).not.toHaveProperty('outcome');

    const dispute = await request
      .post(`/api/sessions/${sessionId}/finalize-findings/${findingId}/replies`)
      .send({ body: 'Wrong', kind: 'dispute' })
      .expect(400);
    expect(dispute.body.error).toBe('dispute_not_supported');

    const ship = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(ship.body).success).toBe(true);
    expect(ship.body.onDemandReview).toMatchObject({
      status: 'changes_requested',
      findingCount: 1,
    });
    const finding = ship.body.findings.find((f: { id: string }) => f.id === findingId);
    expect(finding).toMatchObject({ onDemand: true, status: 'open', round: null, line: 4 });
    expect(finding.replies).toEqual([expect.objectContaining({ body: 'Will do', kind: 'reply' })]);
    expect(finding.replies[0]).not.toHaveProperty('outcome');
  });
});
