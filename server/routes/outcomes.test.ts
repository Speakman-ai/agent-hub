/**
 * GET /api/projects/:projectId/outcomes against the live app. Seeds outcome
 * rows, review findings and tool errors straight into the DB.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';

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
  },
): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_metrics
        (project_id, metric_name, labels, value, run_id, observed_at,
         agent_id, model, session_id, card_labels, final_status, fix_round_count)
       VALUES (?, 'finalize_run_completed', '{}', 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
