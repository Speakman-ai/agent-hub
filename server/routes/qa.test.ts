import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from '../db.js';
import { startQaRun } from '../qa-status.js';
import type { Agent, ChatMessage, Project, RouteDeps } from '../types.js';
import createQaRoutes from './qa.js';

vi.mock('../effective-model.js', () => ({
  resolveAgentSpawnEngineAndModel: () => ({ engine: 'claude-code', model: 'sonnet' }),
}));

const broadcast = vi.fn();
// Run kickoff seeds a QA session; the mock accepts the turn without a CLI.
const handleChat = vi.fn(async (_ws: unknown, msg: ChatMessage) => {
  msg._onUserMessagePersisted?.(true);
});
const handleCancel = vi.fn();
const projects: Record<string, Project> = {
  proj: {
    id: 'proj',
    name: 'Proj',
    cwd: '/tmp/proj',
    ahw: '/tmp/proj-ahw',
    agents: [{ id: 'proj-qa', name: 'Proj QA', role: 'qa' } as Agent],
  },
  other: { id: 'other', name: 'Other', cwd: '/tmp/other', ahw: '/tmp/other-ahw', agents: [] },
};

let app: Express;

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-routes-')));
  app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as Record<string, unknown>).authUserId = 'user-1';
    next();
  });
  app.use(
    createQaRoutes({
      broadcast,
      handleChat,
      handleCancel,
      config: {},
      findProject: (id: string) => projects[id] ?? null,
    } as unknown as RouteDeps),
  );
});

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM qa_plans');
  db.exec('DELETE FROM artifacts');
  db.exec("DELETE FROM sessions WHERE agent_id = 'proj-qa'");
  db.exec("DELETE FROM kanban_epics WHERE id IN ('epic-1', 'epic-x')");
  db.exec("DELETE FROM kanban_boards WHERE id IN ('board-proj', 'board-other')");
  db.exec(
    `INSERT INTO kanban_boards (id, project_id, name) VALUES
       ('board-proj', 'proj', 'Board'), ('board-other', 'other', 'Board')`,
  );
  db.exec(
    `INSERT INTO kanban_epics (id, board_id, name) VALUES
       ('epic-1', 'board-proj', 'Epic'), ('epic-x', 'board-other', 'Other epic')`,
  );
  broadcast.mockClear();
  handleChat.mockClear();
  handleCancel.mockClear();
});

const base = '/api/projects/proj/qa/plans';

async function createPlan(extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post(base)
    .send({ title: 'Checkout', targetUrl: 'https://example.com', ...extra })
    .expect(201);
  return res.body.plan as { id: string; status: string; approved: boolean };
}

async function addCase(planId: string, title: string) {
  const res = await request(app).post(`${base}/${planId}/cases`).send({ title }).expect(201);
  return res.body.case as { id: string; version: number };
}

/** A plan with two approved cases. */
async function approvedPlan() {
  const plan = await createPlan();
  const a = await addCase(plan.id, 'Login');
  const b = await addCase(plan.id, 'Pay');
  await request(app).post(`${base}/${plan.id}/approve`).expect(200);
  return { planId: plan.id, caseIds: [a.id, b.id] };
}

function addArtifact(id: string, sessionId: string, filename = `${id}.png`) {
  getDb()
    .prepare(
      `INSERT INTO artifacts (id, session_id, filename, content_type, size, storage_kind, storage_key)
       VALUES (?, ?, ?, 'image/png', 10, 'local', ?)`,
    )
    .run(id, sessionId, filename, id);
}

/** Messages the server posted into a session, oldest first. */
function sessionMessages(sessionId: string) {
  return getDb()
    .prepare('SELECT role, content, metadata FROM messages WHERE session_id = ? ORDER BY rowid')
    .all(sessionId) as Array<{ role: string; content: string; metadata: string | null }>;
}

function lastBroadcast() {
  return broadcast.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

describe('plans', () => {
  it('creates a draft plan and broadcasts qa_update', async () => {
    const plan = await createPlan({ epicId: 'epic-1', goal: 'Buy a thing' });
    expect(plan).toMatchObject({
      projectId: 'proj',
      title: 'Checkout',
      goal: 'Buy a thing',
      epicId: 'epic-1',
      status: 'new',
      approved: false,
      autoRerun: true,
      autoFix: false,
      autoRerunTrigger: 'deployment',
      autoRerunBranch: null,
      autoRerunDelayMinutes: 0,
      maxIterations: 5,
      createdBy: 'user-1',
    });
    expect(lastBroadcast()).toMatchObject({
      type: 'qa_update',
      projectId: 'proj',
      planId: plan.id,
    });
  });

  it('rejects an invalid body with 400', async () => {
    await request(app).post(base).send({ title: '', targetUrl: 'nope' }).expect(400);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('accepts only http(s) target URLs, on create and update', async () => {
    for (const targetUrl of ['javascript:alert(1)', 'ftp://example.com', 'example.com']) {
      const res = await request(app).post(base).send({ title: 'x', targetUrl }).expect(400);
      expect(res.body.error).toBe('targetUrl must be an http(s) URL');
    }
    const plan = await createPlan({ targetUrl: '  http://localhost:3050/app  ' });
    expect((plan as unknown as { targetUrl: string }).targetUrl).toBe('http://localhost:3050/app');
    await request(app).patch(`${base}/${plan.id}`).send({ targetUrl: 'file:///etc' }).expect(400);
  });

  it('404s an unknown project and an epic from another project', async () => {
    await request(app)
      .post('/api/projects/missing/qa/plans')
      .send({ title: 'x', targetUrl: 'https://example.com' })
      .expect(404);
    await request(app)
      .post(base)
      .send({ title: 'x', targetUrl: 'https://example.com', epicId: 'epic-x' })
      .expect(404);
  });

  it('lists with status filter and whole-project counts', async () => {
    const { planId } = await approvedPlan();
    await createPlan();
    await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);

    const all = await request(app).get(base).expect(200);
    expect(all.body.plans).toHaveLength(2);
    expect(all.body.counts).toEqual({ new: 1, in_progress: 1, done: 0 });

    const filtered = await request(app).get(`${base}?status=in_progress`).expect(200);
    expect(filtered.body.plans.map((p: { id: string }) => p.id)).toEqual([planId]);
    expect(filtered.body.counts.new).toBe(1);

    await request(app).get(`${base}?status=bogus`).expect(400);
  });

  it('summarizes the latest run verdicts, case count, and linked epic per plan', async () => {
    const { planId, caseIds } = await approvedPlan();
    await request(app).patch(`${base}/${planId}`).send({ epicId: 'epic-1' }).expect(200);
    const detail = await request(app).get(`${base}/${planId}`).expect(200);
    expect(detail.body.links).toEqual({ epic: { id: 'epic-1', name: 'Epic' }, card: null });
    const draft = await createPlan();

    const first = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    const firstRun = first.body.run.id;
    for (const caseId of caseIds) {
      await request(app)
        .post(`${base}/${planId}/runs/${firstRun}/results`)
        .send({ caseId, verdict: 'fail' })
        .expect(200);
    }

    const second = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    const secondRun = second.body.run.id;
    await request(app)
      .post(`${base}/${planId}/runs/${secondRun}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass' })
      .expect(200);

    const res = await request(app).get(base).expect(200);
    const byId = new Map(
      res.body.plans.map((p: { id: string; summary: unknown }) => [p.id, p.summary]),
    );
    expect(byId.get(planId)).toEqual({
      caseCount: 2,
      latestRun: {
        id: secondRun,
        iteration: 2,
        status: 'running',
        scope: 'full',
        finishedAt: null,
        verdicts: { pass: 1, fail: 0, needs_change: 0, blocked: 0 },
      },
      epic: { id: 'epic-1', name: 'Epic' },
      card: null,
    });
    expect(byId.get(draft.id)).toEqual({ caseCount: 0, latestRun: null, epic: null, card: null });
  });

  it('does not leak a plan through another project', async () => {
    const plan = await createPlan();
    await request(app).get(`/api/projects/other/qa/plans/${plan.id}`).expect(404);
    await request(app).delete(`/api/projects/other/qa/plans/${plan.id}`).expect(404);
  });

  it('returns detail with cases, latest verdicts, runs, and the sign-off blocker', async () => {
    const { planId, caseIds } = await approvedPlan();
    const started = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    const runId = started.body.run.id;
    addArtifact('art-1', started.body.sessionId, 'login.png');
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'fail', screenshotArtifactIds: ['art-1'] })
      .expect(200);

    const res = await request(app).get(`${base}/${planId}`).expect(200);
    expect(res.body.plan.status).toBe('in_progress');
    expect(res.body.cases.map((c: { id: string }) => c.id)).toEqual(caseIds);
    expect(res.body.cases[0].latestVerdict).toMatchObject({
      verdict: 'fail',
      current: true,
      runId,
      iteration: 1,
    });
    expect(res.body.cases[1].latestVerdict).toBeNull();
    expect(res.body.runs).toHaveLength(1);
    expect(res.body.runs[0]).toMatchObject({
      sessionId: started.body.sessionId,
      sessionAgentId: 'proj-qa',
      caseIds,
    });
    expect(res.body.runs[0].results).toEqual([
      expect.objectContaining({
        caseId: caseIds[0],
        verdict: 'fail',
        screenshotArtifactIds: ['art-1'],
        screenshots: [{ id: 'art-1', filename: 'login.png', contentType: 'image/png' }],
      }),
    ]);
    expect(res.body.links).toEqual({ epic: null, card: null });
    expect(res.body.signOffBlocker).toMatch(/running/);
  });

  it('updates fields; changing the target revokes approval', async () => {
    const { planId } = await approvedPlan();
    const label = await request(app)
      .patch(`${base}/${planId}`)
      .send({ title: 'Renamed', autoRerun: false, autoFix: true })
      .expect(200);
    expect(label.body.plan).toMatchObject({
      title: 'Renamed',
      autoRerun: false,
      autoFix: true,
      approved: true,
    });

    const target = await request(app)
      .patch(`${base}/${planId}`)
      .send({ targetUrl: 'https://staging.example.com' })
      .expect(200);
    expect(target.body.plan).toMatchObject({
      targetUrl: 'https://staging.example.com',
      approved: false,
    });
  });

  it('sets the merge trigger, branch, and delay; the delay is 0 or 5-60 minutes', async () => {
    const created = await createPlan({
      autoRerunTrigger: 'merge',
      autoRerunBranch: 'main',
      autoRerunDelayMinutes: 10,
    });
    expect(created).toMatchObject({
      autoRerunTrigger: 'merge',
      autoRerunBranch: 'main',
      autoRerunDelayMinutes: 10,
    });
    const url = `${base}/${created.id}`;
    for (const autoRerunDelayMinutes of [3, 61, 7.5]) {
      await request(app).patch(url).send({ autoRerunDelayMinutes }).expect(400);
    }
    await request(app).patch(url).send({ autoRerunTrigger: 'push' }).expect(400);
    const updated = await request(app)
      .patch(url)
      .send({ autoRerunTrigger: 'deployment', autoRerunBranch: null, autoRerunDelayMinutes: 0 })
      .expect(200);
    expect(updated.body.plan).toMatchObject({
      autoRerunTrigger: 'deployment',
      autoRerunBranch: null,
      autoRerunDelayMinutes: 0,
    });
  });

  it('deletes a plan with an active run', async () => {
    const { planId } = await approvedPlan();
    await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    await request(app).delete(`${base}/${planId}`).expect(200);
    await request(app).get(`${base}/${planId}`).expect(404);
  });
});

describe('cases', () => {
  it('edit bumps the version and revokes approval; delete revokes too', async () => {
    const { planId, caseIds } = await approvedPlan();
    const edited = await request(app)
      .patch(`${base}/${planId}/cases/${caseIds[0]}`)
      .send({ expected: 'Lands on dashboard' })
      .expect(200);
    expect(edited.body.case).toMatchObject({ version: 2, expected: 'Lands on dashboard' });
    expect(edited.body.plan.approved).toBe(false);

    await request(app).post(`${base}/${planId}/approve`).expect(200);
    const removed = await request(app).delete(`${base}/${planId}/cases/${caseIds[1]}`).expect(200);
    expect(removed.body.plan.approved).toBe(false);
  });

  it('stores a screen size, defaults to desktop, and treats a change like any edit', async () => {
    const { planId, caseIds } = await approvedPlan();
    const cases = `${base}/${planId}/cases`;
    const before = await request(app).get(`${base}/${planId}`).expect(200);
    expect(before.body.cases[0].screenSize).toBe('desktop');

    const edited = await request(app)
      .patch(`${cases}/${caseIds[0]}`)
      .send({ screenSize: 'tablet', expectedBase: { screenSize: 'desktop' } })
      .expect(200);
    expect(edited.body.case).toMatchObject({ version: 2, screenSize: 'tablet' });
    expect(edited.body.plan.approved).toBe(false);
    // Another field's edit leaves it alone, and a stale one is refused.
    const titled = await request(app).patch(`${cases}/${caseIds[0]}`).send({ title: 'New' });
    expect(titled.body.case.screenSize).toBe('tablet');
    const stale = await request(app)
      .patch(`${cases}/${caseIds[0]}`)
      .send({ screenSize: 'phone', expectedBase: { screenSize: 'desktop' } })
      .expect(409);
    expect(stale.body).toMatchObject({ conflicts: ['screenSize'], case: { screenSize: 'tablet' } });

    const added = await request(app).post(cases).send({ title: 'P', screenSize: 'phone' });
    expect(added.body.case.screenSize).toBe('phone');
    await request(app).post(cases).send({ title: 'W', screenSize: 'watch' }).expect(400);
  });

  it('refuses a conditional edit whose base text is stale, without writing', async () => {
    const plan = await createPlan();
    const c = await addCase(plan.id, 'Login');
    const url = `${base}/${plan.id}/cases/${c.id}`;
    // Someone else rewrites the steps first.
    await request(app).patch(url).send({ steps: 'Agent steps' }).expect(200);

    const refused = await request(app)
      .patch(url)
      .send({ steps: 'My steps', title: 'Sign in', expectedBase: { steps: '', title: 'Login' } })
      .expect(409);
    expect(refused.body).toMatchObject({
      code: 'edit_conflict',
      conflicts: ['steps'],
      case: { title: 'Login', steps: 'Agent steps', expected: '' },
    });
    const after = await request(app).get(`${base}/${plan.id}`).expect(200);
    expect(after.body.cases[0]).toMatchObject({ title: 'Login', steps: 'Agent steps', version: 2 });
  });

  it('applies a conditional edit when only other fields changed or the value already matches', async () => {
    const plan = await createPlan();
    const c = await addCase(plan.id, 'Login');
    const url = `${base}/${plan.id}/cases/${c.id}`;
    await request(app).patch(url).send({ steps: 'Agent steps' }).expect(200);

    const titled = await request(app)
      .patch(url)
      .send({ title: 'Sign in', expectedBase: { title: 'Login' } })
      .expect(200);
    expect(titled.body.case).toMatchObject({ title: 'Sign in', steps: 'Agent steps' });

    await request(app)
      .patch(url)
      .send({ steps: 'Agent steps', expectedBase: { steps: 'stale' } })
      .expect(200);
  });

  it('rejects an empty edit with 400 and an unknown case with 404', async () => {
    const { planId, caseIds } = await approvedPlan();
    await request(app).patch(`${base}/${planId}/cases/${caseIds[0]}`).send({}).expect(400);
    await request(app).patch(`${base}/${planId}/cases/nope`).send({ title: 'x' }).expect(404);
    await request(app).delete(`${base}/${planId}/cases/nope`).expect(404);
  });

  it('reorders without revoking approval and validates the id list', async () => {
    const { planId, caseIds } = await approvedPlan();
    const res = await request(app)
      .post(`${base}/${planId}/cases/reorder`)
      .send({ orderedIds: [caseIds[1], caseIds[0]] })
      .expect(200);
    expect(res.body.cases.map((c: { id: string }) => c.id)).toEqual([caseIds[1], caseIds[0]]);
    const detail = await request(app).get(`${base}/${planId}`).expect(200);
    expect(detail.body.plan.approved).toBe(true);

    const bad = await request(app)
      .post(`${base}/${planId}/cases/reorder`)
      .send({ orderedIds: [caseIds[0]] })
      .expect(400);
    expect(bad.body.code).toBe('invalid_order');
  });

  it('freezes the case list while a run is active', async () => {
    const { planId, caseIds } = await approvedPlan();
    await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    expect(
      (await request(app).post(`${base}/${planId}/cases`).send({ title: 'x' }).expect(409)).body
        .code,
    ).toBe('run_active');
    await request(app)
      .patch(`${base}/${planId}/cases/${caseIds[0]}`)
      .send({ title: 'x' })
      .expect(409);
    await request(app)
      .post(`${base}/${planId}/cases/reorder`)
      .send({ orderedIds: [caseIds[1], caseIds[0]] })
      .expect(409);
  });
});

describe('approval and runs', () => {
  it('refuses to approve a plan with no cases', async () => {
    const plan = await createPlan();
    const res = await request(app).post(`${base}/${plan.id}/approve`).expect(409);
    expect(res.body.code).toBe('no_cases');
  });

  it('refuses to start a run on an unapproved plan', async () => {
    const plan = await createPlan();
    await addCase(plan.id, 'Login');
    const res = await request(app).post(`${base}/${plan.id}/runs`).send({}).expect(409);
    expect(res.body.code).toBe('not_approved');
  });

  it('refuses a second run while one is active', async () => {
    const { planId } = await approvedPlan();
    await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    const res = await request(app).post(`${base}/${planId}/runs`).send({}).expect(409);
    expect(res.body.code).toBe('run_active');
  });

  it('runs a full pass, signs off, and broadcasts each mutation', async () => {
    const { planId, caseIds } = await approvedPlan();
    const started = await request(app)
      .post(`${base}/${planId}/runs`)
      .send({ scope: 'full' })
      .expect(201);
    expect(started.body.plan.status).toBe('in_progress');
    const runId = started.body.run.id;

    // The agent's `run begin` is a no-op: the server began the run when it seeded the session.
    await request(app).post(`${base}/${planId}/runs/${runId}/begin`).expect(200);
    broadcast.mockClear();
    const statuses: string[] = [];
    for (const caseId of caseIds) {
      const r = await request(app)
        .post(`${base}/${planId}/runs/${runId}/results`)
        .send({ caseId, verdict: 'pass', actual: 'ok' })
        .expect(200);
      expect(r.body.result).toMatchObject({ caseId, verdict: 'pass', screenshotArtifactIds: [] });
      statuses.push(r.body.run.status);
    }
    // The last in-scope result finishes the run server-side.
    expect(statuses).toEqual(['running', 'passed']);
    const qaUpdates = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'qa_update');
    expect(qaUpdates).toHaveLength(3);
    expect(qaUpdates.at(-1)).toMatchObject({
      type: 'qa_update',
      planId,
      runId,
      action: 'run_finished',
    });
    await request(app).post(`${base}/${planId}/runs/${runId}/finish`).expect(409);

    const run = await request(app).get(`${base}/${planId}/runs/${runId}`).expect(200);
    expect(run.body.results).toHaveLength(2);

    const signed = await request(app).post(`${base}/${planId}/sign-off`).expect(200);
    expect(signed.body.plan).toMatchObject({ status: 'done', signedOffBy: 'user-1' });
  });

  it('reopens a signed-off plan when a new run starts, and refuses sign-off until it passes', async () => {
    const { planId, caseIds } = await approvedPlan();
    const passRun = async () => {
      const started = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
      for (const caseId of caseIds) {
        await request(app)
          .post(`${base}/${planId}/runs/${started.body.run.id}/results`)
          .send({ caseId, verdict: 'pass' })
          .expect(200);
      }
      return started;
    };
    await passRun();
    await request(app).post(`${base}/${planId}/sign-off`).expect(200);
    const done = await request(app).get(`${base}/${planId}`).expect(200);
    expect(done.body.plan).toMatchObject({ status: 'done', signedOffBy: 'user-1' });
    expect(done.body.plan.signedOffAt).not.toBeNull();
    const listed = await request(app).get(base).expect(200);
    expect(JSON.stringify(listed.body)).toContain(planId);

    const reopened = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    expect(reopened.body.plan).toMatchObject({
      status: 'in_progress',
      signedOffAt: null,
      signedOffBy: null,
    });
    const blocked = await request(app).post(`${base}/${planId}/sign-off`).expect(409);
    expect(blocked.body.code).toBe('not_all_pass');
  });

  it('refuses sign-off when the latest run did not pass', async () => {
    const { planId, caseIds } = await approvedPlan();
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'fail' })
      .expect(200);
    await request(app).post(`${base}/${planId}/runs/${runId}/finish`).expect(200);
    const res = await request(app).post(`${base}/${planId}/sign-off`).expect(409);
    expect(res.body.code).toBe('not_all_pass');
  });

  it('files a finding card when the last result finishes a run with a failure', async () => {
    const { planId, caseIds } = await approvedPlan();
    getDb().exec(
      `INSERT OR IGNORE INTO kanban_columns (id, board_id, name, position)
         VALUES ('col-todo', 'board-proj', 'To Do', 0)`,
    );
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass' })
      .expect(200);
    const last = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[1], verdict: 'fail', actual: 'Pay button does nothing' })
      .expect(200);

    expect(last.body.run.status).toBe('failed');
    const cardId = last.body.result.findingCardId as string;
    expect(cardId).toBeTruthy();
    const card = getDb()
      .prepare('SELECT title, labels, description FROM kanban_cards WHERE id = ?')
      .get(cardId) as { title: string; labels: string; description: string };
    expect(card).toMatchObject({ title: 'QA: Pay', labels: 'qa-finding' });
    expect(card.description).toContain('Pay button does nothing');
  });

  it("overrides a finished run's verdict, passes the run, and notes it on the finding card", async () => {
    const { planId, caseIds } = await approvedPlan();
    getDb().exec(
      `INSERT OR IGNORE INTO kanban_columns (id, board_id, name, position)
         VALUES ('col-todo', 'board-proj', 'To Do', 0)`,
    );
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass' })
      .expect(200);
    const failed = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[1], verdict: 'fail' })
      .expect(200);
    const cardId = failed.body.result.findingCardId as string;
    expect(failed.body.result.override).toBeNull();

    broadcast.mockClear();
    const res = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results/${caseIds[1]}/override`)
      .send({ verdict: 'pass' })
      .expect(200);
    expect(res.body.run.status).toBe('passed');
    expect(res.body.result).toMatchObject({
      verdict: 'pass',
      findingCardId: cardId,
      override: { originalVerdict: 'fail', by: 'user-1' },
    });
    expect(
      broadcast.mock.calls.some(
        (c) => (c[0] as Record<string, unknown>).action === 'result_overridden',
      ),
    ).toBe(true);
    const comments = getDb()
      .prepare('SELECT content FROM kanban_card_comments WHERE card_id = ?')
      .all(cardId) as Array<{ content: string }>;
    expect(comments.at(-1)?.content).toContain('from **fail** to **pass**');

    await request(app).post(`${base}/${planId}/sign-off`).expect(200);
    const done = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results/${caseIds[1]}/override`)
      .send({ verdict: 'fail' })
      .expect(409);
    expect(done.body.code).toBe('plan_done');
  });

  it('files a finding card when a passed result is overridden to fail', async () => {
    const { planId, caseIds } = await approvedPlan();
    getDb().exec(
      `INSERT OR IGNORE INTO kanban_columns (id, board_id, name, position)
         VALUES ('col-todo', 'board-proj', 'To Do', 0)`,
    );
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    for (const caseId of caseIds) {
      await request(app)
        .post(`${base}/${planId}/runs/${runId}/results`)
        .send({ caseId, verdict: 'pass' })
        .expect(200);
    }
    const res = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results/${caseIds[0]}/override`)
      .send({ verdict: 'fail' })
      .expect(200);
    expect(res.body.run.status).toBe('failed');
    expect(res.body.result.override).toMatchObject({ originalVerdict: 'pass' });
    await vi.waitFor(() => {
      const row = getDb()
        .prepare('SELECT finding_card_id FROM qa_results WHERE run_id = ? AND case_id = ?')
        .get(runId, caseIds[0]) as { finding_card_id: string | null };
      expect(row.finding_card_id).toBeTruthy();
    });
  });

  it('refuses an override on a running run and rejects an unknown verdict', async () => {
    const { planId, caseIds } = await approvedPlan();
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'fail' })
      .expect(200);
    const running = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results/${caseIds[0]}/override`)
      .send({ verdict: 'pass' })
      .expect(409);
    expect(running.body.code).toBe('run_not_finished');
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results/${caseIds[0]}/override`)
      .send({ verdict: 'maybe' })
      .expect(400);
  });

  it('refuses results on a queued run and on a cancelled run', async () => {
    const { planId, caseIds } = await approvedPlan();
    // A run queued outside the route has no session yet and stays queued.
    const runId = startQaRun(planId).run.id;
    const queued = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass' })
      .expect(409);
    expect(queued.body.code).toBe('run_not_running');

    const cancelled = await request(app).post(`${base}/${planId}/runs/${runId}/cancel`).expect(200);
    expect(cancelled.body.run.status).toBe('cancelled');
    await request(app).post(`${base}/${planId}/runs/${runId}/cancel`).expect(409);
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass' })
      .expect(409);
  });

  it('404s an unknown run, a case from another plan, and a foreign finding card', async () => {
    const { planId } = await approvedPlan();
    const other = await approvedPlan();
    await request(app).post(`${base}/${planId}/runs/nope/cancel`).expect(404);
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: other.caseIds[0], verdict: 'pass' })
      .expect(404);
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: 'x', verdict: 'fail', findingCardId: 'card-missing' })
      .expect(404);
    // A run id from another plan is not reachable through this plan.
    await request(app).get(`${base}/${other.planId}/runs/${runId}`).expect(404);
  });

  it('rejects an unknown verdict with 400', async () => {
    const { planId, caseIds } = await approvedPlan();
    const runId = (await request(app).post(`${base}/${planId}/runs`).send({}).expect(201)).body.run
      .id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'maybe' })
      .expect(400);
  });
});

describe('result screenshots', () => {
  async function runningRun() {
    const { planId, caseIds } = await approvedPlan();
    const started = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    return {
      planId,
      caseIds,
      runId: started.body.run.id as string,
      sessionId: started.body.sessionId as string,
    };
  }

  it('refuses screenshot ids the run session did not upload', async () => {
    const { planId, caseIds, runId, sessionId } = await runningRun();
    addArtifact('own', sessionId);
    addArtifact('foreign', 'some-other-session');

    for (const ids of [['foreign'], ['own', 'missing']]) {
      const res = await request(app)
        .post(`${base}/${planId}/runs/${runId}/results`)
        .send({ caseId: caseIds[0], verdict: 'pass', screenshotArtifactIds: ids })
        .expect(400);
      expect(res.body.code).toBe('artifact_not_owned');
      expect(res.body.artifactIds).toEqual(ids.filter((id) => id !== 'own'));
    }
    const run = await request(app).get(`${base}/${planId}/runs/${runId}`).expect(200);
    expect(run.body.results).toEqual([]);

    const ok = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass', screenshotArtifactIds: ['own', 'own'] })
      .expect(200);
    expect(ok.body.result).toMatchObject({
      screenshotArtifactIds: ['own'],
      screenshots: [{ id: 'own', filename: 'own.png', contentType: 'image/png' }],
    });
  });

  it('takes missing test data only from Finalize runs, and only described', async () => {
    const { planId, caseIds, runId } = await runningRun();
    const post = (over: object) =>
      request(app)
        .post(`${base}/${planId}/runs/${runId}/results`)
        .send({
          caseId: caseIds[0],
          verdict: 'blocked',
          blockedReason: 'missing_test_data',
          missingData: ' An overdue invoice ',
          ...over,
        });
    const refused = async (over: object) => {
      const res = await post(over).expect(400);
      expect(res.body.code).toBe('invalid_blocked_reason');
    };
    await refused({});
    getStmts().setQaRunFinalizeEnvironment.run('env', 'a'.repeat(40), runId);
    await refused({ missingData: undefined });
    await refused({ missingData: '  ' });
    await refused({ verdict: 'fail' });
    await refused({ blockedReason: undefined });
    await post({ blockedReason: 'other' }).expect(400);

    const ok = await post({}).expect(200);
    expect(ok.body.result).toMatchObject({
      blockedReason: 'missing_test_data',
      missingData: 'An overdue invoice',
    });
    // Posting again replaces all of it.
    const again = await post({ blockedReason: undefined, missingData: undefined }).expect(200);
    expect(again.body.result).toMatchObject({ blockedReason: null, missingData: null });
  });

  it('refuses screenshots on a run that has no session', async () => {
    const { planId, caseIds } = await approvedPlan();
    const runId = startQaRun(planId).run.id;
    getDb().prepare("UPDATE qa_runs SET status = 'running' WHERE id = ?").run(runId);
    addArtifact('loose', 'anything');
    const res = await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass', screenshotArtifactIds: ['loose'] })
      .expect(400);
    expect(res.body.code).toBe('artifact_not_owned');
  });
});

describe('run summary', () => {
  it('posts a summary with counts, finding links, and screenshots when the last result lands', async () => {
    const { planId, caseIds, runId, sessionId } = await (async () => {
      const p = await approvedPlan();
      const started = await request(app).post(`${base}/${p.planId}/runs`).send({}).expect(201);
      return { ...p, runId: started.body.run.id, sessionId: started.body.sessionId };
    })();
    const db = getDb();
    db.exec(
      `INSERT OR IGNORE INTO kanban_columns (id, board_id, name, position) VALUES ('col-proj', 'board-proj', 'To Do', 0);
       INSERT INTO kanban_cards (id, column_id, board_id, title) VALUES ('card-f', 'col-proj', 'board-proj', 'QA: Pay');`,
    );
    addArtifact('shot-1', sessionId, 'login.png');

    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'pass', screenshotArtifactIds: ['shot-1'] })
      .expect(200);
    expect(sessionMessages(sessionId).filter((m) => m.role === 'assistant')).toEqual([]);

    broadcast.mockClear();
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[1], verdict: 'fail', findingCardId: 'card-f' })
      .expect(200);

    const summaries = sessionMessages(sessionId).filter((m) => m.role === 'assistant');
    expect(summaries).toHaveLength(1);
    expect(JSON.parse(summaries[0].metadata!)).toEqual({ kind: 'qa_run_summary', planId, runId });
    const text = summaries[0].content;
    expect(text).toContain('QA run #1 failed');
    expect(text).toContain('2 case(s): 1 passed, 1 failed.');
    expect(text).toContain('1. **Login**: pass · screenshots: `login.png`');
    expect(text).toContain('2. **Pay**: fail · [QA: Pay](/projects/proj/board?card=card-f)');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'message_added', sessionId }),
    );
    db.exec("DELETE FROM kanban_cards WHERE id = 'card-f'");
  });

  it('posts a summary when the agent finishes early, counting missing cases', async () => {
    const { planId, caseIds } = await approvedPlan();
    const started = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    const { sessionId } = started.body;
    const runId = started.body.run.id;
    await request(app)
      .post(`${base}/${planId}/runs/${runId}/results`)
      .send({ caseId: caseIds[0], verdict: 'blocked' })
      .expect(200);
    await request(app).post(`${base}/${planId}/runs/${runId}/finish`).expect(200);

    const [summary] = sessionMessages(sessionId).filter((m) => m.role === 'assistant');
    expect(summary.content).toContain(
      '2 case(s): 0 passed, 0 failed, 1 blocked, 1 without a result.',
    );
    expect(summary.content).toContain('2. **Pay**: no result');
  });

  it('does not post a summary when a run is cancelled', async () => {
    const { planId } = await approvedPlan();
    const started = await request(app).post(`${base}/${planId}/runs`).send({}).expect(201);
    await request(app).post(`${base}/${planId}/runs/${started.body.run.id}/cancel`).expect(200);
    expect(sessionMessages(started.body.sessionId).filter((m) => m.role === 'assistant')).toEqual(
      [],
    );
  });
});
