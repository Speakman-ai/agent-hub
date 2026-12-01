import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionWorktreeIoFor, setSessionWorktreeIoResolver } from './session-worktree-io.js';
import { HostWorktreeIo } from './session-env/worktree-io.js';
import { fakeHostSharedIo } from './test/fake-worktree-io.js';

afterEach(() => {
  setSessionWorktreeIoResolver(null);
});

describe('sessionWorktreeIoFor', () => {
  it('falls back to the host path when no resolver is installed', async () => {
    const io = await sessionWorktreeIoFor('sess-1', '/wt');
    expect(io).toBeInstanceOf(HostWorktreeIo);
    expect(io.sharing).toBe('host-shared');
    expect(io.hostPath).toBe('/wt');
  });

  it('prefers the installed resolver', async () => {
    const resolved = fakeHostSharedIo();
    setSessionWorktreeIoResolver(async () => resolved);
    const io = await sessionWorktreeIoFor('sess-1', '/other');
    expect(io).toBe(resolved);
  });

  it('passes the session id through to the resolver', async () => {
    const resolver = vi.fn(async () => null);
    setSessionWorktreeIoResolver(resolver);
    await sessionWorktreeIoFor('sess-42', '/wt');
    expect(resolver).toHaveBeenCalledWith('sess-42');
  });

  it('falls back when the resolver has no env for the session', async () => {
    setSessionWorktreeIoResolver(async () => null);
    const io = await sessionWorktreeIoFor('sess-1', '/wt');
    expect(io.hostPath).toBe('/wt');
  });

  // A resolver that cannot reach the env must surface, not degrade into a
  // plausible answer from whatever path the caller held.
  it('propagates a resolver failure instead of falling back to the host path', async () => {
    setSessionWorktreeIoResolver(async () => {
      throw new Error('env failed to start');
    });
    await expect(sessionWorktreeIoFor('sess-1', '/wt')).rejects.toThrow('env failed to start');
  });
});
