/**
 * GET /api/sessions/:sessionId/finalize-ship-state: rows seeded through the
 * real DB, read through the live app.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getRequest } from '../test/helpers.js';
import { getDb, getStmts } from '../db.js';
import { FinalizeShipStateResponseSchema } from './finalize.openapi.js';
import { failureKind, repoRelativePath } from '../finalize/ship-state.js';
import { recordFailedTests } from '../finalize/failed-tests-store.js';
import { LOG_FAILURES_PER_JOB_MAX, recordLogFailures } from '../finalize/log-failures-store.js';
import { writePrAwaitingMergeTimeline } from '../finalize/pr-merge-intent.js';
import { recordGithubPrMerge } from '../github-pr-merges.js';
import {
  buildFinalizeShipState,
  GITHUB_MERGE_WATCH_MS,
  startShipStateGithubCheck,
} from '../finalize/ship-state.js';
import { __testResetGithubPrState, githubPrObservation } from '../finalize/github-pr-state.js';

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

function seedNativePr(
  projectId: string,
  number: number,
  status: 'open' | 'merged' | 'closed',
  at: number | null = null,
): void {
  getDb()
    .prepare(
      `INSERT INTO pull_requests (id, project_id, number, title, body, head_branch, base_branch,
         head_sha, status, author, created_at, updated_at, merged_at, closed_at)
       VALUES (?, ?, ?, 'T', '', 'feature/x', 'main', 'abc123', ?, 'user-1', 1, 1, ?, ?)`,
    )
    .run(
      uuidv4(),
      projectId,
      number,
      status,
      status === 'merged' ? at : null,
      status === 'closed' ? at : null,
    );
}

function noteAwaitingMerge(
  sessionId: string,
  prUrl: string,
  reason: Parameters<typeof writePrAwaitingMergeTimeline>[1]['reason'],
): void {
  writePrAwaitingMergeTimeline(
    { stmts: getStmts(), broadcast: () => {} },
    { sessionIds: [sessionId], prUrl, reason },
  );
}

async function shipRun(sessionId: string) {
  const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
  expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
  return res.body.run;
}

describe('finalize-ship-state PR merge state', () => {
  function pushedMergeRun(prUrl: string): string {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'pushed', {
      phase: 'push',
      endedAt: 2_000,
      prUrl,
    });
    getDb()
      .prepare(`UPDATE finalize_runs SET pushed_automation_level = 'merge' WHERE id = ?`)
      .run(runId);
    return sessionId;
  }

  it('is null for a run without a PR', async () => {
    const sessionId = seedSession();
    seedRun(sessionId, 'running');
    expect((await shipRun(sessionId)).prMerge).toBeNull();
  });

  it('reports an open native PR', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 3, 'open');
    const sessionId = pushedMergeRun(`/projects/${project}/pulls/3`);
    expect((await shipRun(sessionId)).prMerge).toEqual({
      state: 'open',
      number: 3,
      at: null,
      refusal: null,
    });
  });

  it('reports a merged native PR with its merge time', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 4, 'merged', 5_000);
    const sessionId = pushedMergeRun(`/projects/${project}/pulls/4`);
    expect((await shipRun(sessionId)).prMerge).toEqual({
      state: 'merged',
      number: 4,
      at: 5_000,
      refusal: null,
    });
  });

  it('reports a native PR closed without merging', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 5, 'closed', 6_000);
    const sessionId = pushedMergeRun(`/projects/${project}/pulls/5`);
    expect((await shipRun(sessionId)).prMerge).toMatchObject({ state: 'closed', at: 6_000 });
  });

  it('reports why an automated merge was refused, until a later note clears it', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 6, 'open');
    const prUrl = `/projects/${project}/pulls/6`;
    const sessionId = pushedMergeRun(prUrl);
    noteAwaitingMerge(sessionId, '/projects/other/pulls/6', { kind: 'blocked', detail: 'other' });
    noteAwaitingMerge(sessionId, prUrl, { kind: 'blocked', detail: 'merge conflicts with main' });
    expect((await shipRun(sessionId)).prMerge).toMatchObject({
      state: 'open',
      refusal: 'merge conflicts with main',
    });
  });

  it('reports a refusal from the checks-passed retry after a checks-pending note', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 9, 'open');
    const prUrl = `/projects/${project}/pulls/9`;
    const sessionId = pushedMergeRun(prUrl);
    noteAwaitingMerge(sessionId, prUrl, { kind: 'checks_pending' });
    expect((await shipRun(sessionId)).prMerge).toMatchObject({ state: 'open', refusal: null });
    noteAwaitingMerge(sessionId, prUrl, { kind: 'blocked', detail: 'Merge conflicts with main' });
    expect((await shipRun(sessionId)).prMerge).toMatchObject({
      state: 'open',
      refusal: 'Merge conflicts with main',
    });
  });

  it('reads the refusal from the note text when its metadata has no detail', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 7, 'open');
    const prUrl = `/projects/${project}/pulls/7`;
    const sessionId = pushedMergeRun(prUrl);
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, metadata) VALUES (?, ?, 'system', ?, ?)`,
      )
      .run(
        uuidv4(),
        sessionId,
        "Pushed. Auto-merge didn't go through (branch protection), so the PR waits for someone to merge it.",
        JSON.stringify({ kind: 'pr_awaiting_merge', reason: 'blocked', prUrl }),
      );
    expect((await shipRun(sessionId)).prMerge.refusal).toBe('branch protection');
  });

  it('drops the refusal once the PR merged', async () => {
    const project = `proj-${uuidv4().slice(0, 8)}`;
    seedNativePr(project, 8, 'merged', 9_000);
    const prUrl = `/projects/${project}/pulls/8`;
    const sessionId = pushedMergeRun(prUrl);
    noteAwaitingMerge(sessionId, prUrl, { kind: 'blocked', detail: 'checks failed' });
    expect((await shipRun(sessionId)).prMerge).toMatchObject({ state: 'merged', refusal: null });
  });

  it('is unknown for a github.com PR the Hub has no merge for, and merged once it recorded one', async () => {
    const prUrl = `https://github.com/o/r/pull/${Math.floor(Math.random() * 1e6)}`;
    const sessionId = pushedMergeRun(prUrl);
    getDb()
      .prepare(`UPDATE finalize_runs SET project_id = 'gh-proj' WHERE session_id = ?`)
      .run(sessionId);
    const before = (await shipRun(sessionId)).prMerge;
    expect(before.state).toBe('unknown');
    expect(before.number).toBeGreaterThan(0);
    recordGithubPrMerge({ projectId: 'gh-proj', prUrl, mergedAt: 7_000 });
    expect((await shipRun(sessionId)).prMerge).toMatchObject({ state: 'merged', at: 7_000 });
  });
});

describe('finalize-ship-state for a github.com PR followed through GitHub', () => {
  const project = 'gh-watch';
  function ghRun(n: number, endedAt = Date.now()) {
    const prUrl = `https://github.com/o/r/pull/${n}`;
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'pushed', { phase: 'push', endedAt, prUrl });
    getDb()
      .prepare(
        `UPDATE finalize_runs SET pushed_automation_level = 'merge', project_id = ? WHERE id = ?`,
      )
      .run(project, runId);
    return { sessionId, prUrl };
  }
  /** A GitHub that answers each call with the next response. */
  function github(...responses: Array<Response | Error | Promise<Response>>) {
    let i = 0;
    return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      const r = responses[Math.min(i++, responses.length - 1)];
      if (r instanceof Error) throw r;
      return r;
    });
  }
  const check = (sessionId: string, fetchImpl: unknown, now?: number, token = 'tok') =>
    startShipStateGithubCheck(getDb(), getStmts(), sessionId, {
      resolveToken: async () => token,
      fetchImpl: fetchImpl as typeof fetch,
      ...(now !== undefined ? { now } : {}),
    });
  const merge = (sessionId: string, githubFollowed = true) =>
    buildFinalizeShipState(getDb(), getStmts(), sessionId, { githubFollowed }).run?.prMerge;
  const setEnded = (sessionId: string, endedAt: number) =>
    getDb()
      .prepare('UPDATE finalize_runs SET ended_at = ? WHERE session_id = ?')
      .run(endedAt, sessionId);

  beforeEach(() => __testResetGithubPrState());

  it('reads the PR by number and reports it open', async () => {
    const { sessionId } = ghRun(101);
    const fetchImpl = github(Response.json({ number: 101, state: 'open', merged: false }));
    await check(sessionId, fetchImpl);
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://api.github.com/repos/o/r/pulls/101');
    expect(merge(sessionId)).toEqual({ state: 'open', number: 101, at: null, refusal: null });
  });

  it('is pending, not unknown, while the first check has not answered, then reports the merge', async () => {
    const { sessionId } = ghRun(102);
    let answer!: (r: Response) => void;
    const slow = new Promise<Response>((resolve) => (answer = resolve));
    const running = check(sessionId, github(slow));
    // The route answers now; GitHub has not replied yet.
    expect(merge(sessionId)).toMatchObject({ state: 'pending', number: 102 });
    answer(Response.json({ state: 'closed', merged: true, merged_at: '2026-12-04T10:00:00Z' }));
    await running;
    expect(merge(sessionId)).toMatchObject({
      state: 'merged',
      at: Date.parse('2026-12-04T10:00:00Z'),
    });
  });

  it('stays pending through a transient failure and retries after a short wait', async () => {
    const { sessionId } = ghRun(103);
    const now = Date.now();
    const fetchImpl = github(
      new Error('socket hang up'),
      new Response('', { status: 502 }),
      Response.json({ state: 'open', merged: false }),
    );
    await check(sessionId, fetchImpl, now);
    expect(merge(sessionId)?.state).toBe('pending');
    await check(sessionId, fetchImpl, now + 1_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await check(sessionId, fetchImpl, now + 31_000);
    expect(merge(sessionId)?.state).toBe('pending');
    await check(sessionId, fetchImpl, now + 62_000);
    expect(merge(sessionId)?.state).toBe('open');
  });

  it('reports a PR closed on github.com without merging, and follows a reopen to its merge', async () => {
    const { sessionId } = ghRun(104);
    const now = Date.now();
    const fetchImpl = github(
      Response.json({ state: 'closed', merged: false, closed_at: '2026-12-04T11:00:00Z' }),
      Response.json({ state: 'open', merged: false }),
      Response.json({ state: 'closed', merged: true, merged_at: '2026-12-04T12:00:00Z' }),
    );
    await check(sessionId, fetchImpl, now);
    expect(merge(sessionId)).toMatchObject({
      state: 'closed',
      at: Date.parse('2026-12-04T11:00:00Z'),
    });
    // Still throttled like any other answer.
    await check(sessionId, fetchImpl, now + 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await check(sessionId, fetchImpl, now + 3 * 60_000);
    expect(merge(sessionId)?.state).toBe('open');
    await check(sessionId, fetchImpl, now + 6 * 60_000);
    expect(merge(sessionId)).toMatchObject({
      state: 'merged',
      at: Date.parse('2026-12-04T12:00:00Z'),
    });
    await check(sessionId, fetchImpl, now + 20 * 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('records a merge done on github.com so it survives, and stops asking', async () => {
    const { sessionId, prUrl } = ghRun(105);
    const now = Date.now();
    const fetchImpl = github(
      Response.json({ state: 'closed', merged: true, merged_at: '2026-12-04T10:00:00Z' }),
    );
    await check(sessionId, fetchImpl, now);
    __testResetGithubPrState();
    expect(merge(sessionId)).toMatchObject({ state: 'merged' });
    expect(githubPrObservation(project, prUrl)).toBeNull();
    await check(sessionId, fetchImpl, now + 10 * 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('is unknown when the Hub cannot read the PR, has no token, or does not follow it', async () => {
    const refused = ghRun(106);
    await check(refused.sessionId, github(new Response('', { status: 404 })));
    expect(merge(refused.sessionId)?.state).toBe('unknown');
    const noToken = ghRun(107);
    const fetchImpl = github(Response.json({ state: 'open' }));
    await check(noToken.sessionId, fetchImpl, undefined, '');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(merge(noToken.sessionId)?.state).toBe('unknown');
    const notFollowed = ghRun(108);
    expect(merge(notFollowed.sessionId, false)?.state).toBe('unknown');
    const old = ghRun(109, Date.now() - 2 * 24 * 60 * 60_000);
    const none = github(Response.json({ state: 'open' }));
    await check(old.sessionId, none);
    expect(none).not.toHaveBeenCalled();
    expect(merge(old.sessionId)?.state).toBe('unknown');
  });

  it('turns an open PR unknown once following ends, but keeps a closed one closed', async () => {
    const open = ghRun(112);
    await check(open.sessionId, github(Response.json({ state: 'open' })));
    expect(merge(open.sessionId)?.state).toBe('open');
    // The watch window passes with the last answer still open.
    setEnded(open.sessionId, Date.now() - GITHUB_MERGE_WATCH_MS - 1_000);
    expect(merge(open.sessionId)?.state).toBe('unknown');
    // The project stops being followed (no GitHub repo any more).
    const unfollowed = ghRun(113);
    await check(unfollowed.sessionId, github(Response.json({ state: 'open' })));
    expect(merge(unfollowed.sessionId, false)?.state).toBe('unknown');

    const closed = ghRun(114);
    await check(closed.sessionId, github(Response.json({ state: 'closed', merged: false })));
    setEnded(closed.sessionId, Date.now() - GITHUB_MERGE_WATCH_MS - 1_000);
    expect(merge(closed.sessionId)?.state).toBe('closed');
  });

  it('checks once at a time and at most every two minutes after an answer', async () => {
    const { sessionId } = ghRun(110);
    const now = Date.now();
    const fetchImpl = github(Response.json({ state: 'open' }), Response.json({ state: 'open' }));
    await Promise.all([check(sessionId, fetchImpl, now), check(sessionId, fetchImpl, now)]);
    await check(sessionId, fetchImpl, now + 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await check(sessionId, fetchImpl, now + 121_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('a recorded Hub merge needs no GitHub check', async () => {
    const { sessionId, prUrl } = ghRun(111);
    recordGithubPrMerge({ projectId: project, prUrl, mergedAt: 7_000 });
    const fetchImpl = github(Response.json({ state: 'open' }));
    await check(sessionId, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(merge(sessionId)).toMatchObject({ state: 'merged', at: 7_000 });
  });
});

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

  it('offers the engines that can start on the machine for a review whose engine could not', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'failed', {
      phase: 'review',
      endedAt: 2_000,
      failureReason: 'review_failed',
    });
    getDb()
      .prepare(
        `UPDATE finalize_runs SET runner_machine_id = 'mac-1', runner_machine_name = 'Ryans-MBP',
           phase_detail = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify({
          kind: 'review_engine_unavailable',
          machine: 'Ryans-MBP',
          engine: 'codex-cli',
          failure: 'not_signed_in',
          usableEngines: ['claude-code'],
          ref: null,
        }),
        runId,
      );
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.run.reviewEngine).toEqual({
      machine: 'Ryans-MBP',
      engine: 'codex-cli',
      failure: 'not_signed_in',
      engineChoices: ['claude-code'],
      message:
        'Codex is not signed in on Ryans-MBP. Sign in to the Codex CLI on that computer, or run Finalize again with another review engine.',
    });
    expect(res.body.run.phaseDetail).toBe(res.body.run.reviewEngine.message);
  });

  it('has no engine offer on a run that failed another way', async () => {
    const sessionId = seedSession();
    seedRun(sessionId, 'failed', { phase: 'tasks', endedAt: 2_000, failureReason: 'tasks_failed' });
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.run.reviewEngine).toBeNull();
  });

  it('returns an empty state for a session with no runs', async () => {
    const sessionId = seedSession();
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(res.body).toEqual({
      run: null,
      jobs: [],
      failures: [],
      findings: [],
      onDemandReview: null,
    });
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

  it('reports a disputed QA result as the failure, since no finding carries it', async () => {
    const sessionId = seedSession();
    seedRun(sessionId, 'disputed', { endedAt: 5_000, failureReason: 'qa_disputed' });
    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(res.body.failures).toEqual([
      expect.objectContaining({ jobId: null, message: 'qa_disputed' }),
    ]);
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

describe('lint and typecheck failures', () => {
  it('reports located lint and typecheck errors beside failed tests, and keeps the job summary when nothing was parsed', async () => {
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'running');
    seedJob(runId, 'lint', '', 'failed');
    seedJob(runId, 'build', '', 'failed');
    seedJob(runId, 'unit-tests', '', 'failed');
    seedJob(runId, 'other', '', 'failed');
    seedStep(runId, 1, 'npm run lint', 'failed', 'lint', '', 1);
    seedStep(runId, 3, 'npm run typecheck', 'failed', 'build', '', 2);
    seedStep(runId, 4, 'vitest', 'failed', 'unit-tests', '', 1);
    seedStep(runId, 5, 'deploy', 'failed', 'other', '', 1);
    recordLogFailures(getDb(), runId, {
      jobId: 'lint',
      matrixKey: '',
      stepIndex: 1,
      truncated: false,
      failures: [
        {
          kind: 'lint',
          file: 'server/a.ts',
          line: 12,
          column: 7,
          message: "'x' is defined but never used (no-unused-vars)",
        },
        ...Array.from({ length: LOG_FAILURES_PER_JOB_MAX }, (_, i) => ({
          kind: 'lint' as const,
          file: 'server/b.ts',
          line: i + 1,
          column: 1,
          message: 'm',
        })),
      ],
    });
    recordLogFailures(getDb(), runId, {
      jobId: 'build',
      matrixKey: '',
      stepIndex: 3,
      truncated: false,
      failures: [
        {
          kind: 'typecheck',
          file: 'client/src/App.tsx',
          line: 4,
          column: 2,
          message: "TS2304: Cannot find name 'y'.",
        },
        {
          kind: 'typecheck',
          file: null,
          line: null,
          column: null,
          message: "/opt/x.ts:1:1: TS2304: Cannot find name 'z'.",
        },
      ],
    });
    recordFailedTests(getDb(), runId, {
      jobId: 'unit-tests',
      matrixKey: '',
      tests: [{ name: 'adds', file: 'src/a.test.ts', line: 3, column: null, message: 'nope' }],
    });
    recordLogFailures(getDb(), runId, {
      jobId: 'other',
      matrixKey: '',
      stepIndex: 5,
      truncated: false,
      failures: [],
    });

    const res = await request.get(`/api/sessions/${sessionId}/finalize-ship-state`).expect(200);
    expect(FinalizeShipStateResponseSchema.safeParse(res.body).success).toBe(true);
    const failures = res.body.failures as Array<Record<string, unknown>>;
    const byJob = (job: string) => failures.filter((f) => f.jobId === job);

    expect(byJob('lint')).toHaveLength(LOG_FAILURES_PER_JOB_MAX);
    expect(byJob('lint')[0]).toEqual({
      jobId: 'lint',
      matrixKey: '',
      kind: 'lint',
      message: "'x' is defined but never used (no-unused-vars)",
      stepIndex: 1,
      testName: null,
      path: 'server/a.ts',
      line: 12,
      column: 7,
    });
    expect(byJob('build')).toEqual([
      expect.objectContaining({
        kind: 'typecheck',
        path: 'client/src/App.tsx',
        line: 4,
        column: 2,
        stepIndex: 3,
        message: "TS2304: Cannot find name 'y'.",
      }),
      expect.objectContaining({ kind: 'typecheck', path: null, line: null, column: null }),
    ]);
    expect(byJob('unit-tests')).toEqual([
      expect.objectContaining({ kind: 'test', testName: 'adds', path: 'src/a.test.ts' }),
    ]);
    // Nothing parsed: the job-level failure stays.
    expect(byJob('other')).toEqual([
      expect.objectContaining({
        kind: 'other',
        path: null,
        message: 'other: deploy failed with exit code 1',
      }),
    ]);

    const jobs = res.body.jobs as Array<{ jobId: string; failuresCapped: boolean }>;
    expect(Object.fromEntries(jobs.map((j) => [j.jobId, j.failuresCapped]))).toEqual({
      lint: true,
      build: false,
      'unit-tests': false,
      other: false,
    });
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

describe('machine runs of desktop-run sessions', () => {
  it('names the machine and reports a hand-off only while one is running', async () => {
    const { claimDesktopHandoff, releaseDesktopHandoff } =
      await import('../desktop-runner/session-runner.js');
    const sessionId = seedSession();
    const runId = seedRun(sessionId, 'ready_to_push', { phase: null });
    getDb()
      .prepare(
        `UPDATE finalize_runs SET runner_machine_id = 'machine-1', runner_machine_name = 'Ana Mac'
           WHERE id = ?`,
      )
      .run(runId);
    const shipRun = () => buildFinalizeShipState(getDb(), getStmts(), sessionId).run;

    // Stopped at approval, or a hand-off that failed: nothing is running.
    expect(shipRun()).toMatchObject({ ranOn: 'Ana Mac', handingOff: false });
    claimDesktopHandoff(sessionId);
    try {
      expect(shipRun()).toMatchObject({ ranOn: 'Ana Mac', handingOff: true });
    } finally {
      releaseDesktopHandoff(sessionId);
    }
    expect(shipRun()?.handingOff).toBe(false);
  });

  it('reports a Hub run as ranOn null, never handing off', () => {
    const sessionId = seedSession();
    seedRun(sessionId, 'ready_to_push', { phase: null });
    expect(buildFinalizeShipState(getDb(), getStmts(), sessionId).run).toMatchObject({
      ranOn: null,
      handingOff: false,
    });
  });
});

describe('finalize-ship-state diff-only review', () => {
  it('reports a run whose latest review read only the diff, and null when it read the worktree', async () => {
    const diffOnlySession = seedSession();
    const runId = seedRun(diffOnlySession, 'ready_to_push');
    getStmts().updateFinalizeRunReviewerDiffOnly.run('reads_failed', runId);
    expect((await shipRun(diffOnlySession)).reviewerDiffOnly).toBe('reads_failed');

    const readSession = seedSession();
    seedRun(readSession, 'ready_to_push');
    expect((await shipRun(readSession)).reviewerDiffOnly).toBeNull();
  });
});
