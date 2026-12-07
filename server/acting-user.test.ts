import { describe, it, expect, vi } from 'vitest';
import { resolveActingUserId } from './acting-user.js';
import { AGENT_HUB_SESSION_ID_HEADER } from './kanban-caller-session.js';

vi.mock('./session-ownership.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-ownership.js')>();
  return {
    ...actual,
    getSessionOwner: (id: string) => `owner-of-${id}`,
  };
});

describe('resolveActingUserId', () => {
  const req = (opts: { header?: string; userId?: string; spawn?: string }) =>
    ({
      get: (name: string) =>
        name.toLowerCase() === AGENT_HUB_SESSION_ID_HEADER ? opts.header : undefined,
      authUserId: opts.userId,
      authSpawnSessionId: opts.spawn,
    }) as unknown as import('express').Request;

  it('uses the signed-in user and ignores the session header', () => {
    expect(resolveActingUserId(req({ userId: 'u1', header: 's1' }), 's2')).toBe('u1');
  });

  it('falls back to the session owner with resolveCardSessionId precedence', () => {
    expect(resolveActingUserId(req({ header: 'h', spawn: 'sp' }), 'b')).toBe('owner-of-b');
    expect(resolveActingUserId(req({ header: 'h', spawn: 'sp' }), undefined)).toBe('owner-of-h');
    expect(resolveActingUserId(req({ spawn: 'sp' }), undefined)).toBe('owner-of-sp');
  });

  it('returns null with no user and no session', () => {
    expect(resolveActingUserId(req({}), undefined)).toBeNull();
    expect(resolveActingUserId(req({ header: 'h' }), null)).toBeNull();
  });
});
