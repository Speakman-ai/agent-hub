import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireSessionWorktreeLock,
  releaseSessionWorktreeLock,
  setSessionWorktreeLockReleasedHook,
  tryAcquireSessionWorktreeLock,
} from './session-worktree-lock.js';

const tick = () => new Promise((r) => setImmediate(r));

describe('session worktree lock release hook', () => {
  afterEach(() => setSessionWorktreeLockReleasedHook(null));

  it('drains the queue after a release, on a later tick', async () => {
    const drain = vi.fn();
    setSessionWorktreeLockReleasedHook(drain);
    expect(tryAcquireSessionWorktreeLock('s-hook', 'push')).toBe(true);
    releaseSessionWorktreeLock('s-hook', 'push');
    expect(drain).not.toHaveBeenCalled();
    await tick();
    expect(drain).toHaveBeenCalledWith('s-hook');
  });

  it('runs after a waiter retakes the lock, so the drain sees it held', async () => {
    const lockedWhenDrained: boolean[] = [];
    setSessionWorktreeLockReleasedHook((id) => {
      lockedWhenDrained.push(!tryAcquireSessionWorktreeLock(id, 'turn-start'));
    });
    expect(tryAcquireSessionWorktreeLock('s-wait', 'branch-follow')).toBe(true);
    const waiter = acquireSessionWorktreeLock('s-wait', 'push');
    releaseSessionWorktreeLock('s-wait', 'branch-follow');
    await waiter;
    await tick();
    expect(lockedWhenDrained[0]).toBe(true);
    releaseSessionWorktreeLock('s-wait', 'push');
  });

  it('leaves the queue to owners that decide when it runs', async () => {
    const drain = vi.fn();
    setSessionWorktreeLockReleasedHook(drain);
    for (const owner of ['workspace-setup', 'finalize', 'branch-switch'] as const) {
      expect(tryAcquireSessionWorktreeLock('s-own', owner)).toBe(true);
      releaseSessionWorktreeLock('s-own', owner);
    }
    await tick();
    expect(drain).not.toHaveBeenCalled();
  });

  it('does nothing for a release by an owner that does not hold the lock', async () => {
    const drain = vi.fn();
    setSessionWorktreeLockReleasedHook(drain);
    releaseSessionWorktreeLock('s-none', 'push');
    await tick();
    expect(drain).not.toHaveBeenCalled();
  });
});
