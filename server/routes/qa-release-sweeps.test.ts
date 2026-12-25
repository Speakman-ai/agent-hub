import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from '../db.js';
import { approveQaPlan } from '../qa-status.js';
import type { Project, RouteDeps } from '../types.js';
import createQaReleaseSweepRoutes from './qa-release-sweeps.js';
import createQaRoutes from './qa.js';

const broadcast = vi.fn();
const projects: Record<string, Project> = {
  proj: { id: 'proj', name: 'Proj', cwd: '/tmp/proj', ahw: '/tmp/ahw', agents: [] },
};
let role = 'Admin';
let app: Express;

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-sweep-routes-')));
  app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as Record<string, unknown>).authRole = role;
    next();
  });
  const deps = {
    broadcast,
    findProject: (id: string) => projects[id] ?? null,
  } as unknown as RouteDeps;
  app.use(createQaReleaseSweepRoutes(deps));
  app.use(createQaRoutes(deps));
});

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM qa_release_sweep_settings');
  db.exec('DELETE FROM qa_release_sweep_targets');
  db.exec('DELETE FROM qa_release_sweeps');
  db.exec('DELETE FROM qa_plans');
  broadcast.mockClear();
  role = 'Admin';
});

const base = '/api/projects/proj/qa/release-sweeps';

/** A sweep plan as the server generates it. */
function sweepPlan(kind: 'release_sweep' | 'finalize' = 'release_sweep'): string {
  const s = getStmts();
  const planId = randomUUID();
  s.insertQaPlan.run(
    planId,
    'proj',
    'Release sweep',
    '',
    'https://s.example.com',
    null,
    null,
    'staging',
    0,
    1,
    null,
  );
  getDb().prepare('UPDATE qa_plans SET kind = ? WHERE id = ?').run(kind, planId);
  s.insertQaCase.run(randomUUID(), planId, 0, 'Board', '1. Open /board', '- Columns render');
  approveQaPlan(planId, null);
  return planId;
}

describe('release sweep settings routes', () => {
  it('returns defaults with auto-fix off, then saves per-environment targets', async () => {
    const first = await request(app).get(`${base}/settings`).expect(200);
    expect(first.body.settings).toMatchObject({ autoFix: false, targets: [] });
    expect(first.body.settings.featureCap).toBeGreaterThan(0);

    const saved = await request(app)
      .put(`${base}/settings`)
      .send({
        featureCap: 5,
        tokenBudget: 200_000,
        targets: [{ environment: 'staging', enabled: true, targetUrl: 'https://s.example.com' }],
      })
      .expect(200);
    expect(saved.body.settings).toMatchObject({
      autoFix: false,
      featureCap: 5,
      tokenBudget: 200_000,
      targets: [{ environment: 'staging', enabled: true, targetUrl: 'https://s.example.com' }],
      environments: ['staging'],
    });
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qa_update', action: 'sweep_settings_updated' }),
    );
  });

  it('validates input and needs Admin to write', async () => {
    await request(app).put(`${base}/settings`).send({ featureCap: 0 }).expect(400);
    await request(app)
      .put(`${base}/settings`)
      .send({ targets: [{ environment: 'staging', enabled: true, targetUrl: '' }] })
      .expect(400);
    role = 'User';
    await request(app).put(`${base}/settings`).send({ autoFix: true }).expect(403);
    await request(app).post(base).send({ environment: 'staging' }).expect(403);
  });

  it('refuses a manual start for an environment that is not opted in', async () => {
    const res = await request(app).post(base).send({ environment: 'staging' }).expect(409);
    expect(res.body.code).toBe('no_target');
  });

  it('lists sweeps and 404s an unknown one', async () => {
    const list = await request(app).get(base).expect(200);
    expect(list.body.sweeps).toEqual([]);
    await request(app).get(`${base}/nope`).expect(404);
    await request(app).get('/api/projects/missing/qa/release-sweeps').expect(404);
  });
});

describe.each(['release_sweep', 'finalize'] as const)('%s plans on the QA plan routes', (kind) => {
  it('are hidden from the plan list and refuse human approval, edits, and reruns', async () => {
    const planId = sweepPlan(kind);
    const list = await request(app).get('/api/projects/proj/qa/plans').expect(200);
    expect(list.body.plans).toEqual([]);

    const detail = await request(app).get(`/api/projects/proj/qa/plans/${planId}`).expect(200);
    expect(detail.body.plan.kind).toBe(kind);

    const plans = `/api/projects/proj/qa/plans/${planId}`;
    for (const [method, url, body] of [
      ['post', `${plans}/revoke-approval`, {}],
      ['post', `${plans}/sign-off`, {}],
      ['patch', plans, { title: 'Mine now' }],
      ['post', `${plans}/cases`, { title: 'Extra' }],
      ['post', `${plans}/runs`, {}],
      ['delete', plans, {}],
    ] as const) {
      const res = await request(app)[method](url).send(body).expect(409);
      expect(res.body.code).toBe(`${kind}_plan`);
    }
  });
});
