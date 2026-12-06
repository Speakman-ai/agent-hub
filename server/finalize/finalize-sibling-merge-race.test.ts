/**
 * The interleaving behind a refused auto-merge, end to end: a Finalize run
 * parks at ready to push with head A recorded and lets go of the worktree
 * lock, another epic card merges while it waits, and the push then runs. The
 * real push step, push gate, run table, worktree lock, sibling rebaser and
 * land guard run against throwaway git repos; only the native PR service and
 * the PR author lookup are stubbed. The git-mocked version is
 * `finalize-merge-race-mocked.test.ts`.
 */
import '../test/setup.js';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import config from '../config.js';
import { initDb, getDb, getStmts } from '../db.js';
import { runFinalizePush } from './push-run.js';
import { createPushAndCreatePr } from './push-and-create-pr.js';
import { headPushRefusal } from './pr-merge-intent.js';
import { createEpicSiblingRebaser, type SiblingRebaseStmts } from '../epic-sibling-rebase.js';
import { NOOP_CARD_LIFECYCLE } from './card-lifecycle.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import type { NativePrService } from '../native-pr/service.js';
import type {
  FinalizeRunRow,
  KanbanCardRow,
  Project,
  RouteDeps,
  SessionRow,
  Stmts,
} from '../types.js';

vi.mock('../native-pr/author-user.js', async (importActual) => {
  const actual = await importActual<typeof import('../native-pr/author-user.js')>();
  return { ...actual, resolveNativePrAuthorUserId: () => '00000000-0000-4000-8000-000000000001' };
});

const dirs: string[] = [];
let stmts: Stmts;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(cwd: string, file: string, msg: string): string {
  writeFileSync(path.join(cwd, file), `${msg}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-sibling-race-')));
  stmts = getStmts() as Stmts;
  process.env.GIT_AUTHOR_NAME = 'Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
  process.env.GIT_COMMITTER_NAME = 'Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@example.com';
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface World {
  project: Project;
  bare: string;
  writer: string;
  worktree: string;
  branch: string;
  session: SessionRow;
  run: FinalizeRunRow;
  card: KanbanCardRow;
  validated: string;
}

/**
 * Hosted bare repo, a writer for main, and a session worktree whose Finalize
 * run is parked at ready to push, or still in its checks when `inChecks`.
 */
function setup(inChecks = false): World {
  const projectId = `race-${randomUUID().slice(0, 8)}`;
  const project = { id: projectId, name: projectId, gitHost: 'agenthub' } as Project;
  const bare = path.join(config.dataDir, 'git', `${projectId}.git`);
  mkdirSync(bare, { recursive: true });
  dirs.push(bare);
  git(bare, 'init', '-q', '--bare', '-b', 'main');

  const writer = mkdtempSync(path.join(tmpdir(), 'race-writer-'));
  dirs.push(writer);
  git(writer, 'clone', '-q', bare, '.');
  git(writer, 'checkout', '-q', '-b', 'main');
  commit(writer, 'base.txt', 'init');
  git(writer, 'push', '-q', 'origin', 'main');

  const worktree = mkdtempSync(path.join(tmpdir(), 'race-session-'));
  dirs.push(worktree);
  git(worktree, 'clone', '-q', bare, '.');
  const branch = `agent-hub/dev/session-${projectId}`;
  git(worktree, 'checkout', '-q', '-b', branch);
  const validated = commit(worktree, 'feat.txt', 'feat: session work');

  const sessionId = randomUUID();
  stmts.createSession.run(sessionId, 'dev', 'Worker', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionWorktreePath.run(worktree, branch, sessionId);
  stmts.updateSessionFinalizeAutomation.run('merge', sessionId);

  const runId = randomUUID();
  stmts.insertFinalizeRun.run(
    runId,
    'card-b',
    sessionId,
    projectId,
    branch,
    validated,
    randomUUID(),
    inChecks ? 'running' : 'ready_to_push',
    inChecks ? 'checks' : null,
    'agent_block',
    worktree,
    'user-1',
    'Dev',
    'dev@example.com',
    null,
    Date.now(),
    'full',
  );
  if (!inChecks) {
    // Review and checks passed on A; the run parked at ready to push.
    getDb()
      .prepare(
        `UPDATE finalize_runs SET validated_head_sha = ?, reviewer_verdict = 'approved' WHERE id = ?`,
      )
      .run(validated, runId);
  }

  return {
    project,
    bare,
    writer,
    worktree,
    branch,
    session: stmts.getSession.get(sessionId) as SessionRow,
    run: stmts.getFinalizeRun.get(runId) as FinalizeRunRow,
    card: { id: 'card-b', title: 'Card B', pr_base_branch: 'main' } as KanbanCardRow,
    validated,
  };
}

/** The epic around the session: card A (merging) and card B (this session). */
function rebaserFor(w: World) {
  const epic = { id: 'epic-1', board_id: 'board-1', manager_session_id: null };
  const cards = [
    { id: 'card-a', title: 'Card A', epic_id: 'epic-1', column_id: 'done', session_id: null },
    { id: 'card-b', title: 'Card B', epic_id: 'epic-1', column_id: 'ip', session_id: w.session.id },
  ];
  const notes: string[] = [];
  const rebaserStmts = {
    getKanbanCard: { get: (id: string) => cards.find((c) => c.id === id) },
    getKanbanEpic: { get: (id: string) => (id === epic.id ? epic : undefined) },
    getSession: { get: (id: string) => stmts.getSession.get(id) },
    getKanbanColumns: {
      all: () => [
        { id: 'ip', name: 'In Progress' },
        { id: 'done', name: 'Done' },
      ],
    },
    getKanbanCardsByEpic: { all: () => cards },
    getActiveTask: { get: () => undefined },
    countQueuedMessages: { get: () => ({ n: 0 }) },
    addMessage: { run: (_id: string, _s: string, _r: string, c: string) => notes.push(c) },
    touchSession: { run: () => undefined },
    // The real run table decides whether Finalize owns the session.
    getUnfinishedFinalizeRunForSession: stmts.getUnfinishedFinalizeRunForSession,
    getPushedFinalizeRunForSession: stmts.getPushedFinalizeRunForSession,
  } as unknown as SiblingRebaseStmts;
  const rebaser = createEpicSiblingRebaser({
    stmts: rebaserStmts,
    activeProcesses: new Map(),
    broadcast: vi.fn(),
    dispatchChat: vi.fn(),
    drainQueue: vi.fn(),
  });
  return { rebaser, notes };
}

function nativePrStub() {
  const createOrGetOpenPr = vi.fn((args: { project: Project }) => ({
    row: { number: 1 },
    prUrl: `/projects/${args.project.id}/pulls/1`,
    created: true,
  }));
  return { service: { createOrGetOpenPr } as unknown as NativePrService, createOrGetOpenPr };
}

async function push(w: World, beforePush?: () => Promise<void>) {
  const { service, createOrGetOpenPr } = nativePrStub();
  const real = createPushAndCreatePr({
    config: { openaiApiKey: null } as never,
    nativePr: service,
  });
  const outcome = await runFinalizePush({
    deps: { stmts, broadcast: vi.fn(), config: {}, findAgent: vi.fn() } as unknown as RouteDeps,
    project: w.project,
    run: w.run,
    card: w.card,
    session: w.session,
    automated: true,
    cardLifecycle: NOOP_CARD_LIFECYCLE,
    pushAndCreatePr: async (args) => {
      // The push gate passed and the run is claimed; the base moves now.
      await beforePush?.();
      return real(args);
    },
  });
  return { outcome, createOrGetOpenPr };
}

describe('Finalize push racing a sibling merge', () => {
  it('ships the recorded commit and the land guard accepts it', async () => {
    const w = setup();
    const { rebaser, notes } = rebaserFor(w);
    commit(w.writer, 'other.txt', 'card A');
    git(w.writer, 'push', '-q', 'origin', 'main');

    // Card A merges while B is parked: the rebase waits instead of moving B.
    expect((await rebaser.onCardMerged('card-a')).get(w.session.id)).toBe('deferred');
    expect(git(w.worktree, 'rev-parse', 'HEAD')).toBe(w.validated);

    // Another merge lands while the push itself is in flight.
    const { outcome, createOrGetOpenPr } = await push(w, async () => {
      expect((await rebaser.onCardMerged('card-a')).get(w.session.id)).toBe('deferred');
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(notes).toEqual([]);
    const remoteHead = git(w.bare, 'rev-parse', `refs/heads/${w.branch}`);
    const recorded = (stmts.getFinalizeRun.get(w.run.id) as FinalizeRunRow).pushed_head_sha;
    expect(remoteHead).toBe(w.validated);
    expect(recorded).toBe(w.validated);
    expect(createOrGetOpenPr.mock.calls[0][0]).toMatchObject({ headSha: w.validated });
    expect(headPushRefusal(stmts, w.project.id, remoteHead)).toBeNull();
    // Pushed: the session is never rebased onto later merges.
    expect((await rebaser.onCardMerged('card-a')).get(w.session.id)).toBe('skipped');
  });

  it('leaves the branch alone after Finalize releases the worktree lock at ready to push', async () => {
    const w = setup(true);
    const { rebaser, notes } = rebaserFor(w);

    // Review and checks run under the Finalize worktree lock; card A merges.
    expect(tryAcquireSessionWorktreeLock(w.session.id, 'finalize')).toBe(true);
    commit(w.writer, 'other.txt', 'card A');
    git(w.writer, 'push', '-q', 'origin', 'main');
    expect((await rebaser.onCardMerged('card-a')).get(w.session.id)).toBe('deferred');

    // Checks pass: the run parks at ready to push and releases the lock. A
    // rebase that had queued behind the lock would run now and move the branch.
    stmts.updateFinalizeRunReviewerVerdict.run('approved', w.run.id);
    stmts.markFinalizeRunReadyToPush.run(w.validated, w.run.id);
    releaseSessionWorktreeLock(w.session.id, 'finalize');
    await new Promise((r) => setTimeout(r, 50));
    const retry = rebaser.lockRetryFor(w.session.id);
    if (retry) expect(await retry).toBe('deferred');
    expect(rebaser.pendingSessionIds()).toEqual([w.session.id]);
    expect(git(w.worktree, 'rev-parse', 'HEAD')).toBe(w.validated);
    expect(notes).toEqual([]);

    const parked = { ...w, run: stmts.getFinalizeRun.get(w.run.id) as FinalizeRunRow };
    const { outcome } = await push(parked);

    expect(outcome).toMatchObject({ ok: true });
    const remoteHead = git(w.bare, 'rev-parse', `refs/heads/${w.branch}`);
    expect(remoteHead).toBe(w.validated);
    expect((stmts.getFinalizeRun.get(w.run.id) as FinalizeRunRow).status).toBe('pushed');
    expect(headPushRefusal(stmts, w.project.id, remoteHead)).toBeNull();
    expect(await rebaser.onTurnTail(w.session.id)).toBe('skipped');
    expect(git(w.worktree, 'rev-parse', 'HEAD')).toBe(w.validated);
  });

  it('still ships the recorded commit when the worktree moves after the gate', async () => {
    const w = setup();
    const { createOrGetOpenPr } = await push(w, async () => {
      commit(w.worktree, 'later.txt', 'moved after validation');
    });

    const remoteHead = git(w.bare, 'rev-parse', `refs/heads/${w.branch}`);
    expect(remoteHead).toBe(w.validated);
    expect(headPushRefusal(stmts, w.project.id, remoteHead)).toBeNull();
    const body = String((createOrGetOpenPr.mock.calls[0][0] as { body?: string }).body);
    expect(body).not.toContain('later.txt');
    expect(body).not.toContain('moved after validation');
  });
});
