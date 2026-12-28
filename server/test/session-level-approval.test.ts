/**
 * An agent key may take a session to Push or Auto Merge, or start Finalize at
 * either level, only with the session owner's recorded approval for that exact
 * action on that exact session. A person's login is not gated.
 */
import './setup.js';
import type supertest from 'supertest';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import path from 'path';
import { unlinkSync, existsSync } from 'fs';

import { getRequest } from './helpers.js';
import { saveAuthRecord, reloadAuthRecord, generateJwtSecret } from '../auth-store.js';
import { signJwt } from '../jwt.js';
import { createUser } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { createApiKey } from '../api-keys-store.js';
import { spawnCredsKeyName } from '../spawn-creds-mint.js';
import {
  getApprovalRequest,
  insertApprovalRequest,
  settleApprovalRequest,
  type ApprovalResolution,
} from '../approvals-store.js';
import {
  __resetApprovalWaitersForTests,
  answerApprovalRequest,
  clearSessionApprovalGrants,
  runApprovalReActStep,
} from '../approval-requests.js';
import config from '../config.js';

let request: supertest.Agent;
let authPath = '';
let jwtSecret = '';
let projectId = '';
let sessionId = '';
let owner: { id: string; token: string; spawnKey: string; agentSession: string };
let other: { id: string; token: string };

const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  request = await getRequest();
  authPath = path.join(config.dataDir, 'auth.json');
  jwtSecret = generateJwtSecret();
  saveAuthRecord({
    username: 'level-owner',
    passwordHash: 'scrypt$ignored-for-this-test',
    jwtSecret,
    role: 'Owner',
  });
  const orgId = getActiveOrgId();
  const mk = (name: string) => {
    const row = createUser({ username: `${name}-${Date.now()}`, passwordHash: 'h' });
    createMembership(row.id, orgId, 'Admin');
    const token = signJwt(row.username, jwtSecret, {
      expiresInSec: 3600,
      claims: { role: 'Owner', uid: row.id },
    });
    return { id: row.id, token };
  };
  const o = mk('level-a');
  // The Server Agent's own session key: it carries the owner's id.
  const agentSession = `hub-level-${Date.now()}`;
  owner = {
    ...o,
    agentSession,
    spawnKey: createApiKey(o.id, spawnCredsKeyName(agentSession), 1).token,
  };
  other = mk('level-b');

  projectId = `level-proj-${Date.now()}`;
  await request
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ id: projectId, name: 'Level', cwd: '/tmp', color: '#3B82F6' })
    .expect(201);
  const agentId = `level-agent-${Date.now()}`;
  await request
    .post('/api/agents')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ id: agentId, projectId, name: 'Dev', engine: 'claude-code' })
    .expect(201);
  const created = await request
    .post(`/api/agents/${agentId}/sessions`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ name: 'level-target' })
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

beforeEach(() => {
  getOrgsDb().prepare('DELETE FROM approval_requests WHERE target = ?').run(sessionId);
});

function recordApproval(
  opts: {
    action?: string;
    target?: string;
    requester?: string;
    userId?: string;
    resolvedBy?: string;
    resolution?: ApprovalResolution;
    expiresAt?: number;
  } = {},
): string {
  const now = Date.now();
  const row = insertApprovalRequest({
    sessionId: opts.requester ?? owner.agentSession,
    userId: opts.userId ?? owner.id,
    agentId: 'server-agent',
    projectId: null,
    profileId: null,
    action: opts.action ?? 'set_level_push',
    target: opts.target ?? sessionId,
    domain: null,
    details: '',
    requestedAt: now - 1000,
    expiresAt: opts.expiresAt ?? now + 24 * HOUR,
  });
  const resolution = opts.resolution ?? 'allow_once';
  settleApprovalRequest(row.id, {
    status: resolution === 'deny' || resolution === 'timeout' ? 'denied' : 'allowed',
    resolution,
    resolvedBy: opts.resolvedBy ?? owner.id,
  });
  return row.id;
}

const asAgent = (r: supertest.Test) => r.set('x-api-key', owner.spawnKey);
const asOwner = (r: supertest.Test) => r.set('Authorization', `Bearer ${owner.token}`);

async function setLevel(as: (r: supertest.Test) => supertest.Test, level: string) {
  return as(
    request
      .patch(`/api/sessions/${sessionId}`)
      .send({ session_mode: 'chat', finalize_automation: level }),
  );
}

async function resetLevel(level = 'manual') {
  const res = await setLevel(asOwner, level);
  expect(res.status).toBe(200);
}

describe('PATCH /api/sessions/:id level gate for agent keys', () => {
  beforeEach(() => resetLevel());

  it('refuses Push and Auto Merge with no approval, and leaves the level alone', async () => {
    for (const level of ['push', 'merge']) {
      const res = await setLevel(asAgent, level);
      expect(res.status, level).toBe(403);
      expect(res.body.error).toBe('approval_required');
      expect(res.body.action).toBe(`set_level_${level}`);
      expect(res.body.target).toBe(sessionId);
      expect(res.body.message).toContain('"tool":"approval"');
    }
    const after = await asOwner(request.get(`/api/sessions/${sessionId}`));
    expect(after.body.finalize_automation).toBe('manual');
  });

  it('still lets an agent set the levels that do not ship', async () => {
    for (const level of ['manual', 'review']) {
      expect((await setLevel(asAgent, level)).status, level).toBe(200);
    }
  });

  it('refuses a denied, timed-out or expired approval', async () => {
    recordApproval({ resolution: 'deny' });
    recordApproval({ resolution: 'timeout' });
    recordApproval({ expiresAt: Date.now() - 1 });
    expect((await setLevel(asAgent, 'push')).status).toBe(403);
  });

  it('refuses an approval for another action, session, requester or approver', async () => {
    recordApproval({ action: 'set_level_merge' });
    recordApproval({ action: 'finalize_push' });
    recordApproval({ target: `${sessionId}-other` });
    recordApproval({ requester: 'someone-elses-session' });
    recordApproval({ resolvedBy: other.id });
    recordApproval({ userId: other.id, resolvedBy: other.id });
    expect((await setLevel(asAgent, 'push')).status).toBe(403);
  });

  it('allows with a matching Allow once, and spends it', async () => {
    const id = recordApproval();
    const res = await setLevel(asAgent, 'push');
    expect(res.status).toBe(200);
    expect(res.body.finalize_automation).toBe('push');
    expect(getApprovalRequest(id)).toBeTruthy();
    const consumed = getOrgsDb()
      .prepare('SELECT consumed_at FROM approval_requests WHERE id = ?')
      .get(id) as { consumed_at: number | null };
    expect(consumed.consumed_at).toBeGreaterThan(0);

    await resetLevel();
    expect((await setLevel(asAgent, 'push')).status).toBe(403);
  });

  it('lets an Always allow answer cover repeat calls until it expires', async () => {
    recordApproval({ action: 'set_level_merge', resolution: 'always_allow' });
    expect((await setLevel(asAgent, 'merge')).status).toBe(200);
    await resetLevel();
    expect((await setLevel(asAgent, 'merge')).status).toBe(200);
  });

  describe('Allow for this session', () => {
    beforeEach(() => __resetApprovalWaitersForTests());
    afterAll(() => __resetApprovalWaitersForTests());

    const ask = (action: string, onAsked?: (id: string) => void) =>
      runApprovalReActStep(
        { op: 'request', action, target: sessionId },
        {
          sessionId: owner.agentSession,
          ownerUserId: owner.id,
          agentId: 'server-agent',
          projectId: null,
        },
        {
          broadcast: (e) => {
            if (e.type !== 'approval_requested') return;
            const { id } = e.approval as { id: string };
            queueMicrotask(() => onAsked?.(id));
          },
        },
      );
    const allowForSession = (action: string, by = owner.id) =>
      ask(action, (id) => answerApprovalRequest(id, 'allow_session', by));

    it('passes the gate, and each later request passes without asking again', async () => {
      expect((await allowForSession('set_level_merge')).hostDetail).toBe('allow_session');
      expect((await setLevel(asAgent, 'merge')).status).toBe(200);

      await resetLevel();
      expect((await setLevel(asAgent, 'merge')).status).toBe(403);
      const again = await ask('set_level_merge');
      expect(again.approval).toMatchObject({
        resolution: 'session_allowed',
        resolvedBy: owner.id,
      });
      expect((await setLevel(asAgent, 'merge')).status).toBe(200);
      await resetLevel();
      expect((await setLevel(asAgent, 'merge')).status).toBe(403);
    });

    it('covers only the action it was given for', async () => {
      await allowForSession('set_level_push');
      expect((await setLevel(asAgent, 'merge')).status).toBe(403);
    });

    it('does not count when someone other than the owner answered', async () => {
      await allowForSession('set_level_push', other.id);
      expect((await ask('set_level_push')).hostDetail).toBe('session_allowed');
      expect((await setLevel(asAgent, 'push')).status).toBe(403);
    });

    it('asks again once the grant has ended', async () => {
      await allowForSession('set_level_push');
      expect((await setLevel(asAgent, 'push')).status).toBe(200);
      await resetLevel();
      clearSessionApprovalGrants(owner.agentSession);
      const denied = await ask('set_level_push', (id) =>
        answerApprovalRequest(id, 'deny', owner.id),
      );
      expect(denied.hostDetail).toBe('deny');
      expect((await setLevel(asAgent, 'push')).status).toBe(403);
    });
  });

  it('does not gate a person login', async () => {
    for (const level of ['push', 'merge']) {
      const res = await setLevel(asOwner, level);
      expect(res.status, level).toBe(200);
      expect(res.body.finalize_automation).toBe(level);
    }
  });
});

describe('the global API key project agents are spawned with', () => {
  const GLOBAL = 'level-test-global-key';
  let saved: string | null | undefined;
  beforeAll(() => {
    saved = config.apiKey;
    (config as { apiKey: string | null }).apiKey = GLOBAL;
  });
  afterAll(() => {
    (config as { apiKey: string | null | undefined }).apiKey = saved;
  });
  beforeEach(() => resetLevel());

  const asGlobal = (r: supertest.Test) =>
    r.set('x-api-key', GLOBAL).set('x-agent-hub-session-id', owner.agentSession);

  it('is gated like an agent key: refused without an approval', async () => {
    for (const level of ['push', 'merge']) {
      const res = await setLevel(asGlobal, level);
      expect(res.status, level).toBe(403);
      expect(res.body.error).toBe('approval_required');
    }
    await resetLevel('merge');
    const fin = await asGlobal(
      request.post(`/api/projects/${projectId}/sessions/${sessionId}/finalize`).send({}),
    );
    expect(fin.status).toBe(403);
    expect(fin.body.action).toBe('finalize_merge');
  });

  it('passes with the owner approval raised from the session it names', async () => {
    recordApproval({ requester: 'another-session' });
    expect((await setLevel(asGlobal, 'push')).status).toBe(403);
    recordApproval();
    expect((await setLevel(asGlobal, 'push')).status).toBe(200);
  });

  it('still lets a person login set the level while a global key is configured', async () => {
    expect((await setLevel(asOwner, 'merge')).status).toBe(200);
  });
});

describe('Finalize start gate for agent keys', () => {
  const start = (as: (r: supertest.Test) => supertest.Test) =>
    as(request.post(`/api/projects/${projectId}/sessions/${sessionId}/finalize`).send({}));

  it('refuses Finalize at Push or Auto Merge with no approval', async () => {
    for (const level of ['push', 'merge']) {
      await resetLevel(level);
      const res = await start(asAgent);
      expect(res.status, level).toBe(403);
      expect(res.body.error).toBe('approval_required');
      expect(res.body.action).toBe(`finalize_${level}`);
    }
  });

  it('does not take a level-change approval for Finalize', async () => {
    await resetLevel('push');
    recordApproval({ action: 'set_level_push' });
    expect((await start(asAgent)).status).toBe(403);
  });

  it('passes the gate with a matching approval and spends it', async () => {
    await resetLevel('push');
    const id = recordApproval({ action: 'finalize_push' });
    const res = await start(asAgent);
    // Past the gate the session's own state decides (this one has no worktree).
    expect(res.status).not.toBe(403);
    const row = getOrgsDb()
      .prepare('SELECT consumed_at FROM approval_requests WHERE id = ?')
      .get(id) as { consumed_at: number | null };
    expect(row.consumed_at).toBeGreaterThan(0);
  });

  it('does not gate Finalize at Build and Review, or a person login', async () => {
    await resetLevel('review');
    expect((await start(asAgent)).status).not.toBe(403);
    await resetLevel('merge');
    expect((await start(asOwner)).status).not.toBe(403);
  });
});

describe('an agent cannot grant its own approval', () => {
  const pendingApproval = (action = 'set_level_push') =>
    insertApprovalRequest({
      sessionId: owner.agentSession,
      userId: owner.id,
      agentId: 'server-agent',
      projectId: null,
      profileId: null,
      action,
      target: sessionId,
      domain: null,
      details: '',
      requestedAt: Date.now(),
      expiresAt: Date.now() + HOUR,
    }).id;

  beforeEach(() => resetLevel());

  it('refuses the owner spawn key and a recovery key, with no session header', async () => {
    // Written into a session's credential file after /api/auth/setup: an
    // agent key carrying the owner's id but no session.
    const recoveryKey = createApiKey(owner.id, 'spawn-recovery (abc123)', 1).token;
    for (const key of [owner.spawnKey, recoveryKey]) {
      const id = pendingApproval();
      const list = await request.get('/api/me/approvals').set('x-api-key', key);
      expect(list.status, key).toBe(403);
      const answer = await request
        .post(`/api/me/approvals/${id}/answer`)
        .set('x-api-key', key)
        .send({ decision: 'allow_once' });
      expect(answer.status, key).toBe(403);
      expect(answer.body.error).toContain('person');
      expect(getApprovalRequest(id)?.status).toBe('pending');
      expect((await setLevel((r) => r.set('x-api-key', key), 'push')).status).toBe(403);
    }
  });
});

describe('desktop app (local bypass) keeps agent keys identified', () => {
  let savedMode: string | undefined;
  beforeAll(() => {
    savedMode = process.env.AGENT_HUB_MODE;
    process.env.AGENT_HUB_MODE = 'local';
  });
  afterAll(() => {
    if (savedMode === undefined) delete process.env.AGENT_HUB_MODE;
    else process.env.AGENT_HUB_MODE = savedMode;
  });
  beforeEach(() => resetLevel());

  // The desktop window sends no key; it may send the session header.
  const asWindow = (r: supertest.Test) => r.set('x-agent-hub-session-id', 'parent-session');
  // move-to-hub: routes/local-session-move.test.ts (route, through this
  // middleware) and desktop-runner/local-session-handoff.test.ts (the level
  // the move really sends).

  it('refuses a spawn key or any presented key, and accepts the owner approval from its session', async () => {
    for (const as of [asAgent, (r: supertest.Test) => r.set('x-api-key', 'ahub_not-a-real-key')]) {
      const res = await setLevel(as, 'merge');
      expect(res.status).toBe(403);
      expect(res.body.action).toBe('set_level_merge');
    }
    recordApproval({ action: 'set_level_merge' });
    expect((await setLevel(asAgent, 'merge')).status).toBe(200);
  });

  it('gates the level picker route for the spawn key, not for the window', async () => {
    expect((await setLevel(asAgent, 'push')).status).toBe(403);
    expect((await setLevel(asWindow, 'push')).status).toBe(200);
  });

  it('refuses an approval answer from the spawn key', async () => {
    const res = await request
      .post('/api/me/approvals/whatever/answer')
      .set('x-api-key', owner.spawnKey)
      .send({ decision: 'allow_once' });
    expect(res.status).toBe(403);
  });
});
