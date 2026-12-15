/**
 * Project payload reads against real JWT users.
 *
 * The rest of `server/test/` runs with no auth configured, which collapses
 * every visibility check to "see everything". This file writes an auth
 * record so the real auth middleware and the `/api/projects/:projectId`
 * visibility gate run, then checks who can read the full project object:
 * the single-project reads and the server-wide config export, which carries
 * every project.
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
import { findProject } from '../project-model.js';
import type { Role } from '../roles.js';
import config from '../config.js';

interface Caller {
  id: string;
  auth: [string, string];
}

let request: supertest.Agent;
let authPath = '';
let owner: Caller; // org Owner
let alice: Caller; // plain User, creates the projects
let bob: Caller; // plain User, no access to alice's private project
let aliceAgentKey: Caller; // alice's agent (spawn) key
let bobAgentKey: Caller; // bob's agent (spawn) key, minted for a session in another project

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now()}-${++seq}`;

beforeAll(async () => {
  request = await getRequest();
  authPath = path.join(config.dataDir, 'auth.json');
  const jwtSecret = generateJwtSecret();
  saveAuthRecord({
    username: 'read-vis-owner',
    passwordHash: 'scrypt$ignored-for-this-test',
    jwtSecret,
    role: 'Owner',
  });
  const orgId = getActiveOrgId();
  const make = (name: string, role: Role): Caller => {
    const row = createUser({
      username: uniq(`read-vis-${name}`),
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    });
    createMembership(row.id, orgId, role);
    const token = signJwt(row.username, jwtSecret, {
      expiresInSec: 3600,
      claims: { role, uid: row.id },
    });
    return { id: row.id, auth: ['Authorization', `Bearer ${token}`] };
  };
  owner = make('owner', 'Owner');
  alice = make('alice', 'User');
  bob = make('bob', 'User');
  aliceAgentKey = {
    id: alice.id,
    auth: ['x-api-key', createApiKey(alice.id, `spawn:${uniq('alice-session')}`).token],
  };
  bobAgentKey = {
    id: bob.id,
    auth: ['x-api-key', createApiKey(bob.id, `spawn:${uniq('bob-session')}`).token],
  };
});

afterAll(() => {
  try {
    if (authPath && existsSync(authPath)) unlinkSync(authPath);
  } catch {
    /* best-effort */
  }
  reloadAuthRecord();
});

async function createProjectAs(caller: Caller, visibility: 'shared' | 'private'): Promise<string> {
  const id = uniq(`read-vis-${visibility}`);
  await request
    .post('/api/projects')
    .set(...caller.auth)
    .send({ id, name: id, cwd: '/tmp', visibility })
    .expect(201);
  return id;
}

async function assign(projectId: string, member: Caller): Promise<void> {
  await request
    .post(`/api/projects/${projectId}/members`)
    .set(...owner.auth)
    .send({ userId: member.id });
}

const READS = (id: string) => [`/api/projects/${id}`, `/api/projects/${id}/settings`];

describe('GET /api/projects/:projectId and /settings', () => {
  it('owner and their agent key read their private project', async () => {
    const id = await createProjectAs(alice, 'private');
    for (const url of READS(id)) {
      for (const c of [alice, aliceAgentKey]) {
        const res = await request
          .get(url)
          .set(...c.auth)
          .expect(200);
        expect(res.body.id).toBe(id);
      }
    }
  });

  it('a user without access, an org Owner and another project agent key get 404', async () => {
    const id = await createProjectAs(alice, 'private');
    for (const url of READS(id)) {
      for (const c of [bob, owner, bobAgentKey]) {
        const res = await request
          .get(url)
          .set(...c.auth)
          .expect(404);
        expect(res.body).toEqual({ error: 'Project not found' });
      }
    }
  });

  it('a hidden project answers exactly like a missing one', async () => {
    const id = await createProjectAs(alice, 'private');
    const hidden = await request.get(`/api/projects/${id}`).set(...bob.auth);
    const missing = await request.get(`/api/projects/${uniq('nope')}`).set(...bob.auth);
    expect(hidden.status).toBe(missing.status);
    expect(hidden.body).toEqual(missing.body);
  });

  it('a shared project is members-only until an Owner assigns someone', async () => {
    const id = await createProjectAs(alice, 'shared');
    for (const url of READS(id)) {
      for (const c of [bob, bobAgentKey]) {
        await request
          .get(url)
          .set(...c.auth)
          .expect(404);
      }
    }
  });

  it('assigned org members, their agent keys and the org Owner read a shared project', async () => {
    const id = await createProjectAs(alice, 'shared');
    await assign(id, bob);
    for (const url of READS(id)) {
      for (const c of [bob, owner, bobAgentKey]) {
        const res = await request
          .get(url)
          .set(...c.auth)
          .expect(200);
        expect(res.body.id).toBe(id);
      }
    }
  });
});

describe('GET /api/projects (list) is unchanged', () => {
  it('lists shared projects to everyone and private ones only to their owner', async () => {
    const priv = await createProjectAs(alice, 'private');
    const shared = await createProjectAs(alice, 'shared');
    await assign(shared, bob);
    const ids = async (c: Caller) =>
      (
        (
          await request
            .get('/api/projects')
            .set(...c.auth)
            .expect(200)
        ).body as Array<{ id: string }>
      ).map((p) => p.id);
    expect(await ids(alice)).toEqual(expect.arrayContaining([priv, shared]));
    const bobIds = await ids(bob);
    expect(bobIds).toContain(shared);
    expect(bobIds).not.toContain(priv);
  });
});

describe('GET /api/config/export', () => {
  it('refuses callers below Owner', async () => {
    for (const c of [alice, bob, bobAgentKey]) {
      await request
        .get('/api/config/export')
        .set(...c.auth)
        .expect(403);
    }
  });

  it('leaves out private projects the Owner cannot view', async () => {
    const priv = await createProjectAs(alice, 'private');
    const shared = await createProjectAs(alice, 'shared');
    const res = await request
      .get('/api/config/export')
      .set(...owner.auth)
      .expect(200);
    const ids = (res.body.projects as Array<{ id: string }>).map((p) => p.id);
    expect(ids).toContain(shared);
    expect(ids).not.toContain(priv);
  });
});

describe('POST /api/config/import', () => {
  it('refuses callers below Owner', async () => {
    for (const c of [alice, bob, bobAgentKey]) {
      await request
        .post('/api/config/import')
        .set(...c.auth)
        .send({ version: 2, projects: [] })
        .expect(403);
    }
  });

  it('keeps private projects the Owner cannot view, even on an id collision', async () => {
    const priv = await createProjectAs(alice, 'private');
    const exported = await request
      .get('/api/config/export')
      .set(...owner.auth)
      .expect(200);
    const forged = { id: priv, name: 'overwritten', cwd: '/', ahw: '/', agents: [] };
    await request
      .post('/api/config/import')
      .set(...owner.auth)
      .send({ version: 2, projects: [forged, ...exported.body.projects] })
      .expect(200);
    const kept = findProject(priv);
    expect(kept?.name).toBe(priv);
    expect(kept?.ownerUserId).toBe(alice.id);
  });
});
