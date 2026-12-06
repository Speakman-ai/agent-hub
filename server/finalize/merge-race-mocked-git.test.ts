/**
 * The refused-auto-merge race with git and the CLI mocked at `child_process`:
 * a fake git keeps the worktree HEAD and the remote branch refs in memory, so
 * the order of events is fully scripted. A Finalize run has passed review and
 * checks and parked at ready to push with head A recorded; another epic card
 * merges between the checks and the push. The real push step, push gate, run
 * table, sibling rebaser and land guard run on top of the fake.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

vi.mock('child_process', async (importActual) => ({
  ...(await importActual<typeof import('child_process')>()),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));
// Whether the branch has anything to ship is read through the session
// worktree IO, not part of this race.
vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: vi
    .fn()
    .mockResolvedValue({ ok: true, changes: { hasUnpushed: true } }),
}));
vi.mock('../native-pr/author-user.js', async (importActual) => {
  const actual = await importActual<typeof import('../native-pr/author-user.js')>();
  return { ...actual, resolveNativePrAuthorUserId: () => '00000000-0000-4000-8000-000000000001' };
});

import { execFile } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { initDb, getDb, getStmts } from '../db.js';
import { bareRepoPath } from '../native-pr/host.js';
import { runFinalizePush } from './push-run.js';
import { createPushAndCreatePr } from './push-and-create-pr.js';
import { headPushRefusal } from './pr-merge-intent.js';
import { NOOP_CARD_LIFECYCLE } from './card-lifecycle.js';
import { createEpicSiblingRebaser, type SiblingRebaseStmts } from '../epic-sibling-rebase.js';
import type { NativePrService } from '../native-pr/service.js';
import type {
  FinalizeRunRow,
  KanbanCardRow,
  Project,
  RouteDeps,
  SessionRow,
  Stmts,
} from '../types.js';

const A = 'a'.repeat(40);
const REBASED = 'r'.repeat(40);
const MAIN = 'm'.repeat(40);

let stmts: Stmts;
let worktree = '';

/** In-memory repository state the fake git reads and writes. */
const repo = {
  branch: '',
  projectId: '',
  head: A,
  originMain: MAIN,
  remote: new Map<string, string>(),
  pushes: [] as string[][],
};

/** One git invocation against {@link repo}; returns stdout. */
function fakeGit(args: string[]): string {
  const [cmd, ...rest] = args;
  switch (cmd) {
    case 'rev-parse':
      if (rest[0] === '--abbrev-ref') return repo.branch;
      if (rest[0] === 'HEAD') return repo.head;
      return repo.originMain;
    case 'remote':
      return bareRepoPath(repo.projectId);
    case 'ls-remote': {
      const ref = rest[rest.length - 1]!.replace('refs/heads/', '');
      const sha = repo.remote.get(ref);
      return sha ? `${sha}\trefs/heads/${ref}` : '';
    }
    case 'push': {
      repo.pushes.push(args);
      const refspec = rest[rest.length - 1]!;
      const [src, dst] = refspec.includes(':') ? refspec.split(':') : [refspec, refspec];
      const source = src === repo.branch ? repo.head : src!;
      repo.remote.set(dst!.replace('refs/heads/', ''), source);
      return '';
    }
    case 'merge-base':
      return 'b'.repeat(40);
    default:
      // fetch, status, config, log, diff: nothing to report.
      return '';
  }
}

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-race-mocked-')));
  stmts = getStmts() as Stmts;
  vi.mocked(execFile).mockImplementation(((
    cmd: string,
    args: string[],
    opts: unknown,
    cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void,
  ) => {
    const done = (typeof opts === 'function' ? opts : cb) as NonNullable<typeof cb>;
    if (cmd !== 'git') {
      done(new Error(`unexpected command ${cmd}`), { stdout: '', stderr: '' });
      return;
    }
    done(null, { stdout: `${fakeGit(args)}\n`, stderr: '' });
  }) as never);
});

beforeEach(() => {
  worktree = mkdtempSync(path.join(tmpdir(), 'race-mocked-wt-'));
  repo.projectId = `race-m-${randomUUID().slice(0, 8)}`;
  repo.branch = `agent-hub/dev/session-${repo.projectId}`;
  repo.head = A;
  repo.originMain = MAIN;
  repo.remote = new Map();
  repo.pushes = [];
});

afterEach(() => {
  rmSync(worktree, { recursive: true, force: true });
});

interface Parked {
  project: Project;
  session: SessionRow;
  run: FinalizeRunRow;
  card: KanbanCardRow;
}

/** A session whose Finalize run passed review and checks on A and parked. */
function parkAtReadyToPush(): Parked {
  const sessionId = randomUUID();
  stmts.createSession.run(sessionId, 'dev', 'Worker', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionWorktreePath.run(worktree, repo.branch, sessionId);
  stmts.updateSessionFinalizeAutomation.run('merge', sessionId);
  const runId = randomUUID();
  stmts.insertFinalizeRun.run(
    runId,
    'card-b',
    sessionId,
    repo.projectId,
    repo.branch,
    A,
    randomUUID(),
    'ready_to_push',
    null,
    'agent_block',
    worktree,
    'user-1',
    'Dev',
    'dev@example.com',
    null,
    Date.now(),
    'full',
  );
  getDb()
    .prepare(
      `UPDATE finalize_runs SET validated_head_sha = ?, reviewer_verdict = 'approved' WHERE id = ?`,
    )
    .run(A, runId);
  return {
    project: { id: repo.projectId, name: repo.projectId, gitHost: 'agenthub' } as Project,
    session: stmts.getSession.get(sessionId) as SessionRow,
    run: stmts.getFinalizeRun.get(runId) as FinalizeRunRow,
    card: { id: 'card-b', title: 'Card B', pr_base_branch: 'main' } as KanbanCardRow,
  };
}

/** The epic's rebaser for card A's merge, judging ownership from the real run table. */
function siblingRebaser(p: Parked) {
  const epic = { id: 'epic-1', board_id: 'board-1', manager_session_id: null };
  const cards = [
    { id: 'card-a', title: 'Card A', epic_id: 'epic-1', column_id: 'done', session_id: null },
    { id: 'card-b', title: 'Card B', epic_id: 'epic-1', column_id: 'ip', session_id: p.session.id },
  ];
  const rebase = vi.fn(async () => {
    repo.head = REBASED;
    return { kind: 'rebased' as const, commitsBehind: 1 };
  });
  const rebaser = createEpicSiblingRebaser({
    stmts: {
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
      addMessage: { run: vi.fn() },
      touchSession: { run: vi.fn() },
      getUnfinishedFinalizeRunForSession: stmts.getUnfinishedFinalizeRunForSession,
      getPushedFinalizeRunForSession: stmts.getPushedFinalizeRunForSession,
    } as unknown as SiblingRebaseStmts,
    activeProcesses: new Map(),
    broadcast: vi.fn(),
    dispatchChat: vi.fn(),
    drainQueue: vi.fn(),
    runGit: async (_cwd, args) => fakeGit(args),
    rebase,
  });
  return { rebaser, rebase };
}

/** Run the real push; `betweenGateAndPush` fires after the gate passed, before git push. */
async function push(p: Parked, betweenGateAndPush: () => Promise<void>) {
  const createOrGetOpenPr = vi.fn((args: { project: Project }) => ({
    row: { number: 1 },
    prUrl: `/projects/${args.project.id}/pulls/1`,
    created: true,
  }));
  const real = createPushAndCreatePr({
    config: { openaiApiKey: null } as never,
    nativePr: { createOrGetOpenPr } as unknown as NativePrService,
  });
  const outcome = await runFinalizePush({
    deps: { stmts, broadcast: vi.fn(), config: {}, findAgent: vi.fn() } as unknown as RouteDeps,
    project: p.project,
    run: p.run,
    card: p.card,
    session: p.session,
    automated: true,
    cardLifecycle: NOOP_CARD_LIFECYCLE,
    pushAndCreatePr: async (args) => {
      await betweenGateAndPush();
      return real(args);
    },
  });
  return { outcome, createOrGetOpenPr };
}

describe('another card merges between checks and push (git mocked)', () => {
  it('the sibling rebase waits and the pushed commit is the recorded one', async () => {
    const p = parkAtReadyToPush();
    const { rebaser, rebase } = siblingRebaser(p);
    repo.originMain = 'n'.repeat(40);

    const { outcome, createOrGetOpenPr } = await push(p, async () => {
      expect((await rebaser.onCardMerged('card-a')).get(p.session.id)).toBe('deferred');
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(rebase).not.toHaveBeenCalled();
    expect(repo.pushes).toHaveLength(1);
    expect(repo.pushes[0]!.at(-1)).toBe(`${A}:refs/heads/${repo.branch}`);
    const recorded = (stmts.getFinalizeRun.get(p.run.id) as FinalizeRunRow).pushed_head_sha;
    expect(recorded).toBe(A);
    expect(repo.remote.get(repo.branch)).toBe(recorded);
    expect(createOrGetOpenPr.mock.calls[0]![0]).toMatchObject({ headSha: A });
    expect(headPushRefusal(stmts, repo.projectId, repo.remote.get(repo.branch))).toBeNull();
  });

  it('a rebase that moves HEAD after the gate still cannot change what is pushed', async () => {
    const p = parkAtReadyToPush();

    // What the unguarded rebaser did: move the branch after the gate read A.
    await push(p, async () => {
      repo.head = REBASED;
    });

    const recorded = (stmts.getFinalizeRun.get(p.run.id) as FinalizeRunRow).pushed_head_sha;
    expect(recorded).toBe(A);
    expect(repo.remote.get(repo.branch)).toBe(A);
    expect(headPushRefusal(stmts, repo.projectId, repo.remote.get(repo.branch))).toBeNull();
    // The commit a branch-name push would have shipped is the one the guard refuses.
    expect(headPushRefusal(stmts, repo.projectId, REBASED)).toContain(
      `no Finalize push of ${REBASED.slice(0, 12)} is on record`,
    );
  });
});
