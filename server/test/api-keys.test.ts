/**
 * End-to-end coverage for the per-user API keys feature
 * (POST/GET/DELETE /api/auth/keys + auth-middleware lookup).
 */
import './setup.js';
import type supertest from 'supertest';
import { describe, it, expect, beforeAll } from 'vitest';
import path from 'path';

import { getRequest } from './helpers.js';
import { saveAuthRecord, generateJwtSecret } from '../auth-store.js';
import { signJwt } from '../jwt.js';
import { createUser } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb } from '../orgs.js';
import { createApiKey, hashToken, verifyApiKey, listApiKeys } from '../api-keys-store.js';
import config from '../config.js';

interface User {
  id: string;
  username: string;
  jwt: string;
}

let request: supertest.Agent;
let userA: User;
let userB: User;

function issueJwt(jwtSecret: string, user: { id: string; username: string }): string {
  return signJwt(user.username, jwtSecret, {
    expiresInSec: 60 * 60,
    claims: { role: 'Admin', uid: user.id },
  });
}

beforeAll(async () => {
  request = await getRequest();

  // Persist a JWT-style auth record so the middleware enforces auth
  // (otherwise it free-passes when neither apiKey nor authRecord is set).
  void path.join(config.dataDir, 'auth.json'); // imported only for parity
  const jwtSecret = generateJwtSecret();
  saveAuthRecord({
    username: 'apikey-owner@example.com',
    passwordHash: 'scrypt$ignored',
    jwtSecret,
    role: 'Owner',
  });

  const orgId = getActiveOrgId();
  const aRow = createUser({
    username: `apikey-user-a-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  const bRow = createUser({
    username: `apikey-user-b-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-02T00:00:00Z',
  });
  createMembership(aRow.id, orgId, 'Admin');
  createMembership(bRow.id, orgId, 'Admin');

  userA = { id: aRow.id, username: aRow.username, jwt: issueJwt(jwtSecret, aRow) };
  userB = { id: bRow.id, username: bRow.username, jwt: issueJwt(jwtSecret, bRow) };
}, 60_000);

describe('api_keys schema', () => {
  it('migration is idempotent — running initOrgsDb twice does not throw', () => {
    expect(() => initOrgsDb()).not.toThrow();
    const cols = getOrgsDb().prepare("PRAGMA table_info('api_keys')").all() as Array<{
      name: string;
    }>;
    const names = cols.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'user_id',
        'name',
        'token_hash',
        'prefix',
        'created_at',
        'last_used_at',
        'revoked_at',
        'expires_at',
      ]),
    );
  });
});

describe('hashToken / verifyApiKey', () => {
  it('produces a stable SHA-256 hex digest', () => {
    const a = hashToken('ahub_example');
    const b = hashToken('ahub_example');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects malformed tokens without a DB lookup', () => {
    expect(verifyApiKey('not-a-token')).toBeNull();
    expect(verifyApiKey('')).toBeNull();
    expect(verifyApiKey('ahub_short')).toBeNull();
    // Bearer JWTs should never be misinterpreted as an api key.
    expect(verifyApiKey('eyJhbGciOiJIUzI1NiJ9.x.y')).toBeNull();
  });

  it('verifies a real token and returns the owner', () => {
    const created = createApiKey(userA.id, 'unit-test-key');
    const verified = verifyApiKey(created.token);
    expect(verified).toEqual({ userId: userA.id, keyId: created.id, name: 'unit-test-key' });
  });

  it('rejects an expired key', () => {
    const created = createApiKey(userA.id, 'expired-key');
    // Backdate the expiry directly in the DB to dodge the "1 day minimum"
    // validation while still exercising the middleware's expiry check.
    getOrgsDb()
      .prepare("UPDATE api_keys SET expires_at = datetime('now', '-1 hour') WHERE id = ?")
      .run(created.id);
    expect(verifyApiKey(created.token)).toBeNull();
  });
});

describe('POST /api/auth/keys', () => {
  it('creates a key and returns the plaintext token exactly once', async () => {
    const res = await request
      .post('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .send({ name: 'CI runner' })
      .expect(201);
    expect(res.body.token).toMatch(/^ahub_[A-Za-z0-9_-]{40,}$/);
    expect(res.body.name).toBe('CI runner');
    expect(res.body.prefix).toBe(res.body.token.slice(0, 12));

    // Subsequent GET must NOT include the plaintext token.
    const list = await request
      .get('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .expect(200);
    const found = list.body.keys.find((k: { id: string }) => k.id === res.body.id);
    expect(found).toBeDefined();
    expect(found.token).toBeUndefined();
    expect(found.token_hash).toBeUndefined();
  });

  it('rejects empty / oversize names', async () => {
    await request
      .post('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .send({ name: '' })
      .expect(400);
    await request
      .post('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .send({ name: 'x'.repeat(101) })
      .expect(400);
  });

  it('rejects out-of-range expiresInDays', async () => {
    await request
      .post('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .send({ name: 'bad-ttl', expiresInDays: 0 })
      .expect(400);
    await request
      .post('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .send({ name: 'bad-ttl', expiresInDays: 4000 })
      .expect(400);
  });

  it('requires authentication', async () => {
    await request.post('/api/auth/keys').send({ name: 'no-auth' }).expect(401);
  });
});

describe('Auth via Authorization: Bearer ahub_*', () => {
  it('grants access to a protected endpoint', async () => {
    const created = createApiKey(userA.id, 'bearer-test');
    const res = await request
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${created.token}`)
      .expect(200);
    expect(res.body.user.email).toBe(userA.username);
    expect(res.body.user.username).toBeUndefined();
  });

  it('grants access via X-API-Key header', async () => {
    const created = createApiKey(userA.id, 'xapikey-test');
    const res = await request.get('/api/auth/me').set('X-API-Key', created.token).expect(200);
    expect(res.body.user.email).toBe(userA.username);
    expect(res.body.user.username).toBeUndefined();
  });

  it('updates last_used_at on first use', async () => {
    const created = createApiKey(userA.id, 'last-used-test');
    const before = listApiKeys(userA.id).find((k) => k.id === created.id)?.lastUsedAt;
    expect(before).toBeNull();
    await request.get('/api/auth/me').set('Authorization', `Bearer ${created.token}`).expect(200);
    const after = listApiKeys(userA.id).find((k) => k.id === created.id)?.lastUsedAt;
    expect(after).not.toBeNull();
  });

  it('rejects revoked keys', async () => {
    const created = createApiKey(userA.id, 'to-revoke');
    await request
      .delete(`/api/auth/keys/${created.id}`)
      .set('Authorization', `Bearer ${userA.jwt}`)
      .expect(200);
    await request.get('/api/auth/me').set('Authorization', `Bearer ${created.token}`).expect(401);
  });
});

describe('GET /api/auth/keys hides server-minted spawn-creds', () => {
  it('omits spawn:<sessionId> and spawn-recovery (<short>) rows', async () => {
    const hiddenSpawn = createApiKey(userA.id, 'spawn:test-session-hidden-001', 7);
    const hiddenRecovery = createApiKey(userA.id, 'spawn-recovery (abcdef12)', 7);
    const hiddenAutopilot = createApiKey(userA.id, 'autopilot:demo-app:run-1', 7);
    const visible = createApiKey(userA.id, 'my-real-token', 30);

    const list = await request
      .get('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .expect(200);

    const ids = list.body.keys.map((k: { id: string }) => k.id);
    expect(ids).toContain(visible.id);
    expect(ids).not.toContain(hiddenSpawn.id);
    expect(ids).not.toContain(hiddenRecovery.id);
    expect(ids).not.toContain(hiddenAutopilot.id);
  });

  it('still authenticates with a hidden spawn-creds token', async () => {
    // Server-minted rows must keep working — only the list is filtered.
    const hidden = createApiKey(userA.id, 'spawn:auth-still-works-001', 7);
    const res = await request
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${hidden.token}`)
      .expect(200);
    expect(res.body.user.email).toBe(userA.username);
    expect(res.body.user.username).toBeUndefined();
  });

  it('cap counter excludes hidden spawn-creds rows', async () => {
    // Force the cap by stamping listApiKeys-visible count up to the cap
    // and then asserting that a spawn:* row does not push us over.
    // Implementation detail: the cap is enforced inside POST /api/auth/keys
    // by `listApiKeys(authedReq.authUserId).length`. Since listApiKeys
    // hides spawn:* rows, adding one must not consume a slot.
    const beforeVisible = listApiKeys(userB.id).length;
    createApiKey(userB.id, 'spawn:cap-counter-test', 7);
    const afterVisible = listApiKeys(userB.id).length;
    expect(afterVisible).toBe(beforeVisible);
  });
});

describe('DELETE /api/auth/keys/:id', () => {
  it("404s when the key isn't owned by the caller", async () => {
    const created = createApiKey(userA.id, 'a-only');
    await request
      .delete(`/api/auth/keys/${created.id}`)
      .set('Authorization', `Bearer ${userB.jwt}`)
      .expect(404);
    // Original key still works for userA.
    const res = await request
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${created.token}`)
      .expect(200);
    expect(res.body.user.email).toBe(userA.username);
    expect(res.body.user.username).toBeUndefined();
  });

  it('hides revoked keys from the list endpoint', async () => {
    const created = createApiKey(userA.id, 'will-be-hidden');
    await request
      .delete(`/api/auth/keys/${created.id}`)
      .set('Authorization', `Bearer ${userA.jwt}`)
      .expect(200);
    const list = await request
      .get('/api/auth/keys')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .expect(200);
    expect(list.body.keys.find((k: { id: string }) => k.id === created.id)).toBeUndefined();
  });
});

describe("an agent's spawn key cannot issue its owner a credential", () => {
  it('refuses minting a personal key or a login token, so desktop gates still refuse it', async () => {
    const spawnKey = createApiKey(userA.id, 'spawn:apikey-test-session').token;
    const before = listApiKeys(userA.id).length;

    const mint = await request
      .post('/api/auth/keys')
      .set('x-api-key', spawnKey)
      .send({ name: 'Agent Hub desktop' })
      .expect(403);
    expect(mint.body.code).toBe('agent_credential_cannot_manage_logins');
    expect(listApiKeys(userA.id)).toHaveLength(before);

    const email = await request
      .put('/api/auth/me/email')
      .set('x-api-key', spawnKey)
      .send({ email: `taken-over-${Date.now()}@example.com` })
      .expect(403);
    expect(email.body.code).toBe('agent_credential_cannot_manage_logins');
    expect(email.body.token).toBeUndefined();

    // The spawn key itself is still refused at a desktop-machine gate, while
    // a key the person minted passes it (and stops at "not connected").
    const auth = { Authorization: `Bearer ${userA.jwt}` };
    const projectId = `spawn-mint-${Date.now()}`;
    await request
      .post('/api/projects')
      .set(auth)
      .send({ id: projectId, name: projectId, cwd: '/tmp', color: '#3B82F6' })
      .expect(201);
    const agentId = `${projectId}-agent`;
    await request
      .post('/api/agents')
      .set(auth)
      .send({ id: agentId, projectId, name: 'Dev', engine: 'claude-code' })
      .expect(201);
    const runner = { runner: { kind: 'desktop', machineId: 'mac-1' } };
    const asAgent = await request
      .post(`/api/agents/${agentId}/sessions`)
      .set('x-api-key', spawnKey)
      .send(runner)
      .expect(403);
    expect(asAgent.body.error).toMatch(/signed-in user/);

    const personal = await request
      .post('/api/auth/keys')
      .set(auth)
      .send({ name: 'Agent Hub desktop' })
      .expect(201);
    await request
      .post(`/api/agents/${agentId}/sessions`)
      .set('x-api-key', personal.body.token as string)
      .send(runner)
      .expect(409);
  });
});

describe("an agent's spawn key cannot take over its owner's login", () => {
  it('refuses a password reset, so the agent cannot sign in as the owner', async () => {
    const spawnKey = createApiKey(userB.id, 'spawn:pwd-test-session').token;
    const newPassword = 'agent-chosen-password-1';
    const reset = await request
      .post(`/api/auth/users/${userB.id}/password`)
      .set('x-api-key', spawnKey)
      .send({ newPassword })
      .expect(403);
    expect(reset.body.code).toBe('agent_credential_cannot_manage_logins');
    await request
      .post('/api/auth/login')
      .send({ email: userB.username, password: newPassword })
      .expect(401);

    // The same reset by the signed-in person goes through and signs in.
    await request
      .post(`/api/auth/users/${userB.id}/password`)
      .set('Authorization', `Bearer ${userB.jwt}`)
      .send({ newPassword })
      .expect(200);
    await request
      .post('/api/auth/login')
      .send({ email: userB.username, password: newPassword })
      .expect(200);
  });

  it('refuses MFA, account, role and invite changes', async () => {
    const spawnKey = createApiKey(userB.id, 'spawn:mfa-test-session').token;
    for (const [method, url, body] of [
      ['post', '/api/auth/me/mfa/enrollment/start', {}],
      ['post', '/api/auth/me/mfa/disable', { code: '000000' }],
      ['post', '/api/auth/users', { email: 'new-owner@example.com', password: 'x'.repeat(12) }],
      ['put', `/api/auth/users/${userA.id}/role`, { role: 'Owner' }],
      ['post', `/api/auth/users/${userA.id}/reset-token`, {}],
      ['post', '/api/auth/invites', { email: 'x@example.com', role: 'Owner' }],
    ] as const) {
      const res = await request[method](url).set('x-api-key', spawnKey).send(body);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.body.code, `${method} ${url}`).toBe('agent_credential_cannot_manage_logins');
    }
  });
});

describe('every credential route refuses spawn keys', () => {
  // Non-read /api/auth routes that do not create or change a login, key, MFA,
  // account, role or invite. A new route that is not here must carry
  // refuseAgentCredentials.
  const NOT_CREDENTIAL_ROUTES = new Set([
    'POST /api/auth/forgot-password',
    'POST /api/auth/reset-password',
    'POST /api/auth/setup',
    'POST /api/auth/local-setup',
    'POST /api/auth/login',
    'POST /api/auth/login/mfa',
    'POST /api/auth/logout',
    'POST /api/auth/invites/:token/accept',
    'DELETE /api/auth/keys/:id',
  ]);

  it('carries refuseAgentCredentials on each route that is not listed as safe', async () => {
    const { default: createAuthRoutes, refuseAgentCredentials } = await import('../routes/auth.js');
    const router = createAuthRoutes() as unknown as {
      stack: Array<{
        route?: {
          path: string | string[];
          methods: Record<string, boolean>;
          stack: Array<{ handle: unknown }>;
        };
      }>;
    };
    const missing: string[] = [];
    let guarded = 0;
    for (const layer of router.stack) {
      const route = layer.route;
      if (!route) continue;
      for (const path of ([] as string[]).concat(route.path)) {
        if (!path.startsWith('/api/auth/')) continue;
        // Per-user preferences and integration settings, not Hub logins.
        if (path.startsWith('/api/auth/me/') && !/^\/api\/auth\/me\/(email|mfa)/.test(path)) {
          continue;
        }
        for (const method of Object.keys(route.methods)) {
          if (method === 'get' || method === 'head') continue;
          const key = `${method.toUpperCase()} ${path}`;
          if (route.stack.some((l) => l.handle === refuseAgentCredentials)) guarded++;
          else if (!NOT_CREDENTIAL_ROUTES.has(key)) missing.push(key);
        }
      }
    }
    expect(missing).toEqual([]);
    expect(guarded).toBeGreaterThanOrEqual(15);
    // The invite list returns redeemable tokens.
    const list = router.stack.find(
      (l) => l.route?.path === '/api/auth/invites' && l.route.methods.get,
    );
    expect(list?.route?.stack.some((l) => l.handle === refuseAgentCredentials)).toBe(true);
  });

  it('holds for trailing-slash and mixed-case paths', async () => {
    const spawnKey = createApiKey(userB.id, 'spawn:variant-test-session').token;
    const before = listApiKeys(userB.id).length;
    for (const [method, url, body] of [
      ['post', '/api/auth/keys/', { name: 'Agent Hub desktop' }],
      ['post', '/api/auth/KEYS', { name: 'Agent Hub desktop' }],
      ['put', '/api/auth/me/EMAIL/', { email: `variant-${Date.now()}@example.com` }],
      ['post', `/api/auth/Users/${userB.id}/Password/`, { newPassword: 'agent-chosen-pw-2' }],
      ['post', '/api/auth/me/MFA/enrollment/start/', {}],
    ] as const) {
      const res = await request[method](url).set('x-api-key', spawnKey).send(body);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.body.code, `${method} ${url}`).toBe('agent_credential_cannot_manage_logins');
    }
    // A prefix the auth middleware does not cover never authenticates at all.
    const upper = await request
      .post('/API/Auth/Keys/')
      .set('x-api-key', spawnKey)
      .send({ name: 'Agent Hub desktop' });
    expect([401, 403, 404]).toContain(upper.status);
    expect(listApiKeys(userB.id)).toHaveLength(before);
    await request
      .post('/api/auth/login')
      .send({ email: userB.username, password: 'agent-chosen-pw-2' })
      .expect(401);
  });
});

describe('a setup recovery key cannot issue credentials either', () => {
  it('is refused on key creation and password changes', async () => {
    const recovery = createApiKey(userB.id, 'spawn-recovery (abcd1234)').token;
    const before = listApiKeys(userB.id).length;
    for (const [method, url, body] of [
      ['post', '/api/auth/keys', { name: 'Agent Hub desktop' }],
      ['post', `/api/auth/users/${userB.id}/password`, { newPassword: 'recovery-chosen-pw-3' }],
    ] as const) {
      const res = await request[method](url).set('x-api-key', recovery).send(body);
      expect(res.status, url).toBe(403);
      expect(res.body.code, url).toBe('agent_credential_cannot_manage_logins');
    }
    expect(listApiKeys(userB.id)).toHaveLength(before);
  });
});

describe('the instance API key, which spawned agents hold, cannot take over a login', () => {
  it('refuses a password reset, so the agent cannot log in as an owner and reach person gates', async () => {
    const prev = config.apiKey;
    config.apiKey = 'instance-key-for-takeover-test';
    try {
      const newPassword = 'instance-key-chosen-pw-4';
      const res = await request
        .post(`/api/auth/users/${userA.id}/password`)
        .set('x-api-key', 'instance-key-for-takeover-test')
        .send({ newPassword })
        .expect(403);
      expect(res.body.code).toBe('agent_credential_cannot_manage_logins');
      await request
        .post('/api/auth/login')
        .send({ email: userA.username, password: newPassword })
        .expect(401);
      const created = await request
        .post('/api/auth/users')
        .set('x-api-key', 'instance-key-for-takeover-test')
        .send({ email: `instance-made-${Date.now()}@example.com`, password: 'x'.repeat(12) });
      expect(created.status).toBe(403);
    } finally {
      config.apiKey = prev;
    }
  });
});

describe('agent credentials cannot read redeemable invite tokens', () => {
  it('refuses the invite list, so no invite can be redeemed from it', async () => {
    const invite = await request
      .post('/api/auth/invites')
      .set('Authorization', `Bearer ${userA.jwt}`)
      .send({ email: `invitee-${Date.now()}@example.com`, role: 'Admin' });
    expect(invite.status).toBeLessThan(300);
    const spawnKey = createApiKey(userA.id, 'spawn:invite-list-session').token;
    const recovery = createApiKey(userA.id, 'spawn-recovery (feedbeef)').token;
    const prev = config.apiKey;
    config.apiKey = 'instance-key-for-invite-test';
    try {
      for (const key of [spawnKey, recovery, 'instance-key-for-invite-test']) {
        const res = await request.get('/api/auth/invites').set('x-api-key', key);
        expect(res.status, key).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('token');
      }
    } finally {
      config.apiKey = prev;
    }
    // A signed-in Admin still sees the list.
    await request.get('/api/auth/invites').set('Authorization', `Bearer ${userA.jwt}`).expect(200);
  });
});
