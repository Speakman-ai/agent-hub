/**
 * GET /api/projects/:projectId/outcomes against the live app. Seeds outcome
 * rows, review findings and tool errors straight into the DB.
 */
import '../test/setup.js';
import express from 'express';
import supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';
import createProjectStatsRoutes from './project-stats.js';
import type { RouteDeps } from '../types.js';
import { createUser } from '../users-store.js';
import { loadOutcomeRuns } from '../finalize/outcomes-report.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

async function freshProject(): Promise<string> {
  const id = `outcomes-test-${uuidv4().slice(0, 8)}`;
  await request
    .post('/api/projects')
    .send({ id, name: id, cwd: '/tmp', color: '#3B82F6' })
    .expect(201);
  return id;
}

function seedRun(
  projectId: string,
  r: {
    runId: string;
    agentId: string | null;
    model: string | null;
    labels: string | null;
    status: string;
    fixRounds: number;
    sessionId?: string;
    observedAt?: number;
    verdict?: string | null;
  },
): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_metrics
        (project_id, metric_name, labels, value, run_id, observed_at,
         agent_id, model, session_id, card_labels, final_status, fix_round_count,
         reviewer_verdict)
       VALUES (?, 'finalize_run_completed', '{}', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      projectId,
      r.runId,
      r.observedAt ?? Date.now() - 60_000,
      r.agentId,
      r.model,
      r.sessionId ?? null,
      r.labels,
      r.status,
      r.fixRounds,
      r.verdict ?? null,
    );
}

function seedFinding(projectId: string, runId: string, category: string): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_review_findings
        (id, round_id, run_id, project_id, round, file_path, category, fingerprint, body, created_at)
       VALUES (?, ?, ?, ?, 1, 'a.ts', ?, 'fp', 'body', ?)`,
    )
    .run(uuidv4(), uuidv4(), runId, projectId, category, Date.now());
}

function seedToolError(
  projectId: string,
  tool: string,
  agentId: string | null,
  sessionId: string | null,
): void {
  getDb()
    .prepare(
      `INSERT INTO tool_errors
        (id, project_id, observed_at, tool, action, exit, summary, severity, resolution,
         session_id, agent_id, raw_line)
       VALUES (?, ?, ?, ?, 'x', '1', 's', 'error', 'open', ?, ?, 'line')`,
    )
    .run(uuidv4(), projectId, Date.now() - 30_000, tool, sessionId, agentId);
}

async function seedProject(): Promise<string> {
  const projectId = await freshProject();
  seedRun(projectId, {
    runId: `${projectId}-r1`,
    agentId: 'dev',
    model: 'opus',
    labels: 'ui,bug',
    status: 'pushed',
    fixRounds: 2,
    sessionId: `${projectId}-s1`,
  });
  seedRun(projectId, {
    runId: `${projectId}-r2`,
    agentId: 'dev',
    model: 'sonnet',
    labels: 'bug',
    status: 'failed',
    fixRounds: 4,
  });
  seedFinding(projectId, `${projectId}-r1`, 'correctness');
  seedFinding(projectId, `${projectId}-r2`, 'correctness');
  seedFinding(projectId, `${projectId}-r2`, 'tests');
  seedToolError(projectId, 'Bash', 'dev', `${projectId}-s1`);
  // An agent with tool errors but no runs: a zero-run group.
  seedToolError(projectId, 'Read', 'qa', null);
  return projectId;
}

describe('GET /api/projects/:projectId/outcomes', () => {
  it('404s for an unknown project', async () => {
    await request.get('/api/projects/does-not-exist/outcomes').expect(404);
  });

  it('400s on a bad range or group_by', async () => {
    const projectId = await freshProject();
    const range = await request
      .get(`/api/projects/${projectId}/outcomes`)
      .query({ range: 'wat' })
      .expect(400);
    expect(range.body.error).toBe('invalid_range');
    const groupBy = await request
      .get(`/api/projects/${projectId}/outcomes`)
      .query({ group_by: 'engine' })
      .expect(400);
    expect(groupBy.body.error).toBe('invalid_group_by');
  });

  it('returns an empty list for an empty range', async () => {
    const projectId = await seedProject();
    const res = await request
      .get(`/api/projects/${projectId}/outcomes`)
      .query({ range: '2020-01-01T00:00:00Z..2020-02-01T00:00:00Z' })
      .expect(200);
    expect(res.body.groups).toEqual([]);
    expect(res.body.totals).toMatchObject({ runs: 0, pass_rate: null, mean_fix_rounds: null });
    expect(res.body.range.from_iso).toBe('2020-01-01T00:00:00.000Z');
  });

  it('groups by agent (the default), with a zero-run group that does not divide by zero', async () => {
    const projectId = await seedProject();
    const res = await request.get(`/api/projects/${projectId}/outcomes`).expect(200);
    expect(res.body.group_by).toBe('agent');
    expect(res.body.groups.map((g: { key: string }) => g.key)).toEqual(['dev', 'qa']);
    const [dev, qa] = res.body.groups;
    expect(dev).toMatchObject({
      runs: 2,
      passed: 1,
      failed: 1,
      pass_rate: 0.5,
      mean_fix_rounds: 3,
    });
    expect(dev.top_review_categories[0]).toEqual({ category: 'correctness', count: 2 });
    expect(dev.top_tool_errors).toEqual([{ tool: 'Bash', count: 1 }]);
    expect(qa).toMatchObject({ runs: 0, pass_rate: null, mean_fix_rounds: null, tool_errors: 1 });
  });

  it('groups by model', async () => {
    const projectId = await seedProject();
    const res = await request
      .get(`/api/projects/${projectId}/outcomes`)
      .query({ group_by: 'model' })
      .expect(200);
    const byKey = Object.fromEntries(
      res.body.groups.map((g: { key: string; pass_rate: number }) => [g.key, g.pass_rate]),
    );
    expect(byKey).toEqual({ opus: 1, sonnet: 0 });
  });

  it('groups by card label, counting a run under each of its labels', async () => {
    const projectId = await seedProject();
    const res = await request
      .get(`/api/projects/${projectId}/outcomes`)
      .query({ group_by: 'label' })
      .expect(200);
    const byKey = Object.fromEntries(
      res.body.groups.map((g: { key: string; runs: number }) => [g.key, g.runs]),
    );
    expect(byKey).toEqual({ bug: 2, ui: 1 });
    expect(res.body.totals.runs).toBe(2);
  });

  it('reports tool errors outside every group when the window has no runs', async () => {
    const projectId = await freshProject();
    seedToolError(projectId, 'Bash', 'dev', 'session-without-run');
    const res = await request
      .get(`/api/projects/${projectId}/outcomes`)
      .query({ group_by: 'model' })
      .expect(200);
    expect(res.body.groups).toEqual([]);
    expect(res.body.totals.tool_errors).toBe(1);
    expect(res.body.unattributed_tool_errors).toBe(1);
  });

  it("does not include another project's rows", async () => {
    const other = await seedProject();
    const projectId = await freshProject();
    const res = await request.get(`/api/projects/${projectId}/outcomes`).expect(200);
    expect(res.body.groups).toEqual([]);
    expect(res.body.project_id).toBe(projectId);
    expect(other).not.toBe(projectId);
  });
});

function seedSession(id: string, owner: string | null): void {
  getDb()
    .prepare('INSERT INTO sessions (id, agent_id, name, owner_user_id) VALUES (?, ?, ?, ?)')
    .run(id, 'dev', id, owner);
}

function seedRunRow(projectId: string, runId: string, sessionId: string, startedAt: number): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_runs
        (id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status,
         trigger_source, triggered_by_user_id, author_name, author_email, started_at, ended_at)
       VALUES (?, 'card-1', ?, ?, 'feat', 'sha', ?, 'failed', 'manual', 'u', 'n', 'e', ?, ?)`,
    )
    .run(runId, sessionId, projectId, uuidv4(), startedAt, startedAt + 1000);
}

/** The real router behind a stub auth layer, so each test picks the caller. */
function appAs(caller: { authRole: string; authUserId?: string; authViaApiKey?: boolean }) {
  const deps = {
    findProject: (id: string) => ({ id }),
  } as unknown as RouteDeps;
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, caller);
    next();
  });
  app.use(createProjectStatsRoutes(deps));
  return supertest(app);
}

async function seedTwoOwners(): Promise<{ projectId: string; mine: string; theirs: string }> {
  const projectId = await freshProject();
  const mine = `${projectId}-ryan`;
  const theirs = `${projectId}-kevin`;
  seedSession(mine, 'ryan');
  seedSession(theirs, 'kevin');
  const t = Date.now() - 120_000;
  seedRunRow(projectId, `${projectId}-r-ryan`, mine, t);
  seedRun(projectId, {
    runId: `${projectId}-r-ryan`,
    agentId: 'dev',
    model: 'opus',
    labels: null,
    status: 'pushed',
    fixRounds: 1,
    sessionId: mine,
    observedAt: t + 2000,
  });
  seedRun(projectId, {
    runId: `${projectId}-r-kevin`,
    agentId: 'dev',
    model: 'opus',
    labels: null,
    status: 'failed',
    fixRounds: 3,
    sessionId: theirs,
    verdict: 'changes_requested',
  });
  seedRun(projectId, {
    runId: `${projectId}-r-cancel`,
    agentId: 'qa',
    model: null,
    labels: null,
    status: 'cancelled',
    fixRounds: 0,
    sessionId: theirs,
  });
  return { projectId, mine, theirs };
}

describe('GET /api/projects/:projectId/outcomes/runs', () => {
  it('lists each run with its session, owner, outcome, fix rounds and timestamps', async () => {
    const { projectId, mine, theirs } = await seedTwoOwners();
    const res = await appAs({ authRole: 'Owner', authUserId: 'ryan' })
      .get(`/api/projects/${projectId}/outcomes/runs`)
      .query({ range: '24h' })
      .expect(200);
    expect(res.body.scope).toBe('all');
    expect(res.body.truncated).toBe(false);
    const byId = Object.fromEntries(res.body.runs.map((r: { run_id: string }) => [r.run_id, r]));
    expect(Object.keys(byId)).toHaveLength(3);
    expect(byId[`${projectId}-r-ryan`]).toMatchObject({
      session_id: mine,
      session_owner_user_id: 'ryan',
      agent_id: 'dev',
      outcome: 'passed',
      fix_round_count: 1,
      card_id: 'card-1',
      branch: 'feat',
    });
    expect(byId[`${projectId}-r-ryan`].started_at).toBeTypeOf('number');
    expect(byId[`${projectId}-r-ryan`].ended_at).toBeTypeOf('number');
    expect(byId[`${projectId}-r-kevin`]).toMatchObject({
      session_id: theirs,
      session_owner_user_id: 'kevin',
      outcome: 'changes_requested',
      final_status: 'failed',
      fix_round_count: 3,
    });
    expect(byId[`${projectId}-r-cancel`].outcome).toBe('cancelled');
  });

  it('names the session and its owner, and lists the verdict of each review round', async () => {
    const projectId = await freshProject();
    const owner = createUser({ username: `kevin-${uuidv4().slice(0, 8)}`, passwordHash: 'h' });
    const sessionId = `${projectId}-s`;
    const runId = `${projectId}-r`;
    seedSession(sessionId, owner.id);
    seedRun(projectId, {
      runId,
      agentId: 'dev',
      model: null,
      labels: null,
      status: 'pushed',
      fixRounds: 1,
      sessionId,
    });
    seedRun(projectId, {
      runId: `${projectId}-no-session`,
      agentId: 'dev',
      model: null,
      labels: null,
      status: 'failed',
      fixRounds: 0,
    });
    const addRound = getDb().prepare(
      `INSERT INTO finalize_review_rounds
        (id, run_id, project_id, session_id, round, verdict, finding_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    addRound.run(uuidv4(), runId, projectId, sessionId, 2, 'approved', 0, 2000);
    addRound.run(uuidv4(), runId, projectId, sessionId, 1, 'changes_requested', 3, 1000);

    const res = await appAs({ authRole: 'Owner', authUserId: 'ryan' })
      .get(`/api/projects/${projectId}/outcomes/runs`)
      .expect(200);
    const byId = Object.fromEntries(res.body.runs.map((r: { run_id: string }) => [r.run_id, r]));
    expect(byId[runId]).toMatchObject({
      session_name: sessionId,
      session_owner_user_id: owner.id,
      session_owner_name: owner.username,
      review_rounds: [
        { round: 1, verdict: 'changes_requested', finding_count: 3, created_at: 1000 },
        { round: 2, verdict: 'approved', finding_count: 0, created_at: 2000 },
      ],
    });
    expect(byId[`${projectId}-no-session`]).toMatchObject({
      session_name: null,
      session_owner_name: null,
      review_rounds: [],
    });
  });

  it('lists only runs completed inside the range', async () => {
    const projectId = await freshProject();
    const hour = 3_600_000;
    for (const [name, age] of [
      ['recent', hour],
      ['old', 48 * hour],
    ] as const) {
      seedRun(projectId, {
        runId: `${projectId}-${name}`,
        agentId: 'dev',
        model: null,
        labels: null,
        status: 'pushed',
        fixRounds: 0,
        observedAt: Date.now() - age,
      });
    }
    const ids = async (range: string): Promise<string[]> => {
      const res = await appAs({ authRole: 'Owner' })
        .get(`/api/projects/${projectId}/outcomes/runs`)
        .query({ range })
        .expect(200);
      return res.body.runs.map((r: { run_id: string }) => r.run_id);
    };
    expect(await ids('24h')).toEqual([`${projectId}-recent`]);
    expect(await ids('7d')).toEqual([`${projectId}-recent`, `${projectId}-old`]);
  });

  it("hides another user's runs from a plain User", async () => {
    const { projectId, mine } = await seedTwoOwners();
    const res = await appAs({ authRole: 'User', authUserId: 'ryan' })
      .get(`/api/projects/${projectId}/outcomes/runs`)
      .expect(200);
    expect(res.body.scope).toBe('own');
    expect(res.body.runs.map((r: { session_id: string }) => r.session_id)).toEqual([mine]);
  });

  it('hides every run from a User with no identity', async () => {
    const { projectId } = await seedTwoOwners();
    const res = await appAs({ authRole: 'User' })
      .get(`/api/projects/${projectId}/outcomes/runs`)
      .expect(200);
    expect(res.body.runs).toEqual([]);
  });

  it("shows an Admin and the break-glass key every user's runs", async () => {
    const { projectId } = await seedTwoOwners();
    for (const caller of [
      { authRole: 'Admin', authUserId: 'someone-else' },
      { authRole: 'Owner', authViaApiKey: true },
    ]) {
      const res = await appAs(caller).get(`/api/projects/${projectId}/outcomes/runs`).expect(200);
      expect(res.body.scope).toBe('all');
      expect(
        res.body.runs.map((r: { session_owner_user_id: string }) => r.session_owner_user_id).sort(),
      ).toEqual(['kevin', 'kevin', 'ryan']);
    }
  });

  it('filters by outcome and honours limit', async () => {
    const { projectId } = await seedTwoOwners();
    const app = appAs({ authRole: 'Admin', authUserId: 'a' });
    const failed = await app
      .get(`/api/projects/${projectId}/outcomes/runs`)
      .query({ outcome: 'changes_requested' })
      .expect(200);
    expect(failed.body.runs.map((r: { run_id: string }) => r.run_id)).toEqual([
      `${projectId}-r-kevin`,
    ]);
    const limited = await app
      .get(`/api/projects/${projectId}/outcomes/runs`)
      .query({ limit: 1 })
      .expect(200);
    expect(limited.body.runs).toHaveLength(1);
    expect(limited.body.truncated).toBe(true);
    await app.get(`/api/projects/${projectId}/outcomes/runs`).query({ outcome: 'meh' }).expect(400);
    await app.get(`/api/projects/${projectId}/outcomes/runs`).query({ limit: 0 }).expect(400);
  });

  it('leaves the aggregate response without per-run rows', async () => {
    const { projectId } = await seedTwoOwners();
    const res = await request.get(`/api/projects/${projectId}/outcomes`).expect(200);
    expect(res.body).not.toHaveProperty('runs');
    expect(res.body.totals).toMatchObject({ runs: 3, passed: 1, failed: 1, cancelled: 1 });
  });
});

describe('loadOutcomeRuns', () => {
  async function manyRuns(n: number): Promise<string> {
    const projectId = await freshProject();
    const base = Date.now() - 600_000;
    for (let i = 0; i < n; i++) {
      seedRun(projectId, {
        runId: `${projectId}-r${i}`,
        agentId: 'dev',
        model: null,
        labels: null,
        status: i % 2 ? 'failed' : 'pushed',
        fixRounds: 0,
        observedAt: base + i * 1000,
      });
    }
    return projectId;
  }

  it('reads at most limit + 1 rows from SQLite, however large the window', async () => {
    const projectId = await manyRuns(50);
    const db = getDb();
    let rowsRead = 0;
    const counting = new Proxy(db, {
      get(target, prop) {
        if (prop !== 'prepare') return Reflect.get(target, prop, target);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          return {
            all: (...p: unknown[]) => {
              const rows = stmt.all(...p);
              rowsRead += rows.length;
              return rows;
            },
          };
        };
      },
    });
    const { runs, truncated } = loadOutcomeRuns(counting, {
      projectId,
      fromMs: 0,
      toMs: Date.now() + 1,
      outcome: 'failed',
      limit: 3,
    });
    expect(rowsRead).toBe(4);
    expect(truncated).toBe(true);
    expect(runs.map((r) => r.run_id)).toEqual([
      `${projectId}-r49`,
      `${projectId}-r47`,
      `${projectId}-r45`,
    ]);
    expect(runs.every((r) => r.outcome === 'failed')).toBe(true);
  });

  it('lists a run with duplicate ledger rows once, using its newest row', async () => {
    const projectId = await freshProject();
    const t = Date.now() - 60_000;
    const runId = `${projectId}-dup`;
    for (const [status, at] of [
      ['failed', t],
      ['pushed', t + 1000],
    ] as const) {
      seedRun(projectId, {
        runId,
        agentId: 'dev',
        model: null,
        labels: null,
        status,
        fixRounds: 0,
        observedAt: at,
      });
    }
    const all = loadOutcomeRuns(getDb(), { projectId, fromMs: 0, toMs: Date.now() + 1 });
    expect(all.runs).toHaveLength(1);
    expect(all.runs[0]).toMatchObject({ run_id: runId, outcome: 'passed' });
    const failed = loadOutcomeRuns(getDb(), {
      projectId,
      fromMs: 0,
      toMs: Date.now() + 1,
      outcome: 'failed',
    });
    expect(failed.runs).toEqual([]);
  });
});
