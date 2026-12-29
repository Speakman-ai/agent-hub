/** The QA history: families, paging, filters, rounds of old runs, access and links. */
import '../test/setup.js';
import { randomUUID } from 'crypto';
import express from 'express';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authMiddleware } from '../auth.js';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { saveFinalizeQaRound } from '../finalize/qa-history.js';
import { loadFinalizeQaProgress } from '../finalize/qa-progress.js';
import { openVideoTestDb, PROJECT } from '../qa-run-video.testkit.js';
import {
  addQaCase,
  approveQaPlan,
  completeQaRunIfCovered,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import type { QaPlanKind } from '../qa-schema.js';
import type { FinalizeRunRow, Project, RouteDeps } from '../types.js';
import { QaHistoryEntrySchema, QaReportSchema } from './qa-history.openapi.js';
import createQaHistoryRoutes from './qa-history.js';
import createQaRunVideoRoutes from './qa-run-video.js';

const SECRET = 's'.repeat(64);
const users = vi.hoisted(() => ({
  all: Object.fromEntries(
    ['ann', 'bob', 'boss'].map((id) => [id, { id, username: id, credential_version: 0 }]),
  ) as Record<string, object>,
}));
vi.mock('../auth-store.js', async (original) => ({
  ...(await original<object>()),
  getAuthRecord: () => ({ username: 'ann', passwordHash: 'x', jwtSecret: SECRET, role: 'Owner' }),
}));
vi.mock('../users-store.js', async (original) => ({
  ...(await original<object>()),
  getUserById: (id: string) => users.all[id] ?? null,
  getUserByUsername: (name: string) => users.all[name] ?? null,
}));
vi.mock('../orgs.js', async (original) => ({
  ...(await original<object>()),
  getActiveOrgId: () => 'org',
}));
vi.mock('../memberships-store.js', async (original) => ({
  ...(await original<object>()),
  getMembershipRole: (user: string) => (user === 'boss' ? 'Admin' : 'User'),
}));

const { signJwt } = await import('../jwt.js');
const config = openVideoTestDb();
const broadcast = vi.fn();
const deps = {
  broadcast,
  findProject: (id: string) => (['proj', 'other'].includes(id) ? ({ id } as Project) : null),
  config,
} as unknown as RouteDeps;
const app = supertest(
  express().use(
    express.json(),
    authMiddleware,
    createQaHistoryRoutes(deps),
    createQaRunVideoRoutes(deps),
  ),
);
const get = (path: string, user = 'ann', project = PROJECT) =>
  app.get(`/api/projects/${project}/qa/${path}`).set('Authorization', auth(user));
const auth = (user: string) => `Bearer ${signJwt(user, SECRET, { claims: { uid: user } })}`;
const mark = (id: string, body: object = {}, user = 'ann') =>
  app
    .put(`/api/projects/${PROJECT}/qa/history/${id}/missed`)
    .set('Authorization', auth(user))
    .send(body);
const unmark = (id: string, user = 'ann') =>
  app.delete(`/api/projects/${PROJECT}/qa/history/${id}/missed`).set('Authorization', auth(user));
const list = async (query = '', user = 'ann') => (await get(`history?${query}`, user)).body;
const names = (page: { entries: Array<{ name: string }> }) => page.entries.map((e) => e.name);

const SHA = 'a'.repeat(40);
let clock = 1_700_000_000_000;

function session(owner: string | null, name = 'Session'): string {
  const id = randomUUID();
  getStmts().createSession.run(id, 'dev', name, 'claude-code', 'sonnet', 0, 0, 1);
  getDb().prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(owner, id);
  return id;
}

function finalizeRun(
  opts: {
    name?: string;
    owner?: string;
    startedBy?: string;
    sessionId?: string;
    retryOf?: string;
    status?: string;
    outcome?: object | null;
    project?: string;
  } = {},
) {
  const id = randomUUID();
  const at = (clock += 60_000);
  const owner = opts.owner ?? 'ann';
  const sessionId = opts.sessionId ?? session(owner, opts.name ?? 'Session');
  const status = opts.status ?? 'pushed';
  getStmts().insertFinalizeRun.run(
    ...([id, '', sessionId, opts.project ?? PROJECT, `branch-${sessionId}`, SHA, id] as const),
    ...([status, 'qa', 'ui_button', null, opts.startedBy ?? owner] as const),
    ...(['n', 'e', opts.retryOf ?? null, at, 'full'] as const),
  );
  if (status !== 'running') {
    getDb()
      .prepare('UPDATE finalize_runs SET ended_at = ? WHERE id = ?')
      .run(at + 1000, id);
  }
  if (opts.outcome !== null) setOutcome(id, { recordedAt: at + 500, ...opts.outcome });
  return { id, sessionId, at };
}

function setOutcome(runId: string, over: object) {
  const outcome = {
    status: 'passed',
    mode: 'advisory',
    headSha: SHA,
    testedHeadSha: SHA,
    testedBaseSha: null,
    reasonCode: null,
    reason: null,
    planId: null,
    qaRunId: null,
    environmentId: null,
    round: 1,
    ...over,
  };
  getDb()
    .prepare('UPDATE finalize_runs SET qa_outcome = ? WHERE id = ?')
    .run(JSON.stringify(outcome), runId);
}

function plan(kind: QaPlanKind = 'finalize', familyRunId?: string) {
  const id = randomUUID();
  getStmts().insertQaPlan.run(id, PROJECT, kind, 'Finalize QA: P', '', null, null);
  const cases = ['One', 'Two'].map((title) => addQaCase(id, { title, steps: 's', expected: 'e' }));
  approveQaPlan(id);
  if (familyRunId) {
    getDb()
      .prepare(
        `INSERT INTO finalize_qa_plans (family_run_id, project_id, status, source, plan_id, head_sha)
         VALUES (?, ?, 'plan', 'agent', ?, ?)`,
      )
      .run(familyRunId, PROJECT, id, SHA);
  }
  return { id, cases };
}

/** One environment with a QA run in it, whose cases get these verdicts. */
function tested(
  run: { id: string; at: number },
  p: ReturnType<typeof plan>,
  verdicts: Array<'pass' | 'fail'>,
  attempt = 1,
) {
  const env = randomUUID();
  const store = createQaEnvironmentStore(getDb());
  const at = run.at + attempt * 100;
  store.insert({
    ...{ id: env, runId: run.id, sessionId: null, projectId: PROJECT, orgId: 'org' },
    ...{ headSha: SHA, attempt, source: 'preview', runnerKind: 'local', runnerRef: env },
    ...{ waitingReason: null, createdAt: at, deadlineAt: at + 1000 },
  });
  store.appendLog(env, ['==> Start', 'Listening']);
  store.markReady(env, { host: '127.0.0.1', port: 9 }, at + 10);
  store.end({ id: env, status: 'stopped', detail: null, reason: 'qa_finished', now: at + 50 });
  const { run: qaRun } = startQaRun(p.id);
  const qaSession = session('ann', 'QA');
  getStmts().setQaRunSession.run(qaSession, qaRun.id);
  getStmts().setQaRunFinalizeEnvironment.run(env, SHA, qaRun.id);
  markQaRunRunning(qaRun.id);
  verdicts.forEach((verdict, i) =>
    recordQaResult(qaRun.id, p.cases[i]!.id, { verdict, actual: `saw ${verdict}` }),
  );
  completeQaRunIfCovered(qaRun.id);
  return { env, qaRunId: qaRun.id, qaSession };
}

beforeEach(() => {
  getDb().pragma('foreign_keys = OFF');
  for (const table of [
    'finalize_runs',
    'finalize_qa_rounds',
    'finalize_qa_misses',
    'pull_requests',
  ]) {
    getDb().exec(`DELETE FROM ${table}`);
  }
});

describe('GET /qa/history', () => {
  it('has one entry per change, with the result of its newest retry', async () => {
    const first = finalizeRun({
      name: 'Card order',
      status: 'infra_error',
      outcome: { status: 'failed' },
    });
    const retry = finalizeRun({
      sessionId: first.sessionId,
      retryOf: first.id,
      outcome: {
        fixRounds: 2,
        cases: [{ result: 'passed' }, { result: 'flaky' }].map((c, i) => ({
          ...c,
          caseId: `${i}`,
        })),
      },
    });
    // A retry QA did not get to says nothing.
    finalizeRun({ sessionId: first.sessionId, retryOf: retry.id, outcome: null });
    const page = await list();
    expect(page).toMatchObject({ open: [], nextCursor: null });
    expect(page.entries).toHaveLength(1);
    expect(QaHistoryEntrySchema.strict().parse(page.entries[0])).toMatchObject({
      id: first.id,
      name: 'Card order',
      result: 'passed',
      headline: 'All 2 cases passed, 1 on the second try',
      casesPassed: 2,
      casesTotal: 2,
      fixRounds: 2,
      videoMs: null,
      session: { id: first.sessionId, agentId: 'dev' },
    });
  });

  it('pages without gaps or repeats, newest first', async () => {
    for (let i = 1; i <= 5; i++) finalizeRun({ name: `Change ${i}` });
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: any = await list(`limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...names(page));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([5, 4, 3, 2, 1].map((i) => `Change ${i}`));
  });

  it('filters by result, and leaves out what was not tested unless asked', async () => {
    finalizeRun({ name: 'ok' });
    finalizeRun({ name: 'bad', outcome: { status: 'failed' } });
    finalizeRun({ name: 'docs', outcome: { status: 'nothing_to_test', reason: 'Only docs.' } });
    finalizeRun({ name: 'none', outcome: { status: 'skipped', reason: 'No app.' } });
    finalizeRun({
      name: 'cut',
      status: 'failed',
      outcome: { status: 'not_verified', reasonCode: 'round_ended' },
    });
    expect(names(await list())).toEqual(['cut', 'bad', 'ok']);
    expect(names(await list('result=all'))).toHaveLength(5);
    expect(names(await list('result=failed'))).toEqual(['bad']);
    expect(names(await list('result=not_verified'))).toEqual([]);
    expect((await list('result=cancelled')).entries[0].headline).toBe('QA cancelled');
    expect((await list('result=nothing_to_test')).entries[0].reason).toBe('Only docs.');
    expect((await get('history?result=nope')).status).toBe(400);
  });

  it('searches the name of the change, literally', async () => {
    finalizeRun({ name: 'Add 100% coverage' });
    finalizeRun({ name: 'Add 100 rows' });
    expect(names(await list('q=ADD'))).toHaveLength(2);
    expect(names(await list(`q=${encodeURIComponent('100%')}`))).toEqual(['Add 100% coverage']);
  });

  it('puts runs that are going on top, apart from the rest', async () => {
    const run = finalizeRun({
      name: 'Now',
      status: 'running',
      outcome: { status: 'not_verified', reasonCode: 'in_progress' },
    });
    finalizeRun({ name: 'Done' });
    const page = await list();
    expect(page.open).toMatchObject([{ id: run.id, open: true, result: 'running' }]);
    expect(names(page)).toEqual(['Done']);
    expect((await list('result=passed')).open).toEqual([]);
  });

  it('names a change by its pull request once the session is gone, and links it', async () => {
    const run = finalizeRun({ name: 'Session name' });
    getDb()
      .prepare(
        `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch, head_sha,
           author, created_at, updated_at) VALUES ('pr', ?, 7, 'The PR', ?, 'main', ?, 'a', 1, 1)`,
      )
      .run(PROJECT, `branch-${run.sessionId}`, SHA);
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(run.sessionId);
    expect((await list()).entries[0]).toMatchObject({
      name: 'The PR',
      session: null,
      pullRequest: { url: '/projects/proj/pulls/7', number: 7 },
    });
  });

  it('keeps to its project', async () => {
    finalizeRun({ project: 'other' });
    expect((await list()).entries).toEqual([]);
    expect((await get('history', 'ann', 'nope')).status).toBe(404);
  });
});

describe('who sees an entry', () => {
  const seenBy = async (id: string) => {
    const seen = [];
    for (const user of ['ann', 'bob', 'boss']) {
      const listed = (await list('result=all', user)).entries.length === 1;
      expect((await get(`history/${id}`, user)).status).toBe(listed ? 200 : 404);
      if (listed) seen.push(user);
    }
    return seen;
  };

  it('the owner of the session and Admins', async () => {
    const run = finalizeRun({ owner: 'ann', startedBy: 'bob' });
    expect(await seenBy(run.id)).toEqual(['ann', 'boss']);
  });

  it('when the session is gone, who owns the QA session or started the run', async () => {
    const run = finalizeRun({ owner: 'bob', startedBy: 'bob' });
    const { qaRunId } = tested(run, plan('finalize', run.id), ['pass', 'pass']);
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(run.sessionId);
    expect(await seenBy(run.id)).toEqual(['ann', 'bob', 'boss']);
    // The evidence and the video follow the same rule.
    for (const path of ['evidence', 'video']) {
      expect((await get(`runs/${qaRunId}/${path}`, 'bob')).status).toBe(200);
    }
  });

  it('does not give evidence to anyone else', async () => {
    const run = finalizeRun();
    const { qaRunId, env } = tested(run, plan('finalize', run.id), ['pass', 'pass']);
    for (const path of [`runs/${qaRunId}/evidence`, `run-environments/${env}/log`]) {
      expect((await get(path)).status).toBe(200);
      expect((await get(path, 'bob')).status).toBe(404);
      expect((await get(path, 'ann', 'other')).status).toBe(404);
    }
    expect((await get(`runs/${qaRunId}/screenshots/x`, 'bob')).status).toBe(404);
  });
});

describe('GET /qa/history/:id', () => {
  it('rebuilds the rounds of a run from before they were kept, also without its session', async () => {
    const run = finalizeRun({ outcome: null });
    const p = plan('finalize', run.id);
    const failed = tested(run, p, ['pass', 'fail'], 1);
    const passed = tested(run, p, ['pass', 'pass'], 2);
    setOutcome(run.id, {
      planId: p.id,
      qaRunId: passed.qaRunId,
      environmentId: passed.env,
      round: 2,
      recordedAt: run.at + 900,
      cases: p.cases.map((c, i) => ({
        ...{ caseId: c.id, number: i + 1, title: c.title, result: 'passed', reasonCode: null },
        ...{ attempts: [{ qaRunId: passed.qaRunId, verdict: 'pass' }], dispute: null },
      })),
    });
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(run.sessionId);
    const { body } = await get(`history/${run.id}`);
    expect(body.rounds).toMatchObject([
      { progress: { round: 2, qaRunId: passed.qaRunId, outcome: { status: 'passed' } } },
      {
        progress: {
          round: 0,
          qaRunId: failed.qaRunId,
          outcome: {
            status: 'not_verified',
            cases: [{ result: 'passed' }, { result: 'not_verified', reasonCode: 'not_rechecked' }],
          },
          cases: [{ steps: 's', expected: 'e' }, { attempts: [{ verdict: 'fail' }] }],
        },
      },
    ]);
    const evidence = await get(`runs/${failed.qaRunId}/evidence`);
    expect(evidence.body.report.cases[1].attempts[0].actual).toBe('saw fail');
  });

  it('shows a kept round as it was, once', async () => {
    const run = finalizeRun({ outcome: null });
    const p = plan('finalize', run.id);
    const { env, qaRunId } = tested(run, p, ['fail', 'pass']);
    setOutcome(run.id, {
      status: 'failed',
      planId: p.id,
      qaRunId,
      environmentId: env,
      recordedAt: 5,
    });
    const row = getStmts().getFinalizeRun.get(run.id) as FinalizeRunRow;
    const progress = loadFinalizeQaProgress(currentDbHandle(), row)!;
    const followUp = { kind: 'fix', fixRound: 1, maxFixRounds: 3 } as const;
    saveFinalizeQaRound(currentDbHandle(), { ...progress, followUp });
    const { body } = await get(`history/${run.id}`);
    expect(body.rounds).toHaveLength(1);
    expect(body.rounds[0]).toMatchObject({ at: 5, progress: { followUp } });
    expect(getDb().prepare('SELECT change_name FROM finalize_qa_rounds').pluck().get()).toBe(
      'Session',
    );
  });
});

describe('GET /qa/history-link', () => {
  const link = async (query: string, user?: string) =>
    (await get(`history-link?${query}`, user)).body;

  it('finds the entry of a link in a pull request, also for a retry', async () => {
    const first = finalizeRun({ status: 'infra_error', outcome: { status: 'failed' } });
    const p = plan('finalize', first.id);
    const retry = finalizeRun({ sessionId: first.sessionId, retryOf: first.id });
    const { qaRunId } = tested(retry, p, ['pass', 'pass']);
    const entry = { kind: 'entry', id: first.id };
    expect(await link(`plan=${p.id}&run=${qaRunId}`)).toEqual(entry);
    expect(await link(`plan=${p.id}`)).toEqual(entry);
    expect(await link(`plan=${p.id}&run=${qaRunId}`, 'bob')).toEqual({ kind: 'not_found' });
  });

  it('tells a removed plan from one that never was', async () => {
    expect(await link(`plan=${plan('manual').id}&run=x`)).toEqual({ kind: 'removed_plan' });
    expect(await link('plan=nope')).toEqual({ kind: 'not_found' });
  });
});

describe('GET /qa/report', () => {
  const report = async (query = '', user = 'boss') => (await get(`report?${query}`, user)).body;
  const lately = (outcome: object = {}, name = 'Change', owner = 'ann') => {
    clock = Date.now() - 10 * 60_000;
    return finalizeRun({ name, owner, outcome });
  };
  const fault = { status: 'not_verified', reasonCode: 'error', reason: 'x' };

  it('counts what the list shows, and each number opens its changes', async () => {
    lately({}, 'ok');
    lately(fault, 'broken');
    lately({ status: 'not_verified', reasonCode: 'environment_lost' }, 'lost');
    lately({ status: 'nothing_to_test' }, 'docs');
    const body = await report();
    expect(QaReportSchema.strict().parse(body)).toMatchObject({
      ...{ days: 30, mode: 'off', partial: false },
      ...{ tested: 3, passed: 1, couldNotTest: 2, nothingToTest: 1, caught: 0 },
    });
    const open = async (group: string) =>
      names(await list(`result=all&days=30&group=${group}`, 'boss')).sort();
    expect(await open('tested')).toHaveLength(body.tested);
    expect(await open('could_not_test')).toEqual(['broken', 'lost']);
    expect(await open('could_not_test.qa_fault')).toEqual(['broken']);
    expect(await open('nothing_to_test')).toEqual(['docs']);
    expect(await open('caught')).toEqual([]);
    expect((await get('history?group=nope')).status).toBe(400);
  });

  it('follows a failed case over the rounds, with what QA saw', async () => {
    const run = lately({}, 'Order');
    const p = plan('finalize', run.id);
    const add = (round: number, head: string, result: 'failed' | 'passed', qaRunId: string) => {
      const recordedAt = run.at + round * 60_000;
      const outcome = {
        ...{ status: result, headSha: head, testedHeadSha: head, planId: p.id, qaRunId },
        ...{ round, recordedAt, fixRounds: round - 1 },
        cases: [
          {
            ...{ caseId: p.cases[0]!.id, number: 1, title: 'One', result, reasonCode: null },
            ...{ attempts: [{ qaRunId, verdict: 'fail' }], dispute: null },
          },
        ],
      };
      setOutcome(run.id, outcome);
      const row = getStmts().getFinalizeRun.get(run.id) as FinalizeRunRow;
      saveFinalizeQaRound(currentDbHandle(), loadFinalizeQaProgress(currentDbHandle(), row)!);
    };
    const { qaRunId } = tested(run, p, ['fail', 'pass']);
    add(1, 'b'.repeat(40), 'failed', qaRunId);
    expect(await report()).toMatchObject({ caught: 0, unsettled: 1, failed: 1 });
    // A new round is not hidden by what was remembered about the change.
    add(2, 'c'.repeat(40), 'passed', 'q2');
    expect(await report()).toMatchObject({
      ...{ caught: 1, caughtUnchecked: 1, unsettled: 0, passed: 1 },
      catches: [
        { entryId: run.id, change: 'Order', title: 'One', saw: 'saw fail', videoRunId: null },
      ],
    });
  });

  it('keeps to the period, and to what the reader may see', async () => {
    lately({}, 'mine', 'bob');
    lately({}, 'theirs');
    clock = Date.now() - 10 * 24 * 60 * 60_000;
    finalizeRun({ name: 'old' });
    expect(await report('days=7')).toMatchObject({ days: 7, tested: 2 });
    expect(await report('days=30')).toMatchObject({ tested: 3 });
    expect(await report('days=7', 'bob')).toMatchObject({ tested: 1, partial: true });
    expect((await get('report?days=0', 'boss')).status).toBe(400);
    expect((await get('report', 'boss', 'nope')).status).toBe(404);
  });

  it('is empty without runs', async () => {
    expect(await report()).toMatchObject({ tested: 0, catches: [], waited: { count: 0 } });
  });
});

describe('"QA missed this"', () => {
  it('stores who, when and why, counts it, and can be undone', async () => {
    clock = Date.now() - 60 * 60_000;
    const run = finalizeRun({ name: 'Sort' });
    broadcast.mockClear();
    const marked = await mark(run.id, { note: '  wrong order ' });
    expect(marked.body.missed).toEqual({ note: 'wrong order', by: 'ann', at: expect.any(Number) });
    expect(broadcast).toHaveBeenCalledWith({
      ...{ type: 'qa_update', action: 'miss_updated', projectId: PROJECT },
    });
    expect((await list()).entries[0].missed).toMatchObject({ note: 'wrong order' });
    expect((await get('report', 'boss')).body.missed).toBe(1);
    expect(names(await list('result=all&group=missed'))).toEqual(['Sort']);

    expect((await mark(run.id, {}, 'boss')).body.missed).toMatchObject({ note: '', by: 'boss' });
    expect((await unmark(run.id)).body.missed).toBeNull();
    expect((await get('report', 'boss')).body.missed).toBe(0);
  });

  it('is for people who may read the change', async () => {
    const run = finalizeRun();
    expect((await mark(run.id, {}, 'bob')).status).toBe(404);
    expect((await unmark(run.id, 'bob')).status).toBe(404);
    const agent = await mark(run.id).set('X-Agent-Hub-Session-Id', 's1');
    expect(agent.status).toBe(403);
    expect((await list()).entries[0].missed).toBeNull();
  });

  it('is not for a change QA is still at, or did not test', async () => {
    const going = finalizeRun({
      status: 'running',
      outcome: { status: 'not_verified', reasonCode: 'in_progress' },
    });
    const skipped = finalizeRun({ outcome: { status: 'skipped' } });
    expect((await mark(going.id)).status).toBe(409);
    expect((await mark(skipped.id)).status).toBe(409);
    const done = finalizeRun({ outcome: { status: 'nothing_to_test' } });
    expect((await mark(done.id)).status).toBe(200);
    expect((await mark(done.id, { note: 'x'.repeat(1001) })).status).toBe(400);
  });
});
