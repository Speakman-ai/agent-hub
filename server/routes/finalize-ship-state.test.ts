/**
 * GET /api/sessions/:sessionId/finalize-ship-state: rows seeded through the
 * real DB, read through the live app.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';
import { FinalizeShipStateResponseSchema } from './finalize.openapi.js';
import { failureKind, repoRelativePath } from '../finalize/ship-state.js';
import { recordFailedTests } from '../finalize/failed-tests-store.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

function seedSession(): string {
  const id = `sess-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO sessions (id, agent_id, name, created_at, updated_at, finalize_automation)
       VALUES (?, ?, ?, datetime('now'), datetime('now'), 'push')`,
    )
    .run(id, `agent-${uuidv4().slice(0, 8)}`, 'Ship state session');
  return id;
}

function seedRun(sessionId: string, status: string, extra: Record<string, unknown> = {}): string {
  const id = `run-${uuidv4().slice(0, 8)}`;
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (
        id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
        trigger_source, worktree_path, triggered_by_user_id, author_name, author_email,
        active_seconds_consumed, started_at, ended_at, mode, failure_reason, pr_url
      ) VALUES (?, 'card-1', ?, 'proj', 'feature/x', 'abc123', ?, ?, ?, 'ui_button', '/hub/wt/s1',
        'user-1', 'T', 't@example.com', 0, ?, ?, 'full', ?, ?)`,
    )
    .run(
      id,
      sessionId,
      `idem-${uuidv4()}`,
      status,
      extra.phase ?? 'tasks',
      extra.startedAt ?? 1_000,
      extra.endedAt ?? null,
      extra.failureReason ?? null,
      extra.prUrl ?? null,
    );
  return id;
}

function seedStep(
  runId: string,
  index: number,
  name: string,
  state: string,
  jobId: string,
  matrixKey: string,
  exitCode: number | null = null,
): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_run_steps (run_id, step_index, name, state, exit_code, started_at, ended_at, job_id, matrix_key)
       VALUES (?, ?, ?, ?, ?, 10, 20, ?, ?)`,
    )
    .run(runId, index, name, state, exitCode, jobId, matrixKey);
}

function seedJob(runId: string, jobId: string, matrixKey: string, state: string): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_run_jobs (run_id, job_id, matrix_key, state, exit_code, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, 10, 20)`,
    )
    .run(runId, jobId, matrixKey, state, state === 'failed' ? 1 : 0);
}

function seedFinding(
  runId: string,
  round: number,
  filePath: string,
  line: number | null,
  body: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_review_findings
        (id, round_id, run_id, project_id, round, file_path, line_start, line_end, category,
         severity, cluster_key, fingerprint, body, still_raised, created_at, thread_id)
       VALUES (?, 'r', ?, 'proj', ?, ?, ?, ?, 'bug', 7, NULL, 'fp', ?, NULL, 1, ?)`,
    )
    .run(uuidv4(), runId, round, filePath, line, line, body, `thread-${body}`);
}

function seedRound(runId: string, round: number): void {
  getDb()
    .prepare(
      `INSERT INTO finalize_review_rounds (id, run_id, project_id, card_id, session_id, round, verdict, finding_count, created_at)
       VALUES (?, ?, 'proj', NULL, NULL, ?, 'changes_requested', 0, 1)`,
    )
    .run(uuidv4(), runId, round);
}

describe('GET /api/sessions/:sessionId/finalize-ship-state', () => {
  it('reports the level a pushed run pushed under', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'pushed', {
      phase: 'push',
      endedAt: 2_000,
      prUrl: 'https://github.com/o/r/pull/12',
    });
    getDb()
      .prepare(`UPDATE finalize_runs SET pushed_automation_level = 'merge' WHERE id = ?`)
      .run(runId);
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.run).toMatchObject({ status: 'pushed', pushedLevel: 'merge', active: false });
  });

  it('returns an empty state for a session with no runs', async () => {
    const sessionId = seedSession();
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(res.body).toEqual({ run: null, jobs: [], failures: [], findings: [] });
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
  });

  it('maps the run, its jobs, failures, and the latest round of findings', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'running', { phase: 'tasks' });
    seedJob(runId, 'unit-tests', '1/2', 'failed');
    seedJob(runId, 'unit-tests', '2/2', 'passed');
    seedJob(runId, 'lint', '', 'running');
    seedStep(runId, 0, 'install', 'passed', 'unit-tests', '1/2', 0);
    seedStep(runId, 1, 'vitest', 'failed', 'unit-tests', '1/2', 1);
    seedStep(runId, 2, 'vitest', 'passed', 'unit-tests', '2/2', 0);
    seedStep(runId, 3, 'eslint', 'running', 'lint', '');
    seedRound(runId, 1);
    seedRound(runId, 2);
    seedFinding(runId, 1, 'server/old.ts', 3, 'old round');
    seedFinding(runId, 2, '/hub/wt/s1/server/foo.ts', 12, 'abs under worktree');
    seedFinding(runId, 2, '/other/machine/x.ts', 4, 'foreign');

    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.run).toMatchObject({
      id: runId,
      status: 'running',
      phase: 'tasks',
      level: 'push',
      active: true,
      startedAt: 1_000,
      endedAt: null,
      pushedLevel: null,
    });
    expect(res.body.jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          jobId: 'unit-tests',
          matrixKey: '1/2',
          state: 'failed',
          logStepIndex: 1,
        }),
        expect.objectContaining({
          jobId: 'unit-tests',
          matrixKey: '2/2',
          state: 'passed',
          logStepIndex: 2,
        }),
        expect.objectContaining({
          jobId: 'lint',
          matrixKey: '',
          state: 'running',
          logStepIndex: 3,
        }),
      ]),
    );
    expect(res.body.failures).toEqual([
      {
        jobId: 'unit-tests',
        matrixKey: '1/2',
        kind: 'test',
        message: 'unit-tests (1/2): vitest failed with exit code 1',
        stepIndex: 1,
        testName: null,
        path: null,
        line: null,
        column: null,
      },
    ]);
    const bodies = res.body.findings.map((f: { body: string }) => f.body);
    expect(bodies).not.toContain('old round');
    const local = res.body.findings.find((f: { body: string }) => f.body === 'abs under worktree');
    expect(local).toMatchObject({
      id: 'thread-abs under worktree',
      path: 'server/foo.ts',
      line: 12,
      endLine: 12,
      severity: 7,
      round: 2,
      status: 'open',
    });
    const foreign = res.body.findings.find((f: { body: string }) => f.body === 'foreign');
    expect(foreign.path).toBe('/other/machine/x.ts');
  });

  it('marks disputed findings on a disputed run, and settled ones after a ruling for the agent', async () => {
    const sessionId = seedSession();
    const earlier = seedRun(sessionId, 'disputed', { startedAt: 500, endedAt: 600 });
    getDb()
      .prepare(
        `INSERT INTO finalize_dispute_rulings (session_id, run_id, ruling, note, disputes, created_at)
         VALUES (?, ?, 'agent', 'fine', ?, 1)`,
      )
      .run(
        sessionId,
        earlier,
        JSON.stringify([
          { file_path: 'a.ts', line_start: 1, line_end: 1, reason: 'r', finding: 'f' },
        ]),
      );
    const runId = seedRun(sessionId, 'disputed', { startedAt: 2_000, endedAt: 3_000 });
    seedRound(runId, 1);
    seedFinding(runId, 1, 'a.ts', 1, 'settled one');
    seedFinding(runId, 1, 'b.ts', 5, 'disputed one');
    seedFinding(runId, 1, 'c.ts', 9, 'plain');
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, metadata) VALUES (?, ?, 'system', 'x', ?)`,
      )
      .run(
        uuidv4(),
        sessionId,
        JSON.stringify({
          kind: 'finalize_review_disputed',
          runId,
          disputes: [{ file_path: 'b.ts', line_start: 5, line_end: 5, reason: 'r', finding: 'f' }],
        }),
      );

    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    const status = Object.fromEntries(
      res.body.findings.map((f: { body: string; status: string }) => [f.body, f.status]),
    );
    expect(status).toEqual({ 'settled one': 'settled', 'disputed one': 'disputed', plain: 'open' });
    expect(res.body.run.active).toBe(false);
    // A disputed run is not reported as a failure: its findings say why it stopped.
    expect(res.body.failures).toEqual([]);
  });

  it('reports a run that failed outside a job, and folds steps into jobs without job rows', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'failed', {
      phase: 'rebase',
      endedAt: 5_000,
      failureReason: 'rebase_conflict',
    });
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(res.body.run).toMatchObject({
      id: runId,
      active: false,
      failureReason: 'rebase_conflict',
    });
    expect(res.body.failures).toEqual([
      expect.objectContaining({ jobId: null, kind: 'other', message: 'rebase_conflict' }),
    ]);

    const second = seedSession();
    const run2 = seedRun(second, 'running');
    seedStep(run2, 0, 'tsc', 'failed', 'typecheck', '', 2);
    seedStep(run2, 1, 'after', 'skipped', 'typecheck', '');
    const res2 = await request.get(`/api/sessions/${second}/finalize-ship-state`).expect(200);
    expect(res2.body.run.id).toBe(run2);
    expect(res2.body.jobs).toEqual([
      expect.objectContaining({
        jobId: 'typecheck',
        state: 'failed',
        exitCode: 2,
        logStepIndex: 0,
      }),
    ]);
    expect(res2.body.failures[0]).toMatchObject({ kind: 'typecheck', stepIndex: 0 });
  });
});

describe('failed testcases', () => {
  it('reports each stored failed test of a failed job, with its location, instead of the job summary', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'running');
    seedJob(runId, 'unit-tests', '1/2', 'failed');
    seedJob(runId, 'unit-tests', '2/2', 'failed');
    seedJob(runId, 'e2e', '', 'passed');
    seedStep(runId, 0, 'vitest', 'failed', 'unit-tests', '1/2', 1);
    seedStep(runId, 1, 'vitest', 'failed', 'unit-tests', '2/2', 1);
    seedStep(runId, 2, 'playwright', 'passed', 'e2e', '', 0);
    recordFailedTests(getDb(), runId, {
      jobId: 'unit-tests',
      matrixKey: '1/2',
      tests: [
        { name: 'adds', file: 'src/a.test.ts', line: 12, column: 7, message: 'expected 1 to be 2' },
        { name: 'no file', file: null, line: null, column: null, message: 'boom' },
      ],
    });
    // A passing job's rows from an earlier failed attempt are ignored.
    recordFailedTests(getDb(), runId, {
      jobId: 'e2e',
      matrixKey: '',
      tests: [{ name: 'flaky', file: 'e2e/x.spec.ts', line: 3, column: null, message: 'x' }],
    });
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.failures).toEqual([
      {
        jobId: 'unit-tests',
        matrixKey: '1/2',
        kind: 'test',
        message: 'expected 1 to be 2',
        stepIndex: 0,
        testName: 'adds',
        path: 'src/a.test.ts',
        line: 12,
        column: 7,
      },
      {
        jobId: 'unit-tests',
        matrixKey: '1/2',
        kind: 'test',
        message: 'boom',
        stepIndex: 0,
        testName: 'no file',
        path: null,
        line: null,
        column: null,
      },
      // No JUnit failures stored for this shard: the job-level failure stays.
      expect.objectContaining({ matrixKey: '2/2', testName: null, stepIndex: 1 }),
    ]);
  });
});

describe('ship state helpers', () => {
  it('guesses the failure kind from names', () => {
    expect(failureKind('typecheck', 'npm run typecheck')).toBe('typecheck');
    expect(failureKind('lint', 'eslint')).toBe('lint');
    expect(failureKind('e2e', 'playwright')).toBe('test');
    expect(failureKind('build', 'vite build')).toBe('other');
    expect(failureKind(null)).toBe('other');
  });

  it('makes paths under the run worktree repo-relative and leaves others alone', () => {
    expect(repoRelativePath('/hub/wt/s1/a/b.ts', '/hub/wt/s1/')).toBe('a/b.ts');
    expect(repoRelativePath('/hub/wt/s10/a.ts', '/hub/wt/s1')).toBe('/hub/wt/s10/a.ts');
    expect(repoRelativePath('src\\x.ts', null)).toBe('src/x.ts');
  });
});
