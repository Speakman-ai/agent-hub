/**
 * Repeated review findings become check suggestions once they cross the
 * project's session threshold, and stop once a check exists or a person
 * dismisses them.
 */
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { getDb, getStmts, initDb } from '../db.js';
import { setSessionOwner } from '../session-ownership.js';
import { recordReviewRound } from '../finalize/review-history.js';
import { insertCorrectionCheck } from '../correction-checks.js';
import { listFindingCheckSuggestions } from '../finding-check-suggestions.js';
import createFindingCheckSuggestionRoutes from './finding-check-suggestions.js';
import type { Project, RouteDeps, Stmts } from '../types.js';

// Auth is off in tests, which makes every session readable; read strictly by owner.
vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  return {
    ...real,
    userCanReadSession: (req: { authUserId?: string } | undefined, id: string) =>
      real.getSessionOwner(id) === req?.authUserId,
  };
});

const PROJECT = 'finding-suggest-proj';
const project = {
  id: PROJECT,
  name: 'Proj',
  cwd: '/tmp/proj',
  ownerUserId: 'user-1',
  agents: [{ id: 'proj-dev', name: 'Dev', role: 'dev' }],
} as unknown as Project;

let stmts: Stmts;

function mount(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { authUserId: 'user-1', authUser: 'alice', authRole: 'User' });
    next();
  });
  app.use(
    createFindingCheckSuggestionRoutes({
      findProject: (id: string) => (id === PROJECT ? project : null),
    } as unknown as RouteDeps),
  );
  return app;
}

function session(owner = 'user-1', name = 'Work'): string {
  const id = randomUUID();
  stmts.createSession.run(id, 'proj-dev', name, 'claude-code', 'sonnet', 1, 0, 1);
  setSessionOwner(id, owner);
  return id;
}

let clock = 1_000;

/** One review pass in `sessionId` raising a correctness finding on Composer.tsx. */
function review(
  sessionId: string,
  opts: { runId?: string; file?: string; loopRound?: number; body?: string } = {},
) {
  const runId = opts.runId ?? `run-${randomUUID()}`;
  clock += 1_000;
  recordReviewRound(stmts, {
    runId,
    projectId: PROJECT,
    cardId: null,
    sessionId,
    verdict: 'changes_requested',
    loopRound: opts.loopRound ?? 1,
    now: clock,
    findings: [
      {
        file_path: opts.file ?? 'client/src/Composer.tsx',
        line_start: 10,
        line_end: 12,
        body: opts.body ?? 'Waits for state with setTimeout(fn, 0).',
        category: 'correctness',
        thread_id: randomUUID(),
      },
    ],
  });
  return runId;
}

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-finding-suggest-')));
  stmts = getStmts();
});

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM finalize_review_findings');
  db.exec('DELETE FROM finalize_review_rounds');
  db.exec('DELETE FROM correction_checks');
  db.exec('DELETE FROM finding_check_suggestion_dismissals');
  db.exec('DELETE FROM finding_check_suggestion_settings');
});

describe('repeated finding check suggestions', () => {
  it('suggests a pattern only once it reaches the threshold in separate sessions', async () => {
    const a = session('user-1', 'First');
    const b = session('user-1', 'Second');
    // Many rounds in one session count once.
    const run = review(a, { loopRound: 1 });
    review(a, { runId: run, loopRound: 2 });
    review(b);
    review(session(), { file: 'server/other.ts' });

    const app = mount();
    let res = await request(app).get(`/api/projects/${PROJECT}/finding-check-suggestions`);
    expect(res.status).toBe(200);
    expect(res.body.threshold).toBe(3);
    expect(res.body.suggestions).toEqual([]);

    const c = session('user-1', 'Third');
    review(c);
    res = await request(app).get(`/api/projects/${PROJECT}/finding-check-suggestions`).expect(200);
    expect(res.body.suggestions).toHaveLength(1);
    const s = res.body.suggestions[0];
    expect(s).toMatchObject({
      filePath: 'client/src/Composer.tsx',
      category: 'correctness',
      sessionCount: 3,
    });
    expect(s.examples.map((e: { sessionId: string }) => e.sessionId)).toEqual([c, b, a]);
    expect(s.examples[0]).toMatchObject({ name: 'Third', agentId: 'proj-dev' });
    const latest = getDb()
      .prepare(
        'SELECT id FROM finalize_review_findings WHERE fingerprint = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(s.findingKey) as { id: string };
    expect(s.sourceFindingId).toBe(latest.id);
  });

  it('honours the per-project threshold and validates it', async () => {
    review(session());
    review(session());
    const app = mount();
    await request(app)
      .put(`/api/projects/${PROJECT}/finding-check-suggestions/settings`)
      .send({ threshold: 1 })
      .expect(400);
    const put = await request(app)
      .put(`/api/projects/${PROJECT}/finding-check-suggestions/settings`)
      .send({ threshold: 2 })
      .expect(200);
    expect(put.body).toMatchObject({ threshold: 2, updatedBy: 'user-1' });
    const get = await request(app)
      .get(`/api/projects/${PROJECT}/finding-check-suggestions/settings`)
      .expect(200);
    expect(get.body.threshold).toBe(2);
    const list = await request(app)
      .get(`/api/projects/${PROJECT}/finding-check-suggestions`)
      .expect(200);
    expect(list.body.suggestions).toHaveLength(1);
  });

  it('stops suggesting once a correction check exists for the pattern', () => {
    for (let i = 0; i < 3; i++) review(session());
    const [s] = listFindingCheckSuggestions(PROJECT);
    expect(s).toBeDefined();
    insertCorrectionCheck({
      id: randomUUID(),
      projectId: PROJECT,
      sourceType: 'finding',
      sourceId: s!.sourceFindingId!,
      findingKey: s!.findingKey,
      sessionId: session(),
      createdBy: 'user-1',
    });
    expect(listFindingCheckSuggestions(PROJECT)).toEqual([]);
    // A new session raising it again does not bring it back.
    review(session());
    expect(listFindingCheckSuggestions(PROJECT)).toEqual([]);
  });

  it('hides a dismissed pattern until the dismissal is undone', async () => {
    for (let i = 0; i < 3; i++) review(session());
    const app = mount();
    const before = await request(app).get(`/api/projects/${PROJECT}/finding-check-suggestions`);
    const key = before.body.suggestions[0].findingKey as string;

    const dismissed = await request(app)
      .post(`/api/projects/${PROJECT}/finding-check-suggestions/${key}/dismissal`)
      .expect(200);
    expect(dismissed.body.dismissal).toMatchObject({ findingKey: key, dismissedBy: 'user-1' });
    review(session());
    const after = await request(app).get(`/api/projects/${PROJECT}/finding-check-suggestions`);
    expect(after.body.suggestions).toEqual([]);

    await request(app)
      .delete(`/api/projects/${PROJECT}/finding-check-suggestions/${key}/dismissal`)
      .expect(200);
    const undone = await request(app).get(`/api/projects/${PROJECT}/finding-check-suggestions`);
    expect(undone.body.suggestions).toHaveLength(1);

    await request(app)
      .post(`/api/projects/${PROJECT}/finding-check-suggestions/not-a-key/dismissal`)
      .expect(404);
  });

  it('scopes the run list to patterns that run raised, with its latest round', async () => {
    review(session());
    review(session());
    const s = session();
    const run = review(s, { loopRound: 1 });
    review(s, { runId: run, loopRound: 2 });
    for (let i = 0; i < 3; i++) review(session(), { file: 'server/elsewhere.ts' });

    const res = await request(mount())
      .get(`/api/finalize-runs/${run}/check-suggestions`)
      .expect(200);
    expect(res.body.projectId).toBe(PROJECT);
    expect(res.body.suggestions).toHaveLength(1);
    expect(res.body.suggestions[0]).toMatchObject({
      filePath: 'client/src/Composer.tsx',
      latestRoundInRun: 2,
    });
    await request(mount()).get('/api/finalize-runs/missing/check-suggestions').expect(404);
  });

  it("counts another user's session without naming it", async () => {
    review(session());
    review(session());
    const other = session('user-2', 'Secret');
    review(other);
    const res = await request(mount())
      .get(`/api/projects/${PROJECT}/finding-check-suggestions`)
      .expect(200);
    const ex = res.body.suggestions[0].examples.find(
      (e: { sessionId: string }) => e.sessionId === other,
    );
    expect(ex).toMatchObject({ name: null, agentId: null });
  });

  it('never returns finding text from a session the caller cannot read', async () => {
    review(session());
    review(session());
    // The newest finding is private; the source must fall back to a readable one.
    review(session('user-2', 'Secret'), { body: 'PRIVATE-TOKEN-abc123 leaked in Composer' });
    const app = mount();
    const res = await request(app)
      .get(`/api/projects/${PROJECT}/finding-check-suggestions`)
      .expect(200);
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE-TOKEN-abc123');
    const s = res.body.suggestions[0];
    const owner = getDb()
      .prepare(
        `SELECT r.session_id FROM finalize_review_findings f
           JOIN finalize_review_rounds r ON r.id = f.round_id WHERE f.id = ?`,
      )
      .get(s.sourceFindingId) as { session_id: string };
    expect(stmts.getSession.get(owner.session_id)).toBeDefined();
    expect(s.sourceBody).toBe('Waits for state with setTimeout(fn, 0).');

    // Only unreadable sessions raised it: counted, but no source at all.
    getDb().exec('DELETE FROM finalize_review_findings');
    getDb().exec('DELETE FROM finalize_review_rounds');
    for (let i = 0; i < 3; i++) {
      review(session('user-2', `Private ${i}`), { body: `PRIVATE-TOKEN-${i}` });
    }
    const hidden = await request(app)
      .get(`/api/projects/${PROJECT}/finding-check-suggestions`)
      .expect(200);
    expect(JSON.stringify(hidden.body)).not.toContain('PRIVATE-TOKEN');
    expect(hidden.body.suggestions[0]).toMatchObject({
      sessionCount: 3,
      sourceFindingId: null,
      sourceBody: null,
    });
  });
});
