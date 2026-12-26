import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import path from 'path';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import type { FinalizeRunRow, MessageRow, RouteDeps, SessionRow, Stmts } from '../types.js';

// Regression for a stale PR that never merged on its own. An Auto Merge
// session pushed and opened a PR; main moved, so the merge was refused and
// auto-resolve started a "[Resolve PR #N]" session at "Build and Push". The
// post-push lock had already reset the original session to `manual`, so when
// the resolve session pushed a green head nothing remembered that the PR was
// meant to merge, and it sat approved and green until a person merged it.

const runFinalizePush = vi.fn();
vi.mock('./push-run.js', () => ({
  runFinalizePush: (args: unknown) => runFinalizePush(args),
  isFinalizeRunPushInProgress: () => false,
}));
vi.mock('./trigger-run.js', () => ({ startFinalizeRunBackground: vi.fn() }));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'card-1', epic_id: null } }),
}));
vi.mock('./resolve-base-branch.js', () => ({
  resolveFinalizeBaseBranchForCard: async () => 'main',
  resolveFinalizeGateBase: async () => 'main',
}));

import { initDb, getStmts, getDb } from '../db.js';
import {
  maybeAutoMergeAfterChecks,
  maybeAutoPushReadyFinalizeRun,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';
import { lockSessionAfterFinalizePush } from './post-push-session-lock.js';
import { readPrMergeIntent, stampPushedAutomationLevel } from './pr-merge-intent.js';

const PROJECT = { id: 'p-merge-intent', gitHost: 'agenthub', agents: [] };
// A fresh PR per test: intent is read from every pushed run for the PR url.
let PR_NUMBER = 0;
let PR_URL = '';
let BRANCH = '';

let stmts: Stmts;
let merge: ReturnType<typeof vi.fn>;
/** The PR branch tip on the hosted remote: what a merge would land. */
let prHeadSha = '';
type Guarded = { landGuard?: (land: { headSha: string }) => string | null };

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-merge-intent-')));
  stmts = getStmts() as Stmts;
});

function makeSession(level: string, name: string): string {
  const id = randomUUID();
  stmts.createSession.run(id, 'dev', name, 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionFinalizeAutomation.run(level, id);
  stmts.updateSessionWorktreePath.run(`/tmp/wt-${id}`, `session-${id}`, id);
  return id;
}

function session(id: string): SessionRow {
  return stmts.getSession.get(id) as SessionRow;
}

function makeRun(sessionId: string, status: string, startedAt = Date.now()): string {
  const id = randomUUID();
  stmts.insertFinalizeRun.run(
    id,
    'card-1',
    sessionId,
    PROJECT.id,
    BRANCH,
    randomUUID().replace(/-/g, ''),
    randomUUID(),
    status,
    null,
    'agent_block',
    `/tmp/wt-${sessionId}`,
    'user-1',
    'Dev',
    'dev@example.com',
    null,
    startedAt,
    'full',
  );
  return id;
}

/** The push step records the commit it publishes, then the remote's PR head moves. */
function publish(runId: string): void {
  const run = stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
  stmts.setFinalizeRunPushedHeadSha.run(run.head_sha, runId);
  prHeadSha = run.head_sha;
}

/** What the real push step persists: published head, PR url, pushed status, level stamp, lock. */
function recordPush(runId: string, sessionId: string): void {
  publish(runId);
  stmts.updateFinalizeRunPrUrl.run(PR_URL, runId);
  stmts.markFinalizeRunPushed.run(runId);
  stampPushedAutomationLevel(stmts, runId, session(sessionId));
  lockSessionAfterFinalizePush(stmts, sessionId);
}

/** The original session already pushed and its merge was refused (the PR went stale). */
function originPushed(level: string): string {
  const origin = makeSession(level, 'origin');
  recordPush(makeRun(origin, 'ready_to_push'), origin);
  expect(session(origin).finalize_automation).toBe('manual');
  return origin;
}

/** The resolve session auto-resolve starts: "Build and Push", pinned to the PR head. */
function resolveSessionReady(): { resolve: string; runId: string } {
  const resolve = makeSession('push', `[Resolve PR #${PR_NUMBER}] x`);
  stmts.setSessionResolvePrHeadBranch.run(BRANCH, resolve);
  return { resolve, runId: makeRun(resolve, 'ready_to_push') };
}

function wire(): void {
  merge = vi.fn(async (args: Guarded) => {
    const refused = args.landGuard?.({ headSha: prHeadSha });
    if (refused) return { ok: false as const, status: 409, error: refused };
    return { ok: true as const, mergedSha: 'f'.repeat(40) };
  });
  setFinalizeAutomationRouteDeps({
    stmts,
    nativePr: { merge },
    findAgent: () => ({ project: PROJECT, agent: { id: 'dev' } }),
    broadcast: vi.fn(),
    config: {},
    activeProcesses: new Map(),
  } as unknown as RouteDeps);
}

function systemNotes(sessionId: string): string[] {
  return (stmts.getMessages.all(sessionId) as MessageRow[])
    .filter((m) => m.role === 'system' && (m.metadata ?? '').includes('pr_awaiting_merge'))
    .map((m) => m.content);
}

beforeEach(() => {
  PR_NUMBER += 1;
  PR_URL = `/projects/${PROJECT.id}/pulls/${PR_NUMBER}`;
  BRANCH = `agent-hub/dev/session-origin-${PR_NUMBER}`;
  runFinalizePush.mockReset();
  wire();
});

describe('MergeIntentPreserved: auto-resolve keeps the merge intent of an Auto Merge PR', () => {
  it('merges the PR with no human once the resolve session pushes a green head', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, resolve);
      return { ok: true, prUrl: PR_URL };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId: resolve, runId });

    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    // Recorded on the pushed run, so boot can tell an automated push from a person's.
    expect(runFinalizePush).toHaveBeenCalledWith(expect.objectContaining({ automated: true }));
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledWith(
      expect.objectContaining({ number: PR_NUMBER, actor: 'finalize-automation' }),
    );
    expect(systemNotes(resolve)).toEqual([]);
  });

  it('does not merge when the resolve session turn errored during the push', async () => {
    const origin = originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, resolve);
      stmts.updateSessionLastTurnError.run('API Error: socket closed', resolve);
      return { ok: true, prUrl: PR_URL };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId: resolve, runId });

    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    expect(merge).not.toHaveBeenCalled();
    const note = expect.stringContaining("last turn ended in an error, so automation won't merge");
    expect(systemNotes(resolve)).toEqual([note]);
    expect(systemNotes(origin)).toEqual([note]);
  });

  it('refuses the landing when the resolve turn errors between the gate and the merge', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, resolve);
      return { ok: true, prUrl: PR_URL };
    });
    merge.mockImplementationOnce(async (args: Guarded) => {
      stmts.updateSessionLastTurnError.run('claude-code exited with code 1', resolve);
      const refused = args.landGuard?.({ headSha: prHeadSha });
      return refused
        ? { ok: false as const, status: 409, error: refused }
        : { ok: true as const, mergedSha: 'f'.repeat(40) };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId: resolve, runId });

    expect(merge).toHaveBeenCalledTimes(1);
    expect(systemNotes(resolve)).toEqual([expect.stringContaining("Auto-merge didn't go through")]);
  });

  it('a Manual origin: the resolve pushes, does not merge, and says the PR waits', async () => {
    const origin = originPushed('manual');
    const { resolve, runId } = resolveSessionReady();
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, resolve);
      return { ok: true, prUrl: PR_URL };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId: resolve, runId });

    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    expect(merge).not.toHaveBeenCalled();
    const note =
      'Pushed. Merge is manual for this session, so the PR waits for someone to merge it. ' +
      'Or turn on auto-merge on the PR page to have it merge by itself.';
    expect(systemNotes(resolve)).toEqual([note]);
    expect(systemNotes(origin)).toEqual([note]);
  });

  it('a Push origin stays push-only', async () => {
    originPushed('push');
    const { resolve, runId } = resolveSessionReady();
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, resolve);
      return { ok: true, prUrl: PR_URL };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId: resolve, runId });

    expect(merge).not.toHaveBeenCalled();
  });
});

describe('checks-passed retry after the post-push lock', () => {
  it('merges a PR pushed at Auto Merge even though the session now reads manual', async () => {
    const origin = originPushed('merge');
    const getOpen = vi.fn(() => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }));
    setFinalizeAutomationRouteDeps({
      stmts: { ...stmts, getOpenPullRequestByHeadBranch: { get: getOpen } },
      nativePr: { merge },
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(session(origin).finalize_automation).toBe('manual');
    expect(merge).toHaveBeenCalledTimes(1);
  });
});

describe('NoMergeAfterErroredTurn: checks-passed retry racing a resolve push', () => {
  it('guards the landing on the session that pushed the head, not the one it read first', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    const getOpen = vi.fn(() => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }));
    merge.mockImplementationOnce(async (args: Guarded) => {
      // The resolve session pushes and its turn errors while the merge awaits git.
      recordPush(runId, resolve);
      stmts.updateSessionLastTurnError.run('API Error: socket closed', resolve);
      const refused = args.landGuard?.({ headSha: prHeadSha });
      return refused
        ? { ok: false as const, status: 409, error: refused }
        : { ok: true as const, mergedSha: 'f'.repeat(40) };
    });
    setFinalizeAutomationRouteDeps({
      stmts: { ...stmts, getOpenPullRequestByHeadBranch: { get: getOpen } },
      nativePr: { merge },
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(merge).toHaveBeenCalledTimes(1);
    expect(await merge.mock.results[0].value).toMatchObject({ ok: false });
  });
});

describe('which push produced the PR head', () => {
  it('follows push order, not timestamps, when pushes tie and runs started in reverse', async () => {
    const t = Date.now();
    const origin = makeSession('merge', 'origin');
    // The resolve run started first but pushed second.
    const resolveRunStartsFirst = (resolve: string) => makeRun(resolve, 'ready_to_push', t);
    const originRun = makeRun(origin, 'ready_to_push', t + 60_000);
    recordPush(originRun, origin);
    const resolve = makeSession('push', `[Resolve PR #${PR_NUMBER}] x`);
    const resolveRun = resolveRunStartsFirst(resolve);
    recordPush(resolveRun, resolve);
    getDb()
      .prepare('UPDATE finalize_runs SET ended_at = ? WHERE id IN (?, ?)')
      .run(t + 120_000, originRun, resolveRun);
    stmts.updateSessionLastTurnError.run('API Error: socket closed', resolve);

    const intent = readPrMergeIntent(stmts, PR_URL);
    expect(intent).toMatchObject({ merge: true, originSessionId: origin, headSessionId: resolve });

    const getOpen = vi.fn(() => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }));
    setFinalizeAutomationRouteDeps({
      stmts: { ...stmts, getOpenPullRequestByHeadBranch: { get: getOpen } },
      nativePr: { merge },
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);
    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });
    expect(merge).not.toHaveBeenCalled();
  });
});

describe('a resolve push whose stamp failed', () => {
  it('does not merge on a checks-passed retry, since the head session is unknown', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    stmts.updateFinalizeRunPrUrl.run(PR_URL, runId);
    stmts.markFinalizeRunPushed.run(runId);
    publish(runId);
    // The stamp write fails; the push itself already landed.
    stampPushedAutomationLevel(
      {
        setFinalizeRunPushedAutomationLevel: {
          run: () => {
            throw new Error('database is locked');
          },
        } as never,
      },
      runId,
      session(resolve),
    );
    lockSessionAfterFinalizePush(stmts, resolve);
    stmts.updateSessionLastTurnError.run('API Error: socket closed', resolve);

    expect(readPrMergeIntent(stmts, PR_URL).merge).toBe(false);

    const getOpen = vi.fn(() => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }));
    setFinalizeAutomationRouteDeps({
      stmts: { ...stmts, getOpenPullRequestByHeadBranch: { get: getOpen } },
      nativePr: { merge },
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);
    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });
    expect(merge).not.toHaveBeenCalled();
  });
});

describe('a resolve push whose stamp failed, racing the checks-passed retry', () => {
  it('refuses the landing once the head session becomes unknown', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    const getOpen = vi.fn(() => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }));
    merge.mockImplementationOnce(async (args: Guarded) => {
      // After the retry read a stamped origin push, the resolve push lands
      // but its stamp write fails, and its turn errors.
      publish(runId);
      stmts.updateFinalizeRunPrUrl.run(PR_URL, runId);
      stmts.markFinalizeRunPushed.run(runId);
      lockSessionAfterFinalizePush(stmts, resolve);
      stmts.updateSessionLastTurnError.run('API Error: socket closed', resolve);
      const refused = args.landGuard?.({ headSha: prHeadSha });
      return refused
        ? { ok: false as const, status: 409, error: refused }
        : { ok: true as const, mergedSha: 'f'.repeat(40) };
    });
    setFinalizeAutomationRouteDeps({
      stmts: { ...stmts, getOpenPullRequestByHeadBranch: { get: getOpen } },
      nativePr: { merge },
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(merge).toHaveBeenCalledTimes(1);
    expect(await merge.mock.results[0].value).toMatchObject({ ok: false });
    expect(readPrMergeIntent(stmts, PR_URL).headSessionId).toBeNull();
  });
});

describe('NoMergeAfterErroredTurn: the land guard is bound to the commit landing', () => {
  function wireRetry(): void {
    const getOpen = vi.fn(() => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }));
    setFinalizeAutomationRouteDeps({
      stmts: { ...stmts, getOpenPullRequestByHeadBranch: { get: getOpen } },
      nativePr: { merge },
      broadcast: vi.fn(),
      config: {},
    } as unknown as RouteDeps);
  }

  it('refuses a head published by an errored session before its run is marked pushed', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    merge.mockImplementationOnce(async (args: Guarded) => {
      // The resolve push reached the remote; its run row is still `pushing`.
      publish(runId);
      stmts.updateSessionLastTurnError.run('API Error: socket closed', resolve);
      const refused = args.landGuard?.({ headSha: prHeadSha });
      return refused
        ? { ok: false as const, status: 409, error: refused }
        : { ok: true as const, mergedSha: 'f'.repeat(40) };
    });
    wireRetry();

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(merge).toHaveBeenCalledTimes(1);
    expect(await merge.mock.results[0].value).toMatchObject({
      ok: false,
      error: expect.stringContaining('last turn ended in an error'),
    });
  });

  it('refuses a head whose publishing session cannot be loaded', async () => {
    originPushed('merge');
    const { resolve, runId } = resolveSessionReady();
    merge.mockImplementationOnce(async (args: Guarded) => {
      publish(runId);
      getDb().prepare('DELETE FROM sessions WHERE id = ?').run(resolve);
      const refused = args.landGuard?.({ headSha: prHeadSha });
      return refused
        ? { ok: false as const, status: 409, error: refused }
        : { ok: true as const, mergedSha: 'f'.repeat(40) };
    });
    wireRetry();

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(await merge.mock.results[0].value).toMatchObject({
      ok: false,
      error: expect.stringContaining('that pushed this commit is gone'),
    });
  });

  it('refuses a head no Finalize push published', async () => {
    originPushed('merge');
    merge.mockImplementationOnce(async (args: Guarded) => {
      prHeadSha = 'e'.repeat(40); // pushed to the branch outside Finalize
      const refused = args.landGuard?.({ headSha: prHeadSha });
      return refused
        ? { ok: false as const, status: 409, error: refused }
        : { ok: true as const, mergedSha: 'f'.repeat(40) };
    });
    wireRetry();

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(await merge.mock.results[0].value).toMatchObject({
      ok: false,
      error: expect.stringContaining('no Finalize push of eeeeeeeeeeee is on record'),
    });
  });
});

describe('pushed run stamp', () => {
  it('records the level the run pushed under', () => {
    const s = makeSession('merge', 'stamp');
    const runId = makeRun(s, 'ready_to_push');
    recordPush(runId, s);
    const run = stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
    expect(run.pushed_automation_level).toBe('merge');
  });
});
