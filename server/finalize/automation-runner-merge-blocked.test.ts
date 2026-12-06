import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import path from 'path';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import type { FinalizeRunRow, RouteDeps, SessionRow, Stmts } from '../types.js';

// Regression: an Auto Merge session in an epic pushed, the land guard refused
// the merge because the PR head was not a commit any Finalize run recorded,
// and the session sat in `pushed` with an open PR. Only a timeline note said
// so; neither the owner nor the epic manager was told, so the phase stalled
// until someone noticed.

const runFinalizePush = vi.fn();
vi.mock('./push-run.js', () => ({
  runFinalizePush: (args: unknown) => runFinalizePush(args),
  isFinalizeRunPushInProgress: () => false,
}));
vi.mock('./trigger-run.js', () => ({ startFinalizeRunBackground: vi.fn() }));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'card-1', epic_id: 'epic-1' } }),
}));
vi.mock('./resolve-base-branch.js', () => ({
  resolveFinalizeBaseBranchForCard: async () => 'main',
  resolveFinalizeGateBase: async () => 'main',
}));
const noteWorkerEvent = vi.fn();
vi.mock('../epic-manager.js', () => ({ getEpicManager: () => ({ noteWorkerEvent }) }));

import { initDb, getStmts } from '../db.js';
import {
  maybeAutoMergeAfterChecks,
  maybeAutoPushReadyFinalizeRun,
  setFinalizeAutomationRouteDeps,
} from './automation-runner.js';
import { lockSessionAfterFinalizePush } from './post-push-session-lock.js';
import { AUTO_MERGE_BLOCKED_EVENT, stampPushedAutomationLevel } from './pr-merge-intent.js';
import { mapBroadcastToNotification } from '../notification-fanout.js';

const PROJECT = { id: 'p-merge-blocked', gitHost: 'agenthub', agents: [] };
let PR_NUMBER = 0;
let PR_URL = '';
let BRANCH = '';
let stmts: Stmts;
let broadcast: ReturnType<typeof vi.fn>;
let merge: ReturnType<typeof vi.fn>;
let prHeadSha = '';
type Guarded = { landGuard?: (land: { headSha: string }) => string | null };

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-merge-blocked-')));
  stmts = getStmts() as Stmts;
});

function makeSession(): string {
  const id = randomUUID();
  stmts.createSession.run(id, 'dev', 'Epic worker', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionFinalizeAutomation.run('merge', id);
  stmts.updateSessionWorktreePath.run(`/tmp/wt-${id}`, `session-${id}`, id);
  return id;
}

function makeRun(sessionId: string): string {
  const id = randomUUID();
  stmts.insertFinalizeRun.run(
    id,
    'card-1',
    sessionId,
    PROJECT.id,
    BRANCH,
    'a'.repeat(40),
    randomUUID(),
    'ready_to_push',
    null,
    'agent_block',
    `/tmp/wt-${sessionId}`,
    'user-1',
    'Dev',
    'dev@example.com',
    null,
    Date.now(),
    'full',
  );
  return id;
}

function recordPush(runId: string, sessionId: string, remoteHead: string): void {
  const run = stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
  stmts.setFinalizeRunPushedHeadSha.run(run.head_sha, runId);
  prHeadSha = remoteHead;
  stmts.updateFinalizeRunPrUrl.run(PR_URL, runId);
  stmts.markFinalizeRunPushed.run(runId);
  stampPushedAutomationLevel(stmts, runId, stmts.getSession.get(sessionId) as SessionRow, true);
  lockSessionAfterFinalizePush(stmts, sessionId);
}

function wire(extra: Partial<Stmts> = {}): void {
  setFinalizeAutomationRouteDeps({
    stmts: {
      ...stmts,
      getKanbanCardBySession: { get: () => ({ id: 'card-1', epic_id: 'epic-1' }) },
      ...extra,
    },
    nativePr: { merge },
    findAgent: () => ({ project: PROJECT, agent: { id: 'dev' } }),
    broadcast,
    config: {},
    activeProcesses: new Map(),
  } as unknown as RouteDeps);
}

function blockedBroadcasts(): Array<Record<string, unknown>> {
  return broadcast.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((d) => d.type === AUTO_MERGE_BLOCKED_EVENT);
}

beforeEach(() => {
  PR_NUMBER += 1;
  PR_URL = `/projects/${PROJECT.id}/pulls/${PR_NUMBER}`;
  BRANCH = `agent-hub/dev/session-blocked-${PR_NUMBER}`;
  runFinalizePush.mockReset();
  noteWorkerEvent.mockReset();
  broadcast = vi.fn();
  merge = vi.fn(async (args: Guarded) => {
    const refused = args.landGuard?.({ headSha: prHeadSha });
    if (refused) return { ok: false as const, status: 409, error: refused };
    return { ok: true as const, mergedSha: 'f'.repeat(40) };
  });
  wire();
});

describe('auto-merge refused after an automated push', () => {
  it('tells the owner and the epic manager instead of only noting the timeline', async () => {
    const sessionId = makeSession();
    const runId = makeRun(sessionId);
    // The remote head is not the commit the run recorded.
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, sessionId, 'b'.repeat(40));
      return { ok: true, prUrl: PR_URL };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId, runId });

    expect(merge).toHaveBeenCalledTimes(1);
    const [event] = blockedBroadcasts();
    expect(event).toMatchObject({
      sessionId,
      projectId: PROJECT.id,
      prUrl: PR_URL,
      detail: expect.stringContaining('no Finalize push of bbbbbbbbbbbb is on record'),
    });
    await vi.waitFor(() => expect(noteWorkerEvent).toHaveBeenCalledTimes(1));
    expect(noteWorkerEvent).toHaveBeenCalledWith('epic-1', {
      kind: 'merge_blocked',
      cardId: 'card-1',
      sessionId,
      detail: expect.stringContaining(PR_URL),
    });

    const intent = mapBroadcastToNotification(event as never);
    expect(intent).toMatchObject({
      category: 'escalation',
      recipients: { kind: 'session', sessionId },
    });
    expect(intent?.body).toContain('auto-merge did not go through');
  });

  it('merges without a report when the pushed head is the recorded one', async () => {
    const sessionId = makeSession();
    const runId = makeRun(sessionId);
    runFinalizePush.mockImplementation(async () => {
      recordPush(runId, sessionId, 'a'.repeat(40));
      return { ok: true, prUrl: PR_URL };
    });

    await maybeAutoPushReadyFinalizeRun({ sessionId, runId });

    expect(merge).toHaveBeenCalledTimes(1);
    expect(await merge.mock.results[0].value).toMatchObject({ ok: true });
    expect(blockedBroadcasts()).toEqual([]);
    expect(noteWorkerEvent).not.toHaveBeenCalled();
  });

  it('reports a refused checks-passed retry once, not on every retry', async () => {
    const sessionId = makeSession();
    const runId = makeRun(sessionId);
    recordPush(runId, sessionId, 'c'.repeat(40));
    wire({
      getOpenPullRequestByHeadBranch: {
        get: () => ({ number: PR_NUMBER, status: 'open', auto_merge: 0 }),
      },
    } as unknown as Partial<Stmts>);

    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });
    await maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH });

    expect(merge).toHaveBeenCalledTimes(2);
    expect(blockedBroadcasts()).toHaveLength(1);
    await vi.waitFor(() => expect(noteWorkerEvent).toHaveBeenCalledTimes(1));
  });
});
