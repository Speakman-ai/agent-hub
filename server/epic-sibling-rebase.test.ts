import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createEpicSiblingRebaser,
  initEpicSiblingRebase,
  observeBroadcastForEpicSiblingRebase,
  type EpicSiblingRebaseDeps,
  type SiblingRebaseStmts,
} from './epic-sibling-rebase.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from './session-worktree-lock.js';
import { beginFinalizeForSession } from './on-demand-review/finalize-hook.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'epic-rebase-'));
  dirs.push(d);
  return d;
}

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = 'Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
  process.env.GIT_COMMITTER_NAME = 'Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@example.com';
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A bare origin with `main`, a writer clone, and a session clone on its own branch. */
function setupRepos(): { origin: string; writer: string; session: string } {
  const origin = tmp();
  git(origin, 'init', '--bare', '-b', 'main');
  const writer = tmp();
  git(writer, 'clone', origin, '.');
  git(writer, 'checkout', '-b', 'main');
  writeFileSync(join(writer, 'shared.txt'), 'one\n');
  writeFileSync(join(writer, 'other.txt'), 'a\n');
  git(writer, 'add', '.');
  git(writer, 'commit', '-m', 'init');
  git(writer, 'push', 'origin', 'main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const session = tmp();
  git(session, 'clone', origin, '.');
  git(session, 'checkout', '-b', 'agent-hub/dev/session-b');
  return { origin, writer, session };
}

function commit(cwd: string, file: string, content: string, msg: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', msg);
}

const EPIC = { id: 'epic-1', board_id: 'board-1', manager_session_id: null, pr_base_branch: null };
const COLS = [
  { id: 'col-ip', name: 'In Progress' },
  { id: 'col-done', name: 'Done' },
];

interface Fixture {
  deps: EpicSiblingRebaseDeps;
  /** The sibling's latest Finalize run, as the run table reads it. */
  finalize: { run: { id: string; status: string } | null };
  messages: Array<{ sessionId: string; content: string }>;
  dispatched: Array<{ sessionId: string; content: string }>;
  activeProcesses: Map<string, unknown>;
}

function fixture(
  sessionPath: string,
  opts: {
    siblingBase?: string | null;
    mergedEpic?: string | null;
    sibling?: Record<string, unknown>;
    queued?: number;
    mergedBase?: string | null;
  } = {},
): Fixture {
  const sessions: Record<string, Record<string, unknown>> = {
    'sess-a': {
      id: 'sess-a',
      agent_id: 'dev',
      deleted_at: null,
      use_worktree: 1,
      worktree_path: null,
    },
    'sess-b': {
      id: 'sess-b',
      agent_id: 'dev',
      deleted_at: null,
      use_worktree: 1,
      worktree_path: sessionPath,
      pr_base_branch: opts.siblingBase ?? null,
      ...opts.sibling,
    },
  };
  const cards = [
    {
      id: 'card-a',
      title: 'Card A',
      epic_id: opts.mergedEpic === undefined ? 'epic-1' : opts.mergedEpic,
      column_id: 'col-done',
      session_id: 'sess-a',
      pr_base_branch: opts.mergedBase ?? null,
    },
    {
      id: 'card-b',
      title: 'Card B',
      epic_id: 'epic-1',
      column_id: 'col-ip',
      session_id: 'sess-b',
      pr_base_branch: null,
    },
  ];
  const messages: Fixture['messages'] = [];
  const dispatched: Fixture['dispatched'] = [];
  const activeProcesses = new Map<string, unknown>();
  const finalize: Fixture['finalize'] = { run: null };
  const forSibling = (id: string) => (id === 'sess-b' ? finalize.run : null);
  const stmts = {
    getUnfinishedFinalizeRunForSession: {
      get: (id: string) => {
        const run = forSibling(id);
        return run && !['pushed', 'failed', 'cancelled'].includes(run.status) ? run : undefined;
      },
    },
    getPushedFinalizeRunForSession: {
      get: (id: string) => {
        const run = forSibling(id);
        return run?.status === 'pushed' ? run : undefined;
      },
    },
    getKanbanCard: { get: (id: string) => cards.find((c) => c.id === id) },
    getKanbanEpic: { get: (id: string) => (id === EPIC.id ? EPIC : undefined) },
    getSession: { get: (id: string) => sessions[id] },
    getKanbanColumns: { all: () => COLS },
    getKanbanCardsByEpic: { all: (id: string) => cards.filter((c) => c.epic_id === id) },
    getActiveTask: { get: () => undefined },
    countQueuedMessages: { get: () => ({ n: opts.queued ?? 0 }) },
    addMessage: {
      run: (_id: string, sessionId: string, _role: string, content: string) => {
        messages.push({ sessionId, content });
      },
    },
    touchSession: { run: () => undefined },
  } as unknown as SiblingRebaseStmts;
  const deps: EpicSiblingRebaseDeps = {
    stmts,
    activeProcesses,
    broadcast: vi.fn(),
    dispatchChat: (msg) => {
      dispatched.push({ sessionId: msg.sessionId, content: msg.content });
    },
    drainQueue: vi.fn(),
  };
  return { deps, messages, dispatched, activeProcesses, finalize };
}

describe('epic sibling rebase', () => {
  it('rebases an idle clean sibling without starting a turn', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);

    const results = await createEpicSiblingRebaser(f.deps).onCardMerged('card-a');

    expect(results.get('sess-b')).toBe('rebased');
    expect(git(session, 'merge-base', 'HEAD', 'origin/main')).toBe(
      git(writer, 'rev-parse', 'HEAD'),
    );
    expect(f.messages[0]?.content).toContain('Rebased this session');
    expect(f.dispatched).toHaveLength(0);
    expect(f.deps.drainQueue).toHaveBeenCalledWith('sess-b');
  });

  it('defers a sibling with a running turn and rebases it on the turn tail', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.activeProcesses.set('sess-b', {});
    const rebaser = createEpicSiblingRebaser(f.deps);

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');
    expect(rebaser.pendingSessionIds()).toEqual(['sess-b']);
    expect(git(session, 'merge-base', 'HEAD', 'origin/main')).not.toBe(
      git(writer, 'rev-parse', 'HEAD'),
    );

    expect(await rebaser.onTurnTail('sess-b')).toBe('rebased');
    expect(rebaser.pendingSessionIds()).toEqual([]);
    expect(await rebaser.onTurnTail('sess-b')).toBeNull();
  });

  it('aborts a conflicting rebase and wakes the agent', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'shared.txt', 'session\n', 'session edit');
    commit(writer, 'shared.txt', 'upstream\n', 'card A edit');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);

    const results = await createEpicSiblingRebaser(f.deps).onCardMerged('card-a');

    expect(results.get('sess-b')).toBe('conflict-woken');
    expect(existsSync(join(session, '.git', 'rebase-merge'))).toBe(false);
    expect(git(session, 'status', '--porcelain')).toBe('');
    expect(f.dispatched).toHaveLength(1);
    expect(f.dispatched[0]?.content).toContain('conflicts');
  });

  it('wakes a dirty sibling only when its files overlap the merge', async () => {
    const { writer, session } = setupRepos();
    writeFileSync(join(session, 'shared.txt'), 'uncommitted\n');
    commit(writer, 'shared.txt', 'upstream\n', 'card A edit');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);

    const results = await createEpicSiblingRebaser(f.deps).onCardMerged('card-a');

    expect(results.get('sess-b')).toBe('dirty-woken');
    expect(f.dispatched[0]?.content).toContain('shared.txt');
    expect(git(session, 'status', '--porcelain')).toContain('shared.txt');
  });

  it('wakes a dirty sibling for an older base change it never absorbed', async () => {
    const { writer, session } = setupRepos();
    // An earlier base commit touches shared.txt; the session has not rebased since.
    commit(writer, 'shared.txt', 'older upstream\n', 'direct commit to main');
    git(writer, 'push', 'origin', 'main');
    writeFileSync(join(session, 'shared.txt'), 'uncommitted\n');
    // The merge that triggers the signal touches a different file.
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'dirty-woken',
    );
    expect(f.dispatched[0]?.content).toContain('shared.txt');
    expect(f.dispatched[0]?.content).not.toContain('other.txt');
  });

  it('counts untracked files as overlap', async () => {
    const { writer, session } = setupRepos();
    writeFileSync(join(session, 'new.txt'), 'mine\n');
    commit(writer, 'new.txt', 'theirs\n', 'card A adds new.txt');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'dirty-woken',
    );
  });

  it('leaves a dirty sibling alone when nothing overlaps', async () => {
    const { writer, session } = setupRepos();
    writeFileSync(join(session, 'mine.txt'), 'uncommitted\n');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);

    const results = await createEpicSiblingRebaser(f.deps).onCardMerged('card-a');

    expect(results.get('sess-b')).toBe('dirty-skipped');
    expect(f.dispatched).toHaveLength(0);
    expect(f.messages).toHaveLength(0);
  });

  it('skips siblings on a different base and cards outside an epic', async () => {
    const { session } = setupRepos();
    const other = fixture(session, { siblingBase: 'release' });
    expect((await createEpicSiblingRebaser(other.deps).onCardMerged('card-a')).size).toBe(0);

    const noEpic = fixture(session, { mergedEpic: null });
    expect((await createEpicSiblingRebaser(noEpic.deps).onCardMerged('card-a')).size).toBe(0);
  });

  it.each([
    ['unset merged base, sibling set to the default', { siblingBase: 'main' }],
    ['merged base set to the default, sibling unset', { mergedBase: 'main' }],
  ])('treats an unset base as the repo default: %s', async (_label, opts) => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session, opts);

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'rebased',
    );
    expect(f.messages[0]?.content).toContain('`origin/main`');
  });

  it('never hands an option-like configured base to git', async () => {
    const { session } = setupRepos();
    const f = fixture(session, {
      mergedBase: '--upload-pack=touch /tmp/x',
      siblingBase: '--upload-pack=touch /tmp/x',
    });
    const runGit = vi.fn();
    f.deps.runGit = runGit;
    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).size).toBe(0);
    expect(runGit).not.toHaveBeenCalled();
  });

  it('reports current when the sibling is already on the new tip', async () => {
    const { session } = setupRepos();
    const f = fixture(session);
    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'current',
    );
    expect(f.messages).toHaveLength(0);
  });

  it('runs from the webhook_pr_merged broadcast', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    initEpicSiblingRebase(f.deps);

    observeBroadcastForEpicSiblingRebase({ type: 'kanban_update', cardId: 'card-a' });
    observeBroadcastForEpicSiblingRebase({ type: 'webhook_pr_merged', cardId: 'card-a' });

    await vi.waitFor(() => expect(f.messages).toHaveLength(1));
    expect(f.messages[0]?.content).toContain('Card A');
  });

  it('runs a lock-deferred rebase once the lock is released, without a turn', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    const rebaser = createEpicSiblingRebaser(f.deps);
    expect(tryAcquireSessionWorktreeLock('sess-b', 'finalize')).toBe(true);

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');
    expect(rebaser.lockRetryFor('sess-b')).toBeNull();

    releaseSessionWorktreeLock('sess-b', 'finalize');
    await vi.waitFor(() => expect(rebaser.lockRetryFor('sess-b')).not.toBeNull());
    expect(await rebaser.lockRetryFor('sess-b')).toBe('rebased');
    expect(rebaser.pendingSessionIds()).toEqual([]);
    expect(f.dispatched).toHaveLength(0);
    expect(git(session, 'merge-base', 'HEAD', 'origin/main')).toBe(
      git(writer, 'rev-parse', 'HEAD'),
    );
  });

  // The interleaving behind an auto-merge refusal: Finalize held the worktree
  // lock through review and checks, parked at ready to push and let go of the
  // lock; the rebase waiting on that lock moved the branch before the push.
  it('does not rebase a session whose Finalize run parked at ready to push', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    const validated = git(session, 'rev-parse', 'HEAD');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    const rebaser = createEpicSiblingRebaser(f.deps);
    expect(tryAcquireSessionWorktreeLock('sess-b', 'finalize')).toBe(true);
    f.finalize.run = { id: 'run-1', status: 'running' };

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');

    f.finalize.run = { id: 'run-1', status: 'ready_to_push' };
    releaseSessionWorktreeLock('sess-b', 'finalize');
    await new Promise((r) => setTimeout(r, 20));

    expect(git(session, 'rev-parse', 'HEAD')).toBe(validated);
    expect(f.messages).toHaveLength(0);
    expect(rebaser.pendingSessionIds()).toEqual(['sess-b']);

    // A turn tail while the run is still parked keeps waiting.
    expect(await rebaser.onTurnTail('sess-b')).toBe('deferred');
    expect(git(session, 'rev-parse', 'HEAD')).toBe(validated);

    // The run failed and the agent took a turn: now the session follows main.
    f.finalize.run = { id: 'run-1', status: 'failed' };
    expect(await rebaser.onTurnTail('sess-b')).toBe('rebased');
  });

  it('defers when a Finalize run appears while the rebase waits for the lock', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    const before = git(session, 'rev-parse', 'HEAD');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    const rebaser = createEpicSiblingRebaser(f.deps);
    expect(tryAcquireSessionWorktreeLock('sess-b', 'turn-start')).toBe(true);

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');
    f.finalize.run = { id: 'run-1', status: 'ready_to_push' };
    releaseSessionWorktreeLock('sess-b', 'turn-start');

    await vi.waitFor(() => expect(rebaser.lockRetryFor('sess-b')).not.toBeNull());
    expect(await rebaser.lockRetryFor('sess-b')).toBe('deferred');
    expect(git(session, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('never rebases a session that already pushed through Finalize', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    const pushed = git(session, 'rev-parse', 'HEAD');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.finalize.run = { id: 'run-1', status: 'pushed' };
    const rebaser = createEpicSiblingRebaser(f.deps);

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('skipped');
    expect(rebaser.pendingSessionIds()).toEqual([]);
    expect(git(session, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(f.messages).toHaveLength(0);
  });

  it.each([
    ['its base moves to another branch', { pr_base_branch: 'release' }],
    ['it starts a retarget', { pr_base_pending_from: 'main' }],
    ['it is archived', { deleted_at: '2026-12-04 00:00:00' }],
  ])('drops a deferred turn-tail rebase when %s meanwhile', async (_label, change) => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    const before = git(session, 'rev-parse', 'HEAD');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.activeProcesses.set('sess-b', {});
    const rebaser = createEpicSiblingRebaser(f.deps);
    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');

    Object.assign(f.deps.stmts.getSession.get('sess-b') as object, change);
    f.activeProcesses.delete('sess-b');

    expect(await rebaser.onTurnTail('sess-b')).toBeNull();
    expect(git(session, 'rev-parse', 'HEAD')).toBe(before);
    expect(f.messages).toHaveLength(0);
  });

  it('drops a lock-deferred rebase when the base moved before the lock was released', async () => {
    const { writer, session } = setupRepos();
    commit(session, 'mine.txt', 'mine\n', 'session work');
    const before = git(session, 'rev-parse', 'HEAD');
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    const rebaser = createEpicSiblingRebaser(f.deps);
    expect(tryAcquireSessionWorktreeLock('sess-b', 'target-branch')).toBe(true);
    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');

    Object.assign(f.deps.stmts.getSession.get('sess-b') as object, { pr_base_branch: 'release' });
    releaseSessionWorktreeLock('sess-b', 'target-branch');
    await vi.waitFor(() => expect(rebaser.lockRetryFor('sess-b')).not.toBeNull());

    expect(await rebaser.lockRetryFor('sess-b')).toBeNull();
    expect(git(session, 'rev-parse', 'HEAD')).toBe(before);
    expect(rebaser.pendingSessionIds()).toEqual([]);
  });

  it('defers a sibling with queued messages to its next turn tail', async () => {
    const { writer, session } = setupRepos();
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session, { queued: 1 });
    const rebaser = createEpicSiblingRebaser(f.deps);

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');
    expect(f.deps.drainQueue).not.toHaveBeenCalled();
    expect(await rebaser.onTurnTail('sess-b')).toBe('rebased');
  });

  it.each([
    ['fetch', 'skipped'],
    ['merge-base', 'skipped'],
    ['status', 'skipped'],
  ])('skips when git %s fails', async (failing, expected) => {
    const { writer, session } = setupRepos();
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.deps.runGit = async (cwd, args) => {
      if (args[0] === failing) throw new Error(`${failing} failed`);
      return git(cwd, ...args);
    };

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      expected,
    );
    expect(f.dispatched).toHaveLength(0);
  });

  it('does not wake a dirty sibling when the overlap diff fails', async () => {
    const { writer, session } = setupRepos();
    writeFileSync(join(session, 'shared.txt'), 'uncommitted\n');
    commit(writer, 'shared.txt', 'upstream\n', 'card A edit');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.deps.runGit = async (cwd, args) => {
      if (args[0] === 'diff') throw new Error('diff failed');
      return git(cwd, ...args);
    };

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'dirty-skipped',
    );
    expect(f.dispatched).toHaveLength(0);
  });

  it.each([
    [{ kind: 'noop' } as const, 'current'],
    [{ kind: 'skipped', reason: 'drift check failed' } as const, 'skipped'],
  ])('maps a %o rebase outcome', async (outcome, expected) => {
    const { writer, session } = setupRepos();
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.deps.rebase = vi.fn().mockResolvedValue(outcome);

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      expected,
    );
    expect(f.messages).toHaveLength(0);
  });

  it('releases the lock when the rebase throws', async () => {
    const { writer, session } = setupRepos();
    commit(writer, 'other.txt', 'b\n', 'card A');
    git(writer, 'push', 'origin', 'main');
    const f = fixture(session);
    f.deps.rebase = vi.fn().mockRejectedValue(new Error('boom'));

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'skipped',
    );
    expect(tryAcquireSessionWorktreeLock('sess-b', 'finalize')).toBe(true);
    releaseSessionWorktreeLock('sess-b', 'finalize');
  });
});

describe('epic sibling rebase on a desktop machine', () => {
  const DESKTOP = {
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
    worktree_path: null,
    use_worktree: 0,
  };
  const state = { branch: 'b', headSha: 'abc', dirtyFiles: [] as string[] };

  function desktopFixture(outcome: unknown, defaultBranch: string | null = 'trunk') {
    const f = fixture('/unused', { sibling: DESKTOP });
    const rebase = vi.fn().mockResolvedValue(outcome);
    f.deps.desktop = { rebase, defaultBranch: vi.fn().mockResolvedValue(defaultBranch) };
    return { f, rebase };
  }

  it.each([
    [{ ok: true, state: { ...state, rebase: 'rebased' } }, 'rebased', 1, 0],
    [{ ok: true, state: { ...state, rebase: 'up_to_date' } }, 'current', 0, 0],
    [
      { ok: true, state: { ...state, rebase: 'conflict', conflictFiles: ['shared.txt'] } },
      'conflict-woken',
      1,
      1,
    ],
    [
      { ok: false, code: 'dirty', message: 'd', state: { ...state, overlapFiles: ['shared.txt'] } },
      'dirty-woken',
      1,
      1,
    ],
    [
      { ok: false, code: 'dirty', message: 'd', state: { ...state, overlapFiles: [] } },
      'dirty-skipped',
      0,
      0,
    ],
    [{ ok: false, code: 'dirty', message: 'older app', state }, 'dirty-skipped', 0, 0],
    [{ ok: false, code: 'offline', message: 'offline' }, 'skipped', 0, 0],
  ])('maps machine outcome %o', async (outcome, expected, notes, wakes) => {
    const { f, rebase } = desktopFixture(outcome);

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      expected,
    );
    expect(rebase).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-b' }), 'trunk');
    expect(f.messages).toHaveLength(notes);
    expect(f.dispatched).toHaveLength(wakes);
    if (wakes) expect(f.dispatched[0]?.content).toContain('shared.txt');
  });

  it('names the resolved default branch in a null-base conflict', async () => {
    const { f } = desktopFixture({
      ok: true,
      state: { ...state, rebase: 'conflict', conflictFiles: ['a.ts'] },
    });

    await createEpicSiblingRebaser(f.deps).onCardMerged('card-a');

    expect(f.dispatched[0]?.content).toContain('origin/trunk');
    expect(f.messages[0]?.content).toContain('`origin/trunk`');
    for (const text of [f.dispatched[0]?.content, f.messages[0]?.content]) {
      expect(text).not.toContain('default branch');
    }
  });

  it.each([
    ['unset merged base, sibling set to the default', { siblingBase: 'trunk' }],
    ['merged base set to the default, sibling unset', { mergedBase: 'trunk' }],
    ['both unset', {}],
  ])('matches a desktop sibling on the resolved default: %s', async (_label, opts) => {
    const f = fixture('/unused', { sibling: DESKTOP, ...opts });
    const rebase = vi.fn().mockResolvedValue({ ok: true, state: { ...state, rebase: 'rebased' } });
    const defaultBranch = vi.fn().mockResolvedValue('trunk');
    f.deps.desktop = { rebase, defaultBranch };

    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
      'rebased',
    );
    expect(rebase).toHaveBeenCalledWith(expect.anything(), 'trunk');
    // Once per target check: before deferring and again under the worktree lock.
    expect(defaultBranch).toHaveBeenCalledTimes(2);
  });

  it('skips a desktop sibling whose base is not the resolved default', async () => {
    const f = fixture('/unused', { sibling: DESKTOP, siblingBase: 'main' });
    const rebase = vi.fn();
    f.deps.desktop = { rebase, defaultBranch: vi.fn().mockResolvedValue('trunk') };
    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).size).toBe(0);
    expect(rebase).not.toHaveBeenCalled();
  });

  it('falls back to main when the default branch is unknown', async () => {
    const { f, rebase } = desktopFixture(
      { ok: true, state: { ...state, rebase: 'rebased' } },
      null,
    );
    await createEpicSiblingRebaser(f.deps).onCardMerged('card-a');
    expect(rebase).toHaveBeenCalledWith(expect.anything(), 'main');
  });

  it('defers a busy desktop session to its turn tail', async () => {
    const { f, rebase } = desktopFixture({ ok: true, state: { ...state, rebase: 'rebased' } });
    f.activeProcesses.set('sess-b', {});
    const rebaser = createEpicSiblingRebaser(f.deps);

    expect((await rebaser.onCardMerged('card-a')).get('sess-b')).toBe('deferred');
    expect(rebase).not.toHaveBeenCalled();
    expect(await rebaser.onTurnTail('sess-b')).toBe('rebased');
  });

  it('skips a desktop session while its Finalize is starting', async () => {
    const { f, rebase } = desktopFixture({ ok: true, state });
    const release = beginFinalizeForSession('sess-b');
    try {
      expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).get('sess-b')).toBe(
        'skipped',
      );
    } finally {
      release();
    }
    expect(rebase).not.toHaveBeenCalled();
  });

  it('leaves desktop sessions out when no machine rebase is wired', async () => {
    const f = fixture('/unused', { sibling: DESKTOP });
    expect((await createEpicSiblingRebaser(f.deps).onCardMerged('card-a')).size).toBe(0);
  });
});
