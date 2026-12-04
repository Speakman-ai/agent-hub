/**
 * POST /api/sessions/:sessionId/finalize-findings/:findingId/replies, and the
 * finding fields of the ship state it feeds: replies, and findings a later
 * review pass no longer raised reported as settled.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';
import { FinalizeShipStateResponseSchema } from './finalize.openapi.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

function seedSession(): string {
  const id = `sess-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, created_at, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(id, `agent-${uuidv4().slice(0, 8)}`, 'Finding replies session');
  return id;
}

function seedRun(sessionId: string): string {
  const id = `run-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (
        id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
        trigger_source, worktree_path, triggered_by_user_id, author_name, author_email,
        active_seconds_consumed, started_at, ended_at, mode
      ) VALUES (?, 'card-1', ?, 'proj', 'feature/x', 'abc123', ?, 'failed', 'review', 'ui_button',
        '/hub/wt/s1', 'user-1', 'T', 't@example.com', 0, 1000, 2000, 'full')`,
    )
    .run(id, sessionId, `idem-${uuidv4()}`);
  return id;
}

function seedRound(runId: string, round: number, headSha: string | null = null): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_review_rounds (id, run_id, project_id, card_id, session_id, round, verdict, finding_count, created_at, head_sha)
       VALUES (?, ?, 'proj', NULL, NULL, ?, 'changes_requested', 0, 1, ?)`,
    )
    .run(uuidv4(), runId, round, headSha);
}

function seedFinding(
  runId: string,
  round: number,
  body: string,
  stillRaised: number | null = null,
): string {
  const threadId = `thread-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO finalize_review_findings
        (id, round_id, run_id, project_id, round, file_path, line_start, line_end, category,
         severity, cluster_key, fingerprint, body, still_raised, created_at, thread_id)
       VALUES (?, 'r', ?, 'proj', ?, 'src/a.ts', 4, 4, 'bug', 6, NULL, 'fp', ?, ?, 1, ?)`,
    )
    .run(uuidv4(), runId, round, body, stillRaised, threadId);
  return threadId;
}

const replyPath = (sessionId: string, findingId: string) =>
  `/api/sessions/${sessionId}/finalize-findings/${encodeURIComponent(findingId)}/replies`;

describe('POST /api/sessions/:sessionId/finalize-findings/:findingId/replies', () => {
  it('records a reply and a dispute that come back with the finding in the ship state', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId);
    seedRound(runId, 1);
    const findingId = seedFinding(runId, 1, 'Null check missing');

    const reply = await request
      .post(replyPath(sessionId, findingId))
      .send({ body: '  Looking at it now  ' })
      .expect(201);
    expect(reply.body.reply).toMatchObject({ kind: 'reply', body: 'Looking at it now' });
    await request
      .post(replyPath(sessionId, findingId))
      .send({ body: 'The caller already checks it', kind: 'dispute' })
      .expect(201);

    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    const finding = res.body.findings.find((f: { id: string }) => f.id === findingId);
    expect(finding.replies.map((r: { kind: string; body: string }) => [r.kind, r.body])).toEqual([
      ['reply', 'Looking at it now'],
      ['dispute', 'The caller already checks it'],
    ]);
    expect(typeof finding.replies[0].author).toBe('string');
    // Neither has been weighed by a review pass yet.
    expect(finding.replies.map((r: { outcome: string }) => r.outcome)).toEqual([
      'pending',
      'pending',
    ]);
    expect(reply.body.reply.outcome).toBe('pending');
  });

  it('refuses an empty reply and a finding the session does not have', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId);
    seedRound(runId, 1);
    const findingId = seedFinding(runId, 1, 'Something');
    const empty = await request
      .post(replyPath(sessionId, findingId))
      .send({ body: '   ' })
      .expect(400);
    expect(empty.body.message).toMatch(/1 to 4000 characters/);

    const other = seedSession();
    const missing = await request
      .post(replyPath(other, findingId))
      .send({ body: 'hi' })
      .expect(404);
    expect(missing.body).toMatchObject({ error: 'finding_not_found' });
  });
});

describe('ship state findings across review passes', () => {
  it('reports a finding the latest pass no longer raised as settled, and drops one it raised again', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId);
    seedRound(runId, 1, 'aaaaaa1');
    seedRound(runId, 2, 'bbbbbb2');
    const fixed = seedFinding(runId, 1, 'fixed since', 0);
    seedFinding(runId, 1, 'raised again', 1);
    const latest = seedFinding(runId, 2, 'raised again, round 2');

    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    const byId = Object.fromEntries(
      res.body.findings.map((f: { id: string; status: string; round: number; commit: string }) => [
        f.id,
        [f.status, f.round, f.commit],
      ]),
    );
    // Each finding names the commit its own pass read: the kept one is older.
    expect(byId).toEqual({
      [fixed]: ['settled', 1, 'aaaaaa1'],
      [latest]: ['open', 2, 'bbbbbb2'],
    });
  });
});
