import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetBranchFollowForTests,
  followCheckedOutBranch,
  reserveBranch,
  resolveSessionEffectiveBase,
  takeBranchFollowNotice,
  type BranchFollowDeps,
} from './session-branch-follow.js';
import type { SessionWorktreeIo } from './session-env/worktree-io.js';
import {
  releaseSessionWorktreeLock,
  setSessionWorktreeLockReleasedHook,
  tryAcquireSessionWorktreeLock,
} from './session-worktree-lock.js';

type Row = {
  id: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_checkout_branch?: string | null;
  pr_base_branch?: string | null;
  deleted_at: string | null;
};

function fakeIo(head: string | null, defaultBranch = 'main'): SessionWorktreeIo {
  const git = vi.fn(async (args: string[]) => {
    if (args[0] === 'symbolic-ref' && args.includes('HEAD')) {
      return head
        ? { stdout: `${head}\n`, stderr: '', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 1 };
    }
    if (args[0] === 'symbolic-ref' && args.some((a) => a.includes('origin/HEAD'))) {
      return { stdout: `refs/remotes/origin/${defaultBranch}\n`, stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: 'unsupported', exitCode: 1 };
  });
  return { git } as unknown as SessionWorktreeIo;
}

function setup(rows: Row[], head: string | null) {
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  const messages: Array<{ content: string; metadata: string }> = [];
  const broadcastSession = vi.fn();
  const broadcast = vi.fn();
  const deps: BranchFollowDeps = {
    stmts: {
      getSession: { get: (id: string) => byId.get(id) },
      updateSessionWorktreePath: {
        run: (path: string, branch: string, id: string) => {
          const r = byId.get(id)!;
          r.worktree_path = path;
          r.worktree_branch = branch;
        },
      },
      setSessionWorktreeCheckoutBranch: {
        run: (branch: string, id: string) => {
          byId.get(id)!.worktree_checkout_branch = branch;
        },
      },
      getSessionIdsByWorktreeBranch: {
        all: (branch: string) =>
          [...byId.values()].filter((r) => r.worktree_branch === branch).map((r) => ({ id: r.id })),
      },
      addMessage: {
        run: (...args: unknown[]) => {
          messages.push({ content: args[3] as string, metadata: args[7] as string });
        },
      },
      getMessageById: { get: () => undefined },
    } as unknown as BranchFollowDeps['stmts'],
    broadcast,
    broadcastSession,
    ioFor: async () => fakeIo(head),
  };
  return { deps, byId, messages, broadcastSession };
}

const session = (over: Partial<Row> = {}): Row => ({
  id: 's1',
  worktree_path: '/wt/s1',
  worktree_branch: 'agent-hub/dev/session-s1',
  deleted_at: null,
  ...over,
});

describe('followCheckedOutBranch', () => {
  beforeEach(() => __resetBranchFollowForTests());

  it('records the checked-out branch when the agent switched to a PR branch', async () => {
    const t = setup([session()], 'feature/pet-warning');
    const out = await followCheckedOutBranch('s1', t.deps);
    expect(out).toEqual({
      kind: 'followed',
      from: 'agent-hub/dev/session-s1',
      to: 'feature/pet-warning',
    });
    expect(t.byId.get('s1')!.worktree_branch).toBe('feature/pet-warning');
    expect(t.byId.get('s1')!.worktree_checkout_branch).toBe('feature/pet-warning');
    expect(t.broadcastSession).toHaveBeenCalledOnce();
    expect(t.messages[0].content).toContain('now follows branch `feature/pet-warning`');
    expect(takeBranchFollowNotice('s1')).toContain('feature/pet-warning');
    expect(takeBranchFollowNotice('s1')).toBeNull();
  });

  it('does nothing when HEAD is still the stored branch', async () => {
    const t = setup([session()], 'agent-hub/dev/session-s1');
    expect(await followCheckedOutBranch('s1', t.deps)).toEqual({
      kind: 'unchanged',
      branch: 'agent-hub/dev/session-s1',
    });
    expect(t.messages).toHaveLength(0);
    expect(t.broadcastSession).not.toHaveBeenCalled();
  });

  it('leaves the session alone on a detached HEAD', async () => {
    const t = setup([session()], null);
    expect(await followCheckedOutBranch('s1', t.deps)).toEqual({ kind: 'detached' });
    expect(t.byId.get('s1')!.worktree_branch).toBe('agent-hub/dev/session-s1');
  });

  it('refuses the default branch and keeps shipping the stored one', async () => {
    const t = setup([session()], 'main');
    const out = await followCheckedOutBranch('s1', t.deps);
    expect(out).toMatchObject({ kind: 'refused', reason: 'base', branch: 'main' });
    expect(t.byId.get('s1')!.worktree_branch).toBe('agent-hub/dev/session-s1');
    expect(t.messages[0].content).toContain('the base branch');
  });

  it('refuses the session PR base branch', async () => {
    const t = setup([session({ pr_base_branch: 'release/2.0' })], 'release/2.0');
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'refused',
      reason: 'base',
    });
  });

  it('refuses a branch another live session holds, but not an archived one', async () => {
    const other = session({ id: 's2', worktree_path: '/wt/s2', worktree_branch: 'feature/x' });
    const t = setup([session(), other], 'feature/x');
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'refused',
      reason: 'held',
      heldBy: 's2',
    });

    const archived = setup(
      [session(), { ...other, deleted_at: '2026-12-01 00:00:00' }],
      'feature/x',
    );
    expect(await followCheckedOutBranch('s1', archived.deps)).toMatchObject({
      kind: 'followed',
      to: 'feature/x',
    });
  });

  it('ignores a session on the same branch name in another repository', async () => {
    const other = session({ id: 's2', worktree_path: '/wt/s2', worktree_branch: 'feature/x' });
    const t = setup([session(), other], 'feature/x');
    const repos: Record<string, string> = { s1: 'github:acme/web', s2: 'github:acme/api' };
    t.deps.repoKeyOf = (row) => repos[row.id];
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'followed',
      to: 'feature/x',
    });

    // Same repository under two projects: still held.
    const shared = setup([session(), other], 'feature/x');
    shared.deps.repoKeyOf = () => 'github:acme/web';
    expect(await followCheckedOutBranch('s1', shared.deps)).toMatchObject({
      kind: 'refused',
      reason: 'held',
    });
  });

  it('refuses a branch another session is in the middle of taking, until it releases', async () => {
    const other = session({ id: 's2', worktree_path: '/wt/s2', worktree_branch: 'agent-hub/s2' });
    const t = setup([session(), other], 'feature/taking');
    const reservation = reserveBranch(t.deps.stmts, 's2', 'feature/taking', () => 'repo');
    expect(reservation.ok).toBe(true);
    expect(reserveBranch(t.deps.stmts, 's1', 'feature/taking', () => 'repo')).toEqual({
      ok: false,
      heldBy: 's2',
    });
    t.deps.repoKeyOf = () => 'repo';
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'refused',
      reason: 'held',
      heldBy: 's2',
    });

    if (reservation.ok) reservation.release();
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({ kind: 'followed' });
  });

  it('holds the worktree lock while branch resolution is pending, so a switch waits', async () => {
    const t = setup([session()], 'feature/a');
    let resolveDefault!: () => void;
    const defaultPending = new Promise<void>((r) => {
      resolveDefault = r;
    });
    const io = fakeIo('feature/a');
    const realGit = io.git;
    (io as { git: SessionWorktreeIo['git'] }).git = async (args, opts) => {
      if (args.some((a) => a.includes('origin/HEAD'))) await defaultPending;
      return realGit(args, opts);
    };
    t.deps.ioFor = async () => io;

    const follow = followCheckedOutBranch('s1', t.deps);
    // A picker switch attempted mid-follow is refused, as for any lock holder.
    expect(tryAcquireSessionWorktreeLock('s1', 'branch-switch')).toBe(false);

    resolveDefault();
    expect(await follow).toMatchObject({ kind: 'followed', to: 'feature/a' });
    expect(tryAcquireSessionWorktreeLock('s1', 'branch-switch')).toBe(true);
    releaseSessionWorktreeLock('s1', 'branch-switch');
  });

  it('waits for an in-flight switch, then reads HEAD fresh instead of overwriting it', async () => {
    let head = 'feature/a';
    const t = setup([session()], head);
    t.deps.ioFor = async () => fakeIo(head);
    expect(tryAcquireSessionWorktreeLock('s1', 'branch-switch')).toBe(true);

    const follow = followCheckedOutBranch('s1', t.deps);
    // The switch moves the worktree to B and records it, then releases.
    head = 'feature/b';
    t.byId.get('s1')!.worktree_branch = 'feature/b';
    releaseSessionWorktreeLock('s1', 'branch-switch');

    expect(await follow).toEqual({ kind: 'unchanged', branch: 'feature/b' });
    expect(t.byId.get('s1')!.worktree_branch).toBe('feature/b');
    expect(t.broadcastSession).not.toHaveBeenCalled();
  });

  it('lets only one of two concurrent follows in a repository take the same branch', async () => {
    const other = session({ id: 's2', worktree_path: '/wt/s2', worktree_branch: 'agent-hub/s2' });
    const t = setup([session(), other], 'feature/x');
    t.deps.repoKeyOf = () => 'repo';
    let openGate!: () => void;
    const gate = new Promise<void>((r) => {
      openGate = r;
    });
    t.deps.ioFor = async () => {
      const io = fakeIo('feature/x');
      const realGit = io.git;
      (io as { git: SessionWorktreeIo['git'] }).git = async (args, opts) => {
        // Both follows reach default-branch resolution, then continue together.
        if (args.some((a) => a.includes('origin/HEAD'))) await gate;
        return realGit(args, opts);
      };
      return io;
    };

    const first = followCheckedOutBranch('s1', t.deps);
    const second = followCheckedOutBranch('s2', t.deps);
    openGate();
    const outcomes = await Promise.all([first, second]);

    expect(outcomes.map((o) => o?.kind).sort()).toEqual(['followed', 'refused']);
    expect([...t.byId.values()].filter((r) => r.worktree_branch === 'feature/x')).toHaveLength(1);
  });

  it('refuses the PR base inherited from the card or epic and keeps the followed branch', async () => {
    const t = setup([session({ pr_base_branch: null })], 'release/3.1');
    t.deps.resolveEffectiveBase = async () => 'release/3.1';
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'refused',
      reason: 'base',
      branch: 'release/3.1',
      kept: 'agent-hub/dev/session-s1',
    });
    expect(t.byId.get('s1')!.worktree_branch).toBe('agent-hub/dev/session-s1');
    expect(t.broadcastSession).not.toHaveBeenCalled();
  });

  it('resolves the effective base from the linked card', async () => {
    const card = { id: 'c1', pr_base_branch: 'release/3.1', epic_id: null };
    const base = await resolveSessionEffectiveBase(
      { getKanbanCardBySession: { get: () => card } } as never,
      session({ pr_base_branch: null }) as never,
    );
    expect(base).toBe('release/3.1');
  });

  it('drains a queued message when the follow releases the lock', async () => {
    const drain = vi.fn();
    setSessionWorktreeLockReleasedHook(drain);
    try {
      const t = setup([session()], 'feature/a');
      const follow = followCheckedOutBranch('s1', t.deps);
      // The turn-end drain runs now, finds the lock held, and leaves the queue.
      expect(tryAcquireSessionWorktreeLock('s1', 'turn-start')).toBe(false);
      await follow;
      await new Promise((r) => setImmediate(r));
      expect(drain).toHaveBeenCalledWith('s1');
    } finally {
      setSessionWorktreeLockReleasedHook(null);
    }
  });

  it('follows a PR branch whose session Finalize already pushed (it no longer owns it)', async () => {
    const pushed = session({ id: 's2', worktree_path: '/wt/s2', worktree_branch: 'feature/pr' });
    const t = setup([session(), pushed], 'feature/pr');
    Object.assign(t.deps.stmts, {
      getPushedFinalizeRunForSession: {
        get: (id: string) => (id === 's2' ? { status: 'pushed' } : undefined),
      },
    });
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'followed',
      to: 'feature/pr',
    });
  });

  it('reports a recorded branch another live session also holds instead of accepting it', async () => {
    const other = session({ id: 's2', worktree_path: '/wt/s2', worktree_branch: 'feature/dup' });
    const t = setup([session({ worktree_branch: 'feature/dup' }), other], 'feature/dup');
    expect(await followCheckedOutBranch('s1', t.deps)).toMatchObject({
      kind: 'refused',
      reason: 'held',
      branch: 'feature/dup',
      kept: 'feature/dup',
      heldBy: 's2',
    });
    expect(t.messages[0].content).toContain('also belongs to another session');
  });

  it('posts a repeated refusal only once', async () => {
    const t = setup([session()], 'main');
    await followCheckedOutBranch('s1', t.deps);
    await followCheckedOutBranch('s1', t.deps);
    expect(t.messages).toHaveLength(1);
  });
});
