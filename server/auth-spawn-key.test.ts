import { describe, it, expect, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';

vi.mock('./organization-capabilities.js', () => ({
  isOrganizationCapability: () => false,
  verifyOrganizationCapability: () => null,
  organizationCapabilityAllows: () => false,
}));
vi.mock('./config.js', () => ({ default: { apiKey: 'global-key' } }));
vi.mock('./auth-store.js', () => ({
  getAuthRecord: () => null,
  isAuthConfigured: () => false,
}));
vi.mock('./orgs.js', () => ({
  getActiveOrgId: () => 'default',
  getOrg: (id: string) => ({ id, name: id, mode: 'remote' }),
}));
vi.mock('./users-store.js', () => ({
  getUserById: (id: string) => (id === 'alice' ? { id, username: 'alice' } : null),
  getUserByUsername: () => null,
  getUserCredentialVersion: () => 0,
}));
vi.mock('./memberships-store.js', () => ({ getMembershipRole: () => 'User' }));
vi.mock('./api-keys-store.js', () => ({
  verifyApiKey: (token: string) =>
    token === 'ahub_spawnkey'
      ? { userId: 'alice', keyId: 'k1', name: 'spawn:s-1' }
      : token === 'ahub_personal'
        ? { userId: 'alice', keyId: 'k2', name: 'Desktop app' }
        : token === 'ahub_recovery'
          ? { userId: 'alice', keyId: 'k3', name: 'spawn-recovery (abcd1234)' }
          : null,
}));

const { authenticateWsDetailed, authMiddleware, desktopCallerUserId, isAgentRequest } =
  await import('./auth.js');

const wsReq = (token: string) =>
  ({ url: `/ws?token=${token}`, headers: { host: 'hub' } }) as unknown as IncomingMessage;

function rest(token: string): Request {
  const req = {
    path: '/api/agents/a/sessions',
    method: 'POST',
    headers: { 'x-api-key': token },
    query: {},
    get: () => undefined,
  } as unknown as Request;
  const res = {
    status: () => res,
    json: () => res,
    setHeader: () => {},
  } as unknown as Response;
  let passed = false;
  authMiddleware(req, res, () => {
    passed = true;
  });
  expect(passed).toBe(true);
  return req;
}

describe("an agent's spawn key", () => {
  it('names its session on the WebSocket handshake', () => {
    expect(authenticateWsDetailed(wsReq('ahub_spawnkey'))).toMatchObject({
      ok: true,
      userId: 'alice',
      spawnSessionId: 's-1',
    });
    expect(authenticateWsDetailed(wsReq('ahub_personal')).spawnSessionId).toBeUndefined();
  });

  it('is not a desktop caller on REST, unlike the personal key', () => {
    expect(desktopCallerUserId(rest('ahub_spawnkey'))).toBeNull();
    expect(desktopCallerUserId(rest('ahub_personal'))).toBe('alice');
    expect(desktopCallerUserId(rest('global-key'))).toBeNull();
  });
});

describe('a setup recovery key, which an agent holds with no session', () => {
  it('is an agent key on the WebSocket handshake and not a desktop caller on REST', () => {
    const ws = authenticateWsDetailed(wsReq('ahub_recovery'));
    expect(ws).toMatchObject({ ok: true, userId: 'alice', viaAgentKey: true });
    expect(ws.spawnSessionId).toBeUndefined();
    expect(authenticateWsDetailed(wsReq('ahub_personal')).viaAgentKey).toBeUndefined();
    const req = rest('ahub_recovery');
    expect(desktopCallerUserId(req)).toBeNull();
    expect(isAgentRequest(req)).toBe(true);
    expect(isAgentRequest(rest('ahub_personal'))).toBe(false);
  });
});
