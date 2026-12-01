import { describe, it, expect, vi, beforeEach } from 'vitest';

const owners = vi.hoisted(() => ({ bySession: {} as Record<string, string | null> }));
const tokens = vi.hoisted(() => ({ byUser: {} as Record<string, string | null> }));

vi.mock('./session-ownership.js', () => ({
  getSessionOwner: (sessionId: string) => owners.bySession[sessionId] ?? null,
}));
vi.mock('./users-store.js', () => ({
  getUserOnePasswordAuth: (userId: string) => {
    if (userId === 'boom') throw new Error('db locked');
    return userId in tokens.byUser ? { apiKey: tokens.byUser[userId], updatedAt: null } : null;
  },
}));

const { sessionOwnerHasOnePassword } = await import('./onepassword-session.js');

describe('sessionOwnerHasOnePassword', () => {
  beforeEach(() => {
    owners.bySession = { 's-alice': 'alice', 's-bob': 'bob', 's-boom': 'boom', 's-none': null };
    tokens.byUser = { alice: 'ops_alice', bob: null };
  });

  it("is true only when the session's owner stored a token", () => {
    expect(sessionOwnerHasOnePassword('s-alice')).toBe(true);
    expect(sessionOwnerHasOnePassword('s-bob')).toBe(false);
  });

  it('is false without a session, an owner, or a readable row', () => {
    expect(sessionOwnerHasOnePassword(undefined)).toBe(false);
    expect(sessionOwnerHasOnePassword('s-none')).toBe(false);
    expect(sessionOwnerHasOnePassword('s-unknown')).toBe(false);
    expect(sessionOwnerHasOnePassword('s-boom')).toBe(false);
  });

  it('ignores a host OP_SERVICE_ACCOUNT_TOKEN', () => {
    const prev = process.env.OP_SERVICE_ACCOUNT_TOKEN;
    process.env.OP_SERVICE_ACCOUNT_TOKEN = 'ops_host';
    try {
      expect(sessionOwnerHasOnePassword('s-bob')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
      else process.env.OP_SERVICE_ACCOUNT_TOKEN = prev;
    }
  });
});
