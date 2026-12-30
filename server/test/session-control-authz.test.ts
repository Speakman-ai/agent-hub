/**
 * Who may manage a session over REST: change its level, stop its turn, read
 * whether Finalize may start, and start it. These back the Server Agent's
 * `sessions.sh set-mode|cancel` and `finalize.sh readiness|start`, and must
 * admit exactly the callers the UI's buttons and the chat socket's `cancel`
 * frame admit: the session owner, by login or by a key that carries their id
 * (their own spawn key included). Another user, another user's spawn key and
 * a caller with no credentials are refused, without revealing the session.
 */
import './setup.js';
import type supertest from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import { unlinkSync, existsSync } from 'fs';

import { getRequest } from './helpers.js';
import { saveAuthRecord, reloadAuthRecord, generateJwtSecret } from '../auth-store.js';
import { signJwt } from '../jwt.js';
import { createUser } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { createApiKey } from '../api-keys-store.js';
import { spawnCredsKeyName } from '../spawn-creds-mint.js';
import config from '../config.js';

let request: supertest.Agent;
let authPath = '';
let owner: { id: string; token: string; spawnKey: string };
let other: { id: string; token: string; spawnKey: string };
let projectId = '';
let sessionId = '';

type Caller = { label: string; set: (r: supertest.Test) => supertest.Test };

const bearer = (token: string) => (r: supertest.Test) => r.set('Authorization', `Bearer ${token}`);
const apiKey = (key: string) => (r: supertest.Test) => r.set('x-api-key', key);

beforeAll(async () => {
  request = await getRequest();
  authPath = path.join(config.dataDir, 'auth.json');
  const jwtSecret = generateJwtSecret();
  saveAuthRecord({
    username: 'control-owner',
    passwordHash: 'scrypt$ignored-for-this-test',
    jwtSecret,
    role: 'Owner',
  });
  const orgId = getActiveOrgId();
  const mk = (name: string) => {
    const row = createUser({ username: `${name}-${Date.now()}`, passwordHash: 'h' });
    // Admin, so the other user would pass any org-admin read grace: mutations
    // and these reads must still be refused to a non-owner.
    createMembership(row.id, orgId, 'Admin');
    return {
      id: row.id,
      token: signJwt(row.username, jwtSecret, {
        expiresInSec: 3600,
        claims: { role: 'Owner', uid: row.id },
      }),
      // The key a Server Agent session holds: minted for its own session,
      // carrying its owner's id.
      spawnKey: createApiKey(row.id, spawnCredsKeyName(`hub-${name}`), 1).token,
    };
  };
  owner = mk('control-a');
  other = mk('control-b');

  projectId = `control-proj-${Date.now()}`;
  await request
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ id: projectId, name: 'Control', cwd: '/tmp', color: '#3B82F6' })
    .expect(201);
  const agentId = `control-agent-${Date.now()}`;
  await request
    .post('/api/agents')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ id: agentId, projectId, name: 'Dev', engine: 'claude-code' })
    .expect(201);
  const created = await request
    .post(`/api/agents/${agentId}/sessions`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: 'control-target' })
    .expect(200);
  sessionId = (created.body as { id: string }).id;
});

afterAll(() => {
  try {
    if (authPath && existsSync(authPath)) unlinkSync(authPath);
  } catch {
    /* best-effort */
  }
  reloadAuthRecord();
});

const ownerCallers = (): Caller[] => [
  { label: 'owner login', set: bearer(owner.token) },
  { label: "owner's spawn key (Server Agent)", set: apiKey(owner.spawnKey) },
];
const refusedCallers = (): Caller[] => [
  { label: 'other user', set: bearer(other.token) },
  { label: "other user's spawn key", set: apiKey(other.spawnKey) },
];

describe('POST /api/sessions/:id/cancel', () => {
  it('stops for the owner and their spawn key; idle reports wasRunning false', async () => {
    for (const c of ownerCallers()) {
      const res = await c.set(request.post(`/api/sessions/${sessionId}/cancel`));
      expect(res.status, c.label).toBe(200);
      expect(res.body).toEqual({ ok: true, sessionId, wasRunning: false });
    }
  });

  it('404s a non-owner and their spawn key, and 401s no credentials', async () => {
    for (const c of refusedCallers()) {
      const res = await c.set(request.post(`/api/sessions/${sessionId}/cancel`));
      expect(res.status, c.label).toBe(404);
      expect(res.body).toEqual({ error: 'Session not found' });
    }
    await request.post(`/api/sessions/${sessionId}/cancel`).expect(401);
  });
});

describe('GET /api/sessions/:id/finalize-readiness', () => {
  it('answers the owner with blockers and the project to start Finalize in', async () => {
    for (const c of ownerCallers()) {
      const res = await c.set(request.get(`/api/sessions/${sessionId}/finalize-readiness`));
      expect(res.status, c.label).toBe(200);
      expect(res.body.projectId).toBe(projectId);
      expect(typeof res.body.ready).toBe('boolean');
      expect(Array.isArray(res.body.blockers)).toBe(true);
    }
  });

  it('refuses non-owners, even an org admin who may read the session', async () => {
    for (const c of refusedCallers()) {
      const res = await c.set(request.get(`/api/sessions/${sessionId}/finalize-readiness`));
      expect(res.status, c.label).toBe(404);
    }
    await request.get(`/api/sessions/${sessionId}/finalize-readiness`).expect(401);
  });
});

describe('level change and Finalize start keep their owner gate', () => {
  it('refuses a non-owner and their spawn key', async () => {
    for (const c of refusedCallers()) {
      const patch = await c.set(
        request
          .patch(`/api/sessions/${sessionId}`)
          .send({ session_mode: 'chat', finalize_automation: 'review' }),
      );
      expect(patch.status, c.label).toBe(404);
      const fin = await c.set(
        request.post(`/api/projects/${projectId}/sessions/${sessionId}/finalize`).send({}),
      );
      expect([403, 404], c.label).toContain(fin.status);
    }
  });

  it("lets the owner's spawn key set the level, as the picker does", async () => {
    const res = await apiKey(owner.spawnKey)(
      request
        .patch(`/api/sessions/${sessionId}`)
        .send({ session_mode: 'chat', finalize_automation: 'review' }),
    );
    expect(res.status).toBe(200);
    expect(res.body.finalize_automation).toBe('review');
  });
});

describe('PATCH /api/sessions/:id acceptance_case_approval', () => {
  const patch = (value: string) =>
    request.patch(`/api/sessions/${sessionId}`).send({ acceptance_case_approval: value });
  const read = async () =>
    (await bearer(owner.token)(request.get(`/api/sessions/${sessionId}`)).expect(200)).body
      .acceptance_case_approval;

  it('is person until its owner changes it, and both values can be set', async () => {
    expect(await read()).toBe('person');
    const res = await bearer(owner.token)(patch('auto')).expect(200);
    expect(res.body.acceptance_case_approval).toBe('auto');
    expect(await read()).toBe('auto');
    await bearer(owner.token)(patch('person')).expect(200);
    expect(await read()).toBe('person');
  });

  it('refuses other users, agents and unknown values', async () => {
    await bearer(other.token)(patch('auto')).expect(404);
    const agent = await apiKey(owner.spawnKey)(patch('auto')).expect(403);
    expect(agent.body.code).toBe('person_only');
    const named = await bearer(owner.token)(patch('auto'))
      .set('X-Agent-Hub-Session-Id', sessionId)
      .expect(403);
    expect(named.body.code).toBe('person_only');
    await bearer(owner.token)(patch('hub')).expect(400);
    expect(await read()).toBe('person');
  });
});
