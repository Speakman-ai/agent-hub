/**
 * End-to-end interleaving behind a refused auto-merge: an epic worker's
 * Finalize run parks at ready to push after review and checks and lets go of
 * the worktree lock, another card of the epic merges, and the push runs. Before
 * the fix the sibling rebase waiting on that lock moved the branch and the push
 * shipped the rebased commit by branch name; no Finalize run had recorded it,
 * so the land guard refused the merge and the PR sat open.
 *
 * Real pieces: the SQLite run table, git repos (a Hub-hosted bare origin, the
 * session worktree, a writer standing in for the other card's merge), the
 * sibling rebaser, the Finalize push step and the land guard. Stubbed: the
 * native PR service (PR row creation) and the Hub author lookup. No CLI runs.
 */
import '../test/setup.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import config from '../config.js';
import { initDb, getStmts } from '../db.js';
import { createEpicSiblingRebaser, type SiblingRebaseStmts } from '../epic-sibling-rebase.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { runFinalizePush } from './push-run.js';
import { createPushAndCreatePr } from './push-and-create-pr.js';
import { headPushRefusal } from './pr-merge-intent.js';
import type { NativePrService } from '../native-pr/service.js';
import type { FinalizeRunRow, KanbanCardRow, Project, SessionRow, Stmts } from '../types.js';

vi.mock('../native-pr/author-user.js', async (importActual) => {
  const actual = await importActual<typeof import('../native-pr/author-user.js')>();
  return { ...actual, resolveNativePrAuthorUserId: () => '00000000-0000-4000-8000-000000000001' };
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function commit(cwd: string, file: string, msg: string): void {
  writeFileSync(path.join(cwd, file), `${msg}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
}

let stmts: Stmts;
let root: string;
let bare: string;
let worktree: string;
let writer: string;
let projectId: string;
const BRANCH = 'agent-hub/dev/session-worker';

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-merge-race-')));
  stmts = getStmts() as Stmts;
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'merge-race-'));
  projectId = `proj-race-${randomUUID().slice(0, 8)}`;
  // The hosted bare repo lives where bareRepoPath() resolves the origin guard.
  bare = path.join(config.dataDir, 'git', `${projectId}.git`);
  mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '--initial-branch=main');

  writer = path.join(root, 'writer');
  git(root, 'clone', '-q', bare, writer);
  git(writer, 'checkout', '-q', '-b', 'main');
  commit(writer, 'base.txt', 'base');
  git(writer, 'push', '-q', 'origin', 'main');

  worktree = path.join(root, 'worktree');
  git(root, 'clone', '-q', bare, worktree);
  git(worktree, 'checkout', '-q', '-b', BRANCH);
  commit(worktree, 'feat.txt', 'worker change');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (existsSync(bare)) rmSync(bare, { recursive: true, force: true });
});

function makeSession(): SessionRow {
  const id = randomUUID();
  stmts.createSession.run(id, 'dev', 'Epic worker', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionWorktreePath.run(worktree, BRANCH, id);
  stmts.updateSessionFinalizeAutomation.run('merge', id);
  return stmts.getSession.get(id) as SessionRow;
}

function makeRun(session: SessionRow, headSha: string): string {
  const id = randomUUID();
  stmts.insertFinalizeRun.run(
    id,
    'card-b',
    session.id,
    projectId,
    BRANCH,
    headSha,
    randomUUID(),
    'running',
    'checks',
    'agent_block',
    worktree,
    'user-1',
    'Dev',
    'dev@example.com',
    null,
    Date.now(),
    'full',
  );
  return id;
}

/** The epic: card A (another worker, merging now) and card B (this session). */
function rebaserFor(session: SessionRow) {
  const epic = { id: 'epic-1', board_id: 'board-1', manager_session_id: null };
  const cards = [
    { id: 'card-a', title: 'Card A', epic_id: 'epic-1', column_id: 'done', session_id: 'other' },
    { id: 'card-b', title: 'Card B', epic_id: 'epic-1', column_id: 'ip', session_id: session.id },
  ];
  const rebaserStmts = {
    ...stmts,
    getKanbanCard: { get: (id: string) => cards.find((c) => c.id === id) },
    getKanbanEpic: { get: (id: string) => (id === epic.id ? epic : undefined) },
    getKanbanColumns: {
      all: () => [
        { id: 'ip', name: 'In Progress' },
        { id: 'done', name: 'Done' },
      ],
    },
    getKanbanCardsByEpic: { all: () => cards },
    getActiveTask: { get: () => undefined },
    countQueuedMessages: { get: () => ({ n: 0 }) },
  } as unknown as SiblingRebaseStmts;
  return createEpicSiblingRebaser({
    stmts: rebaserStmts,
    activeProcesses: new Map(),
    broadcast: vi.fn(),
    dispatchChat: vi.fn(),
    drainQueue: vi.fn(),
  });
}

/** Another card of the epic lands on main. */
function mergeOtherCard(file: string): void {
  commit(writer, file, `other card ${file}`);
  git(writer, 'push', '-q', 'origin', 'main');
}

describe('auto-merge after a sibling merge lands between checks and push', () => {
  it('pushes the recorded commit and the land guard lets the merge through', async () => {
    const session = makeSession();
    const validated = git(worktree, 'rev-parse', 'HEAD');
    const runId = makeRun(session, validated);
    const rebaser = rebaserFor(session);

    // Review and checks run under the Finalize worktree lock.
    expect(tryAcquireSessionWorktreeLock(session.id, 'finalize')).toBe(true);
    mergeOtherCard('a.txt');
    expect((await rebaser.onCardMerged('card-a')).get(session.id)).toBe('deferred');

    // Checks pass: the run parks at ready to push and releases the lock.
    stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
    stmts.markFinalizeRunReadyToPush.run(validated, runId);
    releaseSessionWorktreeLock(session.id, 'finalize');
    // The rebase that waited on the lock runs now and must leave the branch alone.
    // (It deferred on the unfinished run, so it does not wait on the lock at all;
    // a rebase that had waited on it would start now.)
    await new Promise((r) => setTimeout(r, 50));
    const retry = rebaser.lockRetryFor(session.id);
    if (retry) expect(await retry).toBe('deferred');
    expect(rebaser.pendingSessionIds()).toEqual([session.id]);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(validated);

    // The push runs; another card merges while it is between its gate and the remote.
    const nativePr = {
      createOrGetOpenPr: vi.fn((a: { project: Project }) => ({
        row: { number: 1 },
        prUrl: `/projects/${a.project.id}/pulls/1`,
        created: true,
      })),
    } as unknown as NativePrService;
    const outcome = await runFinalizePush({
      deps: { stmts, broadcast: vi.fn(), config: {}, findAgent: vi.fn() } as never,
      project: { id: projectId, name: projectId, gitHost: 'agenthub' } as Project,
      run: stmts.getFinalizeRun.get(runId) as FinalizeRunRow,
      card: { id: 'card-b', epic_id: null, pr_base_branch: 'main' } as unknown as KanbanCardRow,
      session,
      automated: true,
      resolveHeadSha: async (cwd) => {
        const head = git(cwd, 'rev-parse', 'HEAD');
        mergeOtherCard('b.txt');
        expect((await rebaser.onCardMerged('card-a')).get(session.id)).toBe('deferred');
        return head;
      },
      pushAndCreatePr: createPushAndCreatePr({
        config: { openaiApiKey: null } as never,
        nativePr,
      }),
    });

    expect(outcome).toMatchObject({ ok: true, prUrl: `/projects/${projectId}/pulls/1` });
    const remoteHead = git(bare, 'rev-parse', `refs/heads/${BRANCH}`);
    const run = stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
    expect(remoteHead).toBe(validated);
    expect(run.pushed_head_sha).toBe(remoteHead);
    expect(run.status).toBe('pushed');
    // The guard that refused the incident's merge accepts this head.
    expect(headPushRefusal(stmts, projectId, remoteHead)).toBeNull();

    // The pushed session is never rebased afterwards.
    expect(await rebaser.onTurnTail(session.id)).toBe('skipped');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(validated);
  });
});
