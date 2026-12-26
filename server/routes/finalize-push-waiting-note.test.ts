import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import path from 'path';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import type { MessageRow, RouteDeps, Stmts } from '../types.js';

// A person's push through Finalize says on the session timeline what happens
// to the PR next: it waits for a person, or (for a "push anyway" to a PR with
// Auto Merge intent) automation merges it once the PR's checks pass.

const runFinalizePush = vi.fn();
vi.mock('../finalize/push-run.js', () => ({
  runFinalizePush: (args: unknown) => runFinalizePush(args),
  runSessionPushToGithub: vi.fn(),
  isFinalizeRunPushInProgress: () => false,
}));
vi.mock('../finalize/resolve-base-branch.js', async (importActual) => ({
  ...(await importActual<object>()),
  resolveFinalizeBaseBranchForCard: async () => 'main',
}));
vi.mock('../session-ownership.js', () => ({
  userCanReadSession: () => true,
  userOwnsSession: () => true,
}));

import { initDb, getDb, getStmts } from '../db.js';
import createFinalizeRoutes from './finalize.js';
import { stampPushedAutomationLevel } from '../finalize/pr-merge-intent.js';
import { setFinalizeAutomationRouteDeps } from '../finalize/automation-runner.js';
import { lockSessionAfterFinalizePush } from '../finalize/post-push-session-lock.js';

const PROJECT = { id: 'p-push-note', gitHost: 'agenthub' };
const PERSON_PUSH =
  'Pushed by hand, so nothing merges it automatically. The PR waits for someone to merge it. ' +
  'Or turn on auto-merge on the PR page to have it merge by itself.';
const CHECKS_PENDING = "Pushed. Auto-merge is waiting for the PR's checks to pass, then it merges.";

let stmts: Stmts;
let prNumber = 0;
let prUrl = '';
let pushedHead = '';
const merge = vi.fn();

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-push-note-')));
  stmts = getStmts() as Stmts;
});

beforeEach(() => {
  prNumber += 1;
  prUrl = `/projects/${PROJECT.id}/pulls/${prNumber}`;
  runFinalizePush.mockReset();
  merge.mockReset();
  merge.mockImplementation(
    async (args: { landGuard?: (l: { headSha: string }) => string | null }) => {
      const error = args.landGuard?.({ headSha: pushedHead }) ?? null;
      return error ? { ok: false, status: 409, error } : { ok: true, mergedSha: 'f'.repeat(40) };
    },
  );
  setFinalizeAutomationRouteDeps(routeDeps());
});

function makeSession(level: string): string {
  const id = randomUUID();
  stmts.createSession.run(id, 'dev', 'session', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionFinalizeAutomation.run(level, id);
  stmts.updateSessionWorktreePath.run('/tmp/wt', `session-${id}`, id);
  return id;
}

function makeRun(sessionId: string, status: string): string {
  const id = randomUUID();
  stmts.insertFinalizeRun.run(
    id,
    'card-1',
    sessionId,
    PROJECT.id,
    `feat/${prNumber}`,
    randomUUID().replace(/-/g, ''),
    randomUUID(),
    status,
    null,
    'ui_button',
    '/tmp/wt',
    'user-1',
    'Dev',
    'dev@example.com',
    null,
    Date.now(),
    'full',
  );
  return id;
}

/** An earlier Auto Merge push opened the PR. */
function mergeLevelPushOpenedPr(): string {
  const origin = makeSession('merge');
  const runId = makeRun(origin, 'ready_to_push');
  stmts.updateFinalizeRunPrUrl.run(prUrl, runId);
  stmts.markFinalizeRunPushed.run(runId);
  stampPushedAutomationLevel(stmts, runId, stmts.getSession.get(origin) as never);
  return origin;
}

/** The person's push: the real push step records the run as pushed to the PR. */
function personPushes(sessionId: string, runId: string): void {
  runFinalizePush.mockImplementation(async (args: { standsInForAutomation?: boolean }) => {
    pushedHead = (stmts.getFinalizeRun.get(runId) as { head_sha: string }).head_sha;
    stmts.setFinalizeRunPushedHeadSha.run(pushedHead, runId);
    stmts.updateFinalizeRunPrUrl.run(prUrl, runId);
    stmts.markFinalizeRunPushed.run(runId);
    stampPushedAutomationLevel(
      stmts,
      runId,
      stmts.getSession.get(sessionId) as never,
      args.standsInForAutomation === true,
    );
    lockSessionAfterFinalizePush(stmts, sessionId);
    return { ok: true, prUrl };
  });
}

function routeDeps(): RouteDeps {
  return {
    stmts: { ...stmts, getKanbanCard: { get: () => ({ id: 'card-1', session_id: null }) } },
    findProject: () => PROJECT,
    findAgent: () => undefined,
    nativePr: { merge },
    broadcast: vi.fn(),
    config: {},
  } as unknown as RouteDeps;
}

function app() {
  const a = express();
  a.use(express.json());
  a.use(createFinalizeRoutes(routeDeps()));
  return a;
}

function notes(sessionId: string): string[] {
  return (stmts.getMessages.all(sessionId) as MessageRow[])
    .filter((m) => m.role === 'system' && (m.metadata ?? '').includes('pr_awaiting_merge'))
    .map((m) => m.content);
}

describe('POST /api/projects/:projectId/finalize/:runId/push waiting note', () => {
  it('a Manual session: the PR waits for a person', async () => {
    const s = makeSession('manual');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);

    await supertest(app()).post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`).send({});

    expect(notes(s)).toEqual([PERSON_PUSH]);
  });

  it('a Manual session pushing to a PR with Auto Merge intent still waits', async () => {
    const origin = mergeLevelPushOpenedPr();
    const s = makeSession('manual');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);

    await supertest(app()).post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`).send({});

    expect(notes(s)).toEqual([PERSON_PUSH]);
    expect(notes(origin)).toEqual([PERSON_PUSH]);
    expect(merge).not.toHaveBeenCalled();
  });

  it('a push anyway to a PR with Auto Merge intent says it merges once checks pass', async () => {
    const origin = mergeLevelPushOpenedPr();
    const s = makeSession('manual');
    const runId = makeRun(s, 'failed');
    personPushes(s, runId);

    await supertest(app())
      .post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`)
      .send({ force: true });

    expect(notes(s)).toEqual([CHECKS_PENDING]);
    expect(notes(origin)).toEqual([CHECKS_PENDING]);
  });

  it('a push anyway with no Auto Merge intent waits for a person', async () => {
    const s = makeSession('manual');
    const runId = makeRun(s, 'failed');
    personPushes(s, runId);

    await supertest(app())
      .post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`)
      .send({ force: true });

    expect(notes(s)).toEqual([PERSON_PUSH]);
  });
});

describe("a person's push in a session that pushes by itself", () => {
  async function pushVia(route: 'run' | 'session', s: string, runId: string) {
    const res = await supertest(app())
      .post(
        route === 'run'
          ? `/api/projects/${PROJECT.id}/finalize/${runId}/push`
          : `/api/projects/${PROJECT.id}/sessions/${s}/push-to-github`,
      )
      .send({});
    expect(res.status).toBe(200);
  }

  it('an Auto Merge session: the push is recorded and the PR merges', async () => {
    const s = makeSession('merge');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);

    await pushVia('run', s, runId);

    await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(1));
    await expect(merge.mock.results[0].value).resolves.toMatchObject({ ok: true });
    expect(stmts.getFinalizeRun.get(runId)).toMatchObject({
      pushed_automation_level: 'merge',
      pushed_by_automation: 1,
      pushed_head_sha: pushedHead,
    });
    expect(notes(s)).toEqual([]);
  });

  it('Push at session level behaves the same', async () => {
    const s = makeSession('merge');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);
    await pushVia('session', s, runId);
    await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(1));
  });

  it('a Build and Push session waits for a person', async () => {
    const s = makeSession('push');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);
    await pushVia('run', s, runId);
    await vi.waitFor(() => expect(notes(s)).toEqual([PERSON_PUSH]));
    expect(merge).not.toHaveBeenCalled();
  });

  it('does not merge after an errored turn', async () => {
    const s = makeSession('merge');
    const runId = makeRun(s, 'ready_to_push');
    stmts.updateSessionLastTurnError.run('API Error: socket closed', s);
    personPushes(s, runId);
    await pushVia('run', s, runId);
    await vi.waitFor(() => expect(notes(s)[0]).toMatch(/last turn ended in an error/));
    expect(merge).not.toHaveBeenCalled();
  });

  it('a refused merge says why, what to fix first and how to turn auto-merge on', async () => {
    const s = makeSession('merge');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);
    merge.mockResolvedValue({ ok: false, status: 409, error: 'merge conflict with main' });
    await pushVia('run', s, runId);
    await vi.waitFor(() => expect(notes(s)).toHaveLength(1));
    expect(notes(s)[0]).toContain("didn't go through (merge conflict with main), so the PR waits");
    expect(notes(s)[0]).toMatch(/fix that first\. Then merge it or turn on auto-merge/);
  });

  it('a flake-gated run is pushed but not merged', async () => {
    const s = makeSession('merge');
    const runId = makeRun(s, 'ready_to_push');
    getDb()
      .prepare('UPDATE finalize_runs SET flake_recovered_jobs = ? WHERE id = ?')
      .run('not json', runId);
    personPushes(s, runId);
    await pushVia('run', s, runId);
    expect(notes(s)).toEqual([PERSON_PUSH]);
    expect(merge).not.toHaveBeenCalled();
    expect(stmts.getFinalizeRun.get(runId)).toMatchObject({ pushed_by_automation: 0 });
  });
});

describe('push anyway is limited to Build (manual) sessions', () => {
  it.each(['review', 'push', 'merge'])(
    'refuses a forced run push in a %s session before Finalize passed',
    async (level) => {
      const s = makeSession(level);
      const runId = makeRun(s, 'failed');

      const res = await supertest(app())
        .post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`)
        .send({ force: true });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('finalize_required');
      expect(runFinalizePush).not.toHaveBeenCalled();
    },
  );

  it('pushes a passed run in an automated session without honoring force', async () => {
    const s = makeSession('review');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);

    const res = await supertest(app())
      .post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`)
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(runFinalizePush).toHaveBeenCalledOnce();
    // force would skip the HEAD freshness and review gates for a commit made after the pass.
    expect(runFinalizePush.mock.calls[0][0]).not.toMatchObject({ force: true });
  });

  it('honors force in a Build session', async () => {
    const s = makeSession('manual');
    const runId = makeRun(s, 'ready_to_push');
    personPushes(s, runId);

    await supertest(app())
      .post(`/api/projects/${PROJECT.id}/finalize/${runId}/push`)
      .send({ force: true });

    expect(runFinalizePush.mock.calls[0][0]).toMatchObject({ force: true });
  });

  it('refuses a forced session push in an automated session with no run', async () => {
    const s = makeSession('merge');

    const res = await supertest(app())
      .post(`/api/projects/${PROJECT.id}/sessions/${s}/push-to-github`)
      .send({ force: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('finalize_required');
  });
});
