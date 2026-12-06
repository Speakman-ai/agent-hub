/**
 * The refused auto-merge race with git mocked at its boundary: every git call
 * of the push path goes through `branch-facts.ts`, which reads and writes an
 * in-memory repo here, and the sibling rebaser gets a fake `runGit` and
 * `rebase` that move the same repo's head. No subprocess runs. The real-git
 * versions are `finalize-sibling-merge-race.test.ts` and
 * `merge-race-interleaving.test.ts`; the owner and epic manager notices for a
 * refused merge are covered by `automation-runner-merge-blocked.test.ts`.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

const repo = vi.hoisted(() => ({
  head: '',
  remote: new Map<string, string>(),
  pushes: [] as string[][],
  prFactsHead: [] as string[],
  origin: '',
}));

vi.mock('./branch-facts.js', async (importActual) => {
  const actual = await importActual<typeof import('./branch-facts.js')>();
  return {
    ...actual,
    execGit: vi.fn(async (cmd: string, args: string[]) => {
      if (cmd !== 'git') throw new Error(`unexpected command ${cmd}`);
      if (args[0] === 'ls-remote') {
        const ref = args[2];
        const sha = repo.remote.get(ref);
        return { stdout: sha ? `${sha}\t${ref}\n` : '', stderr: '' };
      }
      if (args[0] === 'push') {
        repo.pushes.push(args);
        const refspec = args[args.length - 1];
        const [src, dst] = refspec.includes(':') ? refspec.split(':') : [refspec, refspec];
        // A branch-name source pushes whatever the branch points at now.
        const sha = /^[0-9a-f]{40}$/.test(src) ? src : repo.head;
        repo.remote.set(dst.startsWith('refs/heads/') ? dst : `refs/heads/${dst}`, sha);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'config') return { stdout: '', stderr: '' };
      throw new Error(`unexpected git ${args.join(' ')}`);
    }),
    collectPrCommits: vi.fn(async (_wt: string, _base: string, _env: unknown, head = 'HEAD') => {
      repo.prFactsHead.push(head === 'HEAD' ? repo.head : head);
      return [{ subject: `work at ${head === 'HEAD' ? repo.head : head}` }];
    }),
    collectPrDiffStat: vi.fn(async (_wt: string, _base: string, _env: unknown, head = 'HEAD') => {
      repo.prFactsHead.push(head === 'HEAD' ? repo.head : head);
      return ' feat.txt | 1 +';
    }),
    readOriginPushUrls: vi.fn(async () => [repo.origin]),
  };
});
// The worktree status read before the push is git too.
vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: vi.fn(async () => ({ ok: true, changes: { hasUnpushed: true } })),
}));
vi.mock('./pr-summary-llm.js', () => ({ generateLlmPrSummary: vi.fn(async () => null) }));
vi.mock('../native-pr/author-user.js', async (importActual) => {
  const actual = await importActual<typeof import('../native-pr/author-user.js')>();
  return { ...actual, resolveNativePrAuthorUserId: () => '00000000-0000-4000-8000-000000000001' };
});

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
const B = 'b'.repeat(40);
const REBASED = 'c'.repeat(40);

let stmts: Stmts;

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-race-mocked-')));
  stmts = getStmts() as Stmts;
});

interface World {
  project: Project;
  branch: string;
  session: SessionRow;
  run: FinalizeRunRow;
  card: KanbanCardRow;
}

/** A session whose Finalize run passed review and checks on A and parked. */
function parkedRun(): World {
  const projectId = `race-mock-${randomUUID().slice(0, 8)}`;
  const branch = `agent-hub/dev/session-${projectId}`;
  const worktree = mkdtempSync(path.join(tmpdir(), 'race-mock-wt-'));
  repo.head = A;
  repo.remote = new Map([['refs/heads/main', 'base0'.padEnd(40, '0')]]);
  repo.pushes = [];
  repo.prFactsHead = [];
  repo.origin = bareRepoPath(projectId);

  const sessionId = randomUUID();
  stmts.createSession.run(sessionId, 'dev', 'Worker', 'claude-code', 'sonnet', 1, 0, 1);
  stmts.updateSessionWorktreePath.run(worktree, branch, sessionId);
  const runId = randomUUID();
  stmts.insertFinalizeRun.run(
    runId,
    'card-b',
    sessionId,
    projectId,
    branch,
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
    project: { id: projectId, name: projectId, gitHost: 'agenthub' } as Project,
    branch,
    session: stmts.getSession.get(sessionId) as SessionRow,
    run: stmts.getFinalizeRun.get(runId) as FinalizeRunRow,
    card: { id: 'card-b', title: 'Card B', pr_base_branch: 'main' } as KanbanCardRow,
  };
}

/** The epic: card A merges, card B is this session. Git is fake; the run table is real. */
function siblingRebaser(w: World) {
  const epic = { id: 'epic-1', board_id: 'board-1', manager_session_id: null };
  const cards = [
    { id: 'card-a', title: 'Card A', epic_id: 'epic-1', column_id: 'done', session_id: null },
    { id: 'card-b', title: 'Card B', epic_id: 'epic-1', column_id: 'ip', session_id: w.session.id },
  ];
  const runGit = vi.fn(async (_cwd: string, args: string[]) => {
    if (args[0] === 'fetch' || args[0] === 'status') return '';
    if (args[0] === 'merge-base') return 'base0';
    if (args[0] === 'rev-parse') return 'base1';
    throw new Error(`unexpected git ${args.join(' ')}`);
  });
  const rebase = vi.fn(async () => {
    repo.head = REBASED;
    return { kind: 'rebased' as const, commitsBehind: 1 };
  });
  const rebaser = createEpicSiblingRebaser({
    stmts: {
      getKanbanCard: { get: (id: string) => cards.find((c) => c.id === id) },
      getKanbanEpic: { get: (id: string) => (id === epic.id ? epic : undefined) },
      getSession: stmts.getSession,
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
    runGit,
    rebase,
  });
  return { rebaser, rebase };
}

function nativePr() {
  const createOrGetOpenPr = vi.fn((args: { project: Project }) => ({
    row: { number: 1 },
    prUrl: `/projects/${args.project.id}/pulls/1`,
    created: true,
  }));
  return { service: { createOrGetOpenPr } as unknown as NativePrService, createOrGetOpenPr };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Finalize push racing a sibling merge (git mocked)', () => {
  it('pushes the recorded commit and the land guard accepts it', async () => {
    const w = parkedRun();
    const { rebaser, rebase } = siblingRebaser(w);
    const { service, createOrGetOpenPr } = nativePr();

    // Another card merges between checks and push: the rebase waits.
    expect((await rebaser.onCardMerged('card-a')).get(w.session.id)).toBe('deferred');
    expect(rebase).not.toHaveBeenCalled();
    expect(repo.head).toBe(A);

    const outcome = await runFinalizePush({
      deps: { stmts, broadcast: vi.fn(), config: {}, findAgent: vi.fn() } as unknown as RouteDeps,
      project: w.project,
      run: w.run,
      card: w.card,
      session: w.session,
      automated: true,
      cardLifecycle: NOOP_CARD_LIFECYCLE,
      resolveCurrentBranch: async () => w.branch,
      // The gate reads A; the branch then moves to B before the push runs.
      resolveHeadSha: async () => {
        const read = repo.head;
        repo.head = B;
        return read;
      },
      pushAndCreatePr: createPushAndCreatePr({
        config: { openaiApiKey: null } as never,
        nativePr: service,
      }),
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(repo.pushes).toHaveLength(1);
    expect(repo.pushes[0]).toEqual([
      'push',
      `--force-with-lease=${w.branch}:`,
      'origin',
      `${A}:refs/heads/${w.branch}`,
    ]);
    const remote = repo.remote.get(`refs/heads/${w.branch}`);
    const recorded = (stmts.getFinalizeRun.get(w.run.id) as FinalizeRunRow).pushed_head_sha;
    expect(remote).toBe(A);
    expect(recorded).toBe(A);
    expect(repo.prFactsHead).toEqual([A, A]);
    expect(createOrGetOpenPr.mock.calls[0][0]).toMatchObject({ headSha: A });
    expect(headPushRefusal(stmts, w.project.id, remote)).toBeNull();

    // Pushed: later merges leave the session alone.
    expect((await rebaser.onCardMerged('card-a')).get(w.session.id)).toBe('skipped');
    expect(rebase).not.toHaveBeenCalled();
  });

  it('refuses to land a remote head the run did not record', async () => {
    const w = parkedRun();
    stmts.setFinalizeRunPushedHeadSha.run(A, w.run.id);
    stmts.markFinalizeRunPushed.run(w.run.id);

    expect(headPushRefusal(stmts, w.project.id, A)).toBeNull();
    expect(headPushRefusal(stmts, w.project.id, B)).toBe(
      `no Finalize push of ${B.slice(0, 12)} is on record; merge it by hand`,
    );
  });
});
