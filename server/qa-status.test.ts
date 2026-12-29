import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb, getStmts, initDb } from './db.js';
import {
  addQaCase,
  approveQaPlan,
  cancelQaRun,
  completeQaRunIfCovered,
  currentQaRunCase,
  finishQaRun,
  markQaRunRunning,
  recordQaResult,
  qaRunCaseIds,
  qaRunScopeCaseIds,
  QaStatusError,
  startQaRun,
} from './qa-status.js';
import type { QaPlanStatus, QaVerdict } from './types.js';

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-status-')));
});

beforeEach(() => {
  getDb().exec('DELETE FROM qa_plans');
});

function makePlan(caseCount = 2): { planId: string; caseIds: string[] } {
  const s = getStmts();
  const planId = randomUUID();
  s.insertQaPlan.run(
    planId,
    'proj',
    'Plan',
    'goal',
    'https://example.com',
    null,
    null,
    null,
    1,
    5,
    'u1',
  );
  const caseIds = Array.from({ length: caseCount }, (_, i) => {
    const id = randomUUID();
    s.insertQaCase.run(id, planId, i, `Case ${i}`, 'steps', 'expected');
    return id;
  });
  return { planId, caseIds };
}

function record(runId: string, caseId: string, verdict: QaVerdict): void {
  recordQaResult(runId, caseId, { verdict });
}

/** Queue a run and move it to running, ready for results. */
function begin(planId: string, scope: 'full' | 'failed_only' = 'full') {
  const { run } = startQaRun(planId, { scope });
  return markQaRunRunning(run.id);
}

function passRun(planId: string, caseIds: string[], scope: 'full' | 'failed_only' = 'full') {
  const run = begin(planId, scope);
  for (const id of caseIds) record(run.id, id, 'pass');
  return finishQaRun(run.id);
}

function expectQaError(fn: () => unknown, code: string, status: number): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(QaStatusError);
    expect((err as QaStatusError).code).toBe(code);
    expect((err as QaStatusError).status).toBe(status);
    return;
  }
  throw new Error(`expected QaStatusError ${code}`);
}

describe('QA schema migration', () => {
  it('creates the QA tables with indexes on project/plan/run', () => {
    const db = getDb();
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'qa_%'")
        .all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables.sort()).toEqual([
      'qa_account_logins',
      'qa_cases',
      'qa_environments',
      'qa_health_alerts',
      'qa_plans',
      'qa_project_settings',
      'qa_readiness_checks',
      'qa_readiness_waiters',
      'qa_release_sweep_settings',
      'qa_release_sweep_targets',
      'qa_release_sweeps',
      'qa_results',
      'qa_run_credentials',
      'qa_run_video_parts',
      'qa_run_videos',
      'qa_runs',
      'qa_session_requests',
      'qa_setup',
      'qa_setup_offers',
      'qa_setup_previews',
      'qa_sign_ins',
    ]);

    const indexedColumns = (table: string) =>
      (db.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map(
        (idx) =>
          (db.prepare(`PRAGMA index_info(${idx.name})`).all() as { name: string }[])[0]?.name,
      );
    expect(indexedColumns('qa_plans')).toContain('project_id');
    expect(indexedColumns('qa_cases')).toContain('plan_id');
    expect(indexedColumns('qa_runs')).toContain('plan_id');
    expect(indexedColumns('qa_results')).toContain('run_id');
  });

  it('still runs with rows of the plans people used to write', () => {
    const { planId, caseIds } = makePlan(1);
    const db = getDb();
    db.prepare(
      `UPDATE qa_plans SET status = 'done', approved_at = '2026-01-01', approved_by = 'u1',
         approval_seq = 3, signed_off_at = '2026-01-02', signed_off_by = 'u1', auto_fix = 1 WHERE id = ?`,
    ).run(planId);
    db.prepare(
      `INSERT INTO qa_runs (id, plan_id, iteration, status, approval_seq, preview_session_id, auto_rerun_state)
       VALUES (?, ?, 1, 'running', 3, 's1', 'cap_notified')`,
    ).run(`old-${planId}`, planId);
    db.prepare(
      `INSERT INTO qa_results (id, run_id, case_id, case_version, verdict, original_verdict, overridden_by)
       VALUES (?, ?, ?, 1, 'pass', 'fail', 'u1')`,
    ).run(`res-${planId}`, `old-${planId}`, caseIds[0]);
    db.prepare(
      `INSERT INTO qa_session_requests (session_id, project_id, status) SELECT id, 'proj', 'armed' FROM sessions LIMIT 1`,
    ).run();
    initDb(path.dirname(db.name));
    expect(getStmts().getQaPlan.get(planId)).toMatchObject({ kind: 'manual', status: 'done' });
    expect(getStmts().listQaResultsByRun.all(`old-${planId}`)).toHaveLength(1);
    getStmts().deleteQaPlansByProject.run('proj');
    expect(getStmts().getQaPlan.get(planId)).toBeUndefined();
  });

  it('is idempotent across re-init', () => {
    const { planId } = makePlan(1);
    const dir = path.dirname(getDb().name);
    initDb(dir);
    expect(getStmts().getQaPlan.get(planId)?.status).toBe('new');
  });

  it('applies defaults and rejects out-of-range enums', () => {
    const { planId, caseIds } = makePlan(1);
    const plan = getStmts().getQaPlan.get(planId)!;
    expect(plan).toMatchObject({
      status: 'new',
      auto_rerun: 1,
      max_iterations: 5,
      approved_at: null,
    });
    expect(getStmts().getQaCase.get(caseIds[0])?.version).toBe(1);

    expect(() => getStmts().setQaPlanStatus.run('bogus' as QaPlanStatus, planId)).toThrow(/CHECK/);
    approveQaPlan(planId);
    const run = begin(planId);
    expect(() => record(run.id, caseIds[0], 'maybe' as QaVerdict)).toThrow(/CHECK/);
    expect(() =>
      getStmts().upsertQaResult.run(randomUUID(), run.id, caseIds[0], 'pass', '', '', 'nope', null),
    ).toThrow(/CHECK/);
  });

  it('cascades plan deletes and nulls kanban links', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    passRun(planId, caseIds);
    getStmts().deleteQaPlan.run(planId);
    const count = (t: string) =>
      (getDb().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect(count('qa_cases') + count('qa_runs') + count('qa_results')).toBe(0);
  });

  it('deletes every plan for a project on project delete', () => {
    const a = makePlan(1);
    getStmts().insertQaPlan.run(
      'other',
      'proj2',
      'P',
      '',
      'https://x.test',
      null,
      null,
      null,
      1,
      5,
      null,
    );
    getStmts().deleteQaPlansByProject.run('proj');
    expect(getStmts().getQaPlan.get(a.planId)).toBeUndefined();
    expect(getStmts().getQaPlan.get('other')).toBeDefined();
  });

  it('upserts one result per (run, case)', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    const { run } = startQaRun(planId);
    getStmts().upsertQaResult.run(
      randomUUID(),
      run.id,
      caseIds[0],
      'fail',
      'x',
      '',
      '["a1"]',
      'gone',
    );
    getStmts().upsertQaResult.run(
      randomUUID(),
      run.id,
      caseIds[0],
      'needs_change',
      'y',
      '',
      '[]',
      null,
    );
    const rows = getStmts().listQaResultsByRun.all(run.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      verdict: 'needs_change',
      actual: 'y',
      missing_data: null,
    });
  });

  it('stamps run started_at / finished_at from status', () => {
    const { planId } = makePlan(1);
    approveQaPlan(planId);
    const { run } = startQaRun(planId);
    expect(run).toMatchObject({
      status: 'queued',
      started_at: null,
      finished_at: null,
      iteration: 1,
    });
    const running = markQaRunRunning(run.id);
    expect(running.started_at).not.toBeNull();
    expect(running.finished_at).toBeNull();
    expect(cancelQaRun(run.id).finished_at).not.toBeNull();
  });
});

describe('plan status helpers', () => {
  it('new -> in_progress on the first run, iterations increase', () => {
    const { planId } = makePlan();
    approveQaPlan(planId);
    expect(getStmts().getQaPlan.get(planId)!.status).toBe('new');
    const first = startQaRun(planId, { scope: 'full', startedBy: 'u1' });
    expect(first.plan.status).toBe('in_progress');
    expect(first.run).toMatchObject({ iteration: 1, scope: 'full', started_by: 'u1' });
    cancelQaRun(first.run.id);
    const second = startQaRun(planId, { scope: 'failed_only' });
    expect(second.plan.status).toBe('in_progress');
    expect(second.run).toMatchObject({ iteration: 2, scope: 'failed_only' });
  });

  it('refuses runs on unapproved plans and approval with no cases', () => {
    const { planId } = makePlan();
    expectQaError(() => startQaRun(planId), 'not_approved', 409);
    expect(getStmts().listQaRunsByPlan.all(planId)).toHaveLength(0);

    const empty = makePlan(0);
    expectQaError(() => approveQaPlan(empty.planId), 'no_cases', 409);
  });

  it('reports missing plans as not_found', () => {
    expectQaError(() => startQaRun('missing'), 'not_found', 404);
    expectQaError(() => approveQaPlan('missing'), 'not_found', 404);
  });

  it('ignores cancelled runs when computing latest verdicts', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    const first = passRun(planId, caseIds);
    const cancelled = begin(planId);
    record(cancelled.id, caseIds[0], 'fail');
    cancelQaRun(cancelled.id);
    expect(getStmts().listLatestQaVerdictsByPlan.all(planId)[0]).toMatchObject({
      verdict: 'pass',
      run_id: first.id,
    });
  });

  it('approval fixes the cases, once', () => {
    const { planId } = makePlan();
    expect(addQaCase(planId, { title: 'Last', screenSize: 'tablet' })).toMatchObject({
      position: 2,
      screen_size: 'tablet',
    });
    const approved = approveQaPlan(planId);
    expect(approved).toMatchObject({ status: 'new', approved_by: null, approved_by_server: 1 });
    expect(approved.approved_at).not.toBeNull();
    expect(approveQaPlan(planId).approval_seq).toBe(approved.approval_seq);
    expectQaError(() => addQaCase(planId, { title: 'x' }), 'illegal_transition', 409);
  });
});

describe('the cases of a run', () => {
  it('starts with the cases asked for first, and moves on as results arrive', () => {
    const { planId, caseIds } = makePlan(3);
    approveQaPlan(planId);
    const { run } = startQaRun(planId, { firstCaseIds: [caseIds[2]!] });
    const order = [caseIds[2], caseIds[0], caseIds[1]];
    expect(JSON.parse(run.case_ids!)).toEqual(order);
    markQaRunRunning(run.id);
    for (const id of order) {
      expect(currentQaRunCase(run)?.id).toBe(id);
      record(run.id, id!, 'pass');
    }
    expect(currentQaRunCase(run)).toBeUndefined();
  });

  it('refuses a verdict for a case that was tested at another size', () => {
    const { planId, caseIds } = makePlan(4);
    const [first, tablet, second, third] = caseIds as [string, string, string, string];
    getStmts().setQaCaseScreenSize.run('tablet', tablet);
    approveQaPlan(planId);
    const run = begin(planId);
    expectQaError(() => record(run.id, tablet, 'pass'), 'wrong_screen_size', 409);
    // Out of turn at the same size, blocked, and judging again are all fine.
    record(run.id, second, 'pass');
    record(run.id, first, 'pass');
    expectQaError(() => record(run.id, third, 'fail'), 'wrong_screen_size', 409);
    record(run.id, second, 'fail');
    record(run.id, third, 'blocked');
    record(run.id, tablet, 'pass');
  });

  it('stamps each result with the tested case version', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    const run = passRun(planId, caseIds);
    expect(getStmts().listQaResultsByRun.all(run.id)[0].case_version).toBe(1);
  });

  describe('legacy runs without recorded scope', () => {
    /** A failed_only rerun queued before case_ids existed: case 0 passed, 1 and 2 failed. */
    function legacyRerun() {
      const { planId, caseIds } = makePlan(3);
      approveQaPlan(planId);
      const first = begin(planId);
      record(first.id, caseIds[0], 'pass');
      record(first.id, caseIds[1], 'fail');
      record(first.id, caseIds[2], 'blocked');
      finishQaRun(first.id);
      const run = begin(planId, 'failed_only');
      getDb().prepare('UPDATE qa_runs SET case_ids = NULL WHERE id = ?').run(run.id);
      return { planId, caseIds, runId: run.id };
    }

    it('rebuilds the failed_only scope for a run with no results', () => {
      const { caseIds, runId } = legacyRerun();
      expect(qaRunCaseIds(getStmts().getQaRun.get(runId)!)).toEqual([caseIds[1], caseIds[2]]);
      record(runId, caseIds[1], 'pass');
      expectQaError(() => record(runId, caseIds[0], 'pass'), 'out_of_scope', 409);
    });

    it('does not complete early on a partial or replaced result', () => {
      const { caseIds, runId } = legacyRerun();
      record(runId, caseIds[1], 'fail');
      expect(completeQaRunIfCovered(runId)).toBeNull();
      // Replacing the only recorded result must not make the subset look covered.
      record(runId, caseIds[1], 'pass');
      expect(completeQaRunIfCovered(runId)).toBeNull();
      record(runId, caseIds[2], 'pass');
      expect(completeQaRunIfCovered(runId)?.status).toBe('passed');
    });

    it('falls back to every case when the rebuilt scope is empty', () => {
      const { planId, caseIds } = makePlan(2);
      approveQaPlan(planId);
      passRun(planId, caseIds);
      const { run } = startQaRun(planId);
      getDb()
        .prepare("UPDATE qa_runs SET case_ids = NULL, scope = 'failed_only' WHERE id = ?")
        .run(run.id);
      expect(qaRunCaseIds(getStmts().getQaRun.get(run.id)!)).toEqual(caseIds);

      // The fallback holds after the first result: the run waits for every case.
      markQaRunRunning(run.id);
      record(run.id, caseIds[0], 'pass');
      expect(qaRunCaseIds(getStmts().getQaRun.get(run.id)!)).toEqual(caseIds);
      expect(completeQaRunIfCovered(run.id)).toBeNull();
      expect(getStmts().getQaRun.get(run.id)!.status).toBe('running');
      record(run.id, caseIds[1], 'pass');
      expect(completeQaRunIfCovered(run.id)?.status).toBe('passed');
    });
  });

  it('refuses a failed_only run when every case already passed', () => {
    const { planId, caseIds } = makePlan();
    approveQaPlan(planId);
    passRun(planId, caseIds);
    expectQaError(() => startQaRun(planId, { scope: 'failed_only' }), 'nothing_to_rerun', 409);
  });

  it('fixes the in-scope case ids when the run is queued', () => {
    const { planId, caseIds } = makePlan(3);
    approveQaPlan(planId);
    const first = begin(planId);
    expect(JSON.parse(first.case_ids!)).toEqual(caseIds);
    record(first.id, caseIds[0], 'pass');
    record(first.id, caseIds[1], 'fail');
    record(first.id, caseIds[2], 'blocked');
    finishQaRun(first.id);
    expect(qaRunScopeCaseIds(planId, 'failed_only')).toEqual([caseIds[1], caseIds[2]]);
  });

  it('completes a running run only once every in-scope case has a result', () => {
    const { planId, caseIds } = makePlan();
    approveQaPlan(planId);
    const run = begin(planId);
    record(run.id, caseIds[0], 'pass');
    expect(completeQaRunIfCovered(run.id)).toBeNull();
    expect(getStmts().getQaRun.get(run.id)!.status).toBe('running');
    record(run.id, caseIds[1], 'needs_change');
    expect(completeQaRunIfCovered(run.id)?.status).toBe('failed');
    expect(completeQaRunIfCovered(run.id)).toBeNull();

    const { planId: p2, caseIds: c2 } = makePlan(1);
    approveQaPlan(p2);
    const passing = begin(p2);
    record(passing.id, c2[0], 'pass');
    const done = completeQaRunIfCovered(passing.id);
    expect(done).toMatchObject({ status: 'passed' });
    expect(done!.finished_at).not.toBeNull();
  });

  it('refuses results for a case from another plan', () => {
    const a = makePlan(1);
    const b = makePlan(1);
    approveQaPlan(a.planId);
    const run = begin(a.planId);
    expectQaError(() => record(run.id, b.caseIds[0], 'pass'), 'not_found', 404);
  });
});

describe('lifecycle guards', () => {
  it('freezes results once a run finishes', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    const run = passRun(planId, caseIds);

    expectQaError(() => record(run.id, caseIds[0], 'fail'), 'run_not_running', 409);
    expect(getStmts().listQaResultsByRun.all(run.id)[0].verdict).toBe('pass');
  });

  it('refuses results on queued and cancelled runs', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    const { run } = startQaRun(planId);
    expectQaError(() => record(run.id, caseIds[0], 'pass'), 'run_not_running', 409);
    cancelQaRun(run.id);
    expectQaError(() => record(run.id, caseIds[0], 'pass'), 'run_not_running', 409);
  });

  it('enforces run transitions', () => {
    const { planId, caseIds } = makePlan(1);
    approveQaPlan(planId);
    const { run } = startQaRun(planId);
    expectQaError(() => finishQaRun(run.id), 'run_not_running', 409);
    markQaRunRunning(run.id);
    // The server begins runs it seeds, so a second begin from the agent is a no-op.
    expect(markQaRunRunning(run.id).status).toBe('running');
    record(run.id, caseIds[0], 'pass');
    finishQaRun(run.id);
    expectQaError(() => finishQaRun(run.id), 'run_not_running', 409);
    expectQaError(() => cancelQaRun(run.id), 'illegal_transition', 409);
    expectQaError(() => markQaRunRunning('missing'), 'not_found', 404);
  });

  it('a full run missing a case result fails', () => {
    const { planId, caseIds } = makePlan(2);
    approveQaPlan(planId);
    expect(passRun(planId, [caseIds[0]]).status).toBe('failed');
  });

  it('allows one active run at a time', () => {
    const { planId } = makePlan(1);
    approveQaPlan(planId);
    const { run } = startQaRun(planId);
    expectQaError(() => startQaRun(planId), 'run_active', 409);
    markQaRunRunning(run.id);
    expectQaError(() => startQaRun(planId), 'run_active', 409);
    cancelQaRun(run.id);
    expect(startQaRun(planId).run.iteration).toBe(2);
  });
});
