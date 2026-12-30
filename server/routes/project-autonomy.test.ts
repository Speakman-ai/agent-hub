import '../test/setup.js';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'path';
import { getRequest, createProject } from '../test/helpers.js';
import config from '../config.js';
import { createUser } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { createApiKey } from '../api-keys-store.js';
import { getEpicManager } from '../epic-manager.js';
import { findProject, getProjectsPath, reloadProjects } from '../project-model.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import {
  resetProvisioningExecutorFactory,
  setProvisioningExecutorFactory,
} from './provisioning.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

const selfRunning = async (): Promise<string> =>
  (await createProject({ autonomy: { level: 'self_running' } } as never)).id as string;

const stored = async (id: string) =>
  (await request.get(`/api/projects/${id}`).expect(200)).body.autonomy;

const restart = () => reloadProjects(path.dirname(getProjectsPath()));

describe('a project created with the option', () => {
  it('can be turned off, back on and re-levelled, and survives a restart', async () => {
    const id = await selfRunning();
    expect(await stored(id)).toMatchObject({ enabled: true, level: 'self_running', paused: false });

    const patch = (autonomy: unknown) =>
      request.patch(`/api/projects/${id}`).send({ autonomy }).expect(200);
    await patch({ enabled: false });
    restart();
    expect(await stored(id)).toMatchObject({ enabled: false, level: 'self_running' });
    await patch({ enabled: true, level: 'supervised' });
    restart();
    expect(await stored(id)).toMatchObject({ enabled: true, level: 'supervised' });
  });

  it('pauses and resumes without a restart, and the pause survives one', async () => {
    const id = await selfRunning();
    const res = await request
      .post(`/api/projects/${id}/autonomy/pause`)
      .send({ reason: 'On holiday' })
      .expect(200);
    expect(res.body.autonomy).toMatchObject({ paused: true, pausedReason: 'On holiday' });
    expect(Date.parse(res.body.autonomy.pausedAt)).not.toBeNaN();
    restart();
    expect(automaticWorkRefusal(findProject(id)!, 'epic')).toBe('project_paused');

    await request.post(`/api/projects/${id}/autonomy/resume`).expect(200);
    expect(automaticWorkRefusal(findProject(id)!, 'epic')).toBeNull();
    expect(await stored(id)).toMatchObject({ paused: false, pausedReason: null, pausedAt: null });
  });

  it('releases the wakes its epic managers were holding on resume', async () => {
    const id = await selfRunning();
    const release = vi.spyOn(getEpicManager()!, 'releaseHeldWakes');
    await request.post(`/api/projects/${id}/autonomy/pause`).expect(200);
    expect(release).not.toHaveBeenCalled();
    await request.post(`/api/projects/${id}/autonomy/resume`).expect(200);
    expect(release).toHaveBeenCalledWith(id);
    release.mockRestore();
  });

  it('refuses to pause while turned off, since that would hold nothing', async () => {
    const id = await selfRunning();
    await request
      .patch(`/api/projects/${id}`)
      .send({ autonomy: { enabled: false } })
      .expect(200);
    const res = await request.post(`/api/projects/${id}/autonomy/pause`).expect(409);
    expect(res.body.code).toBe('autonomy_off');
  });

  it('takes only on/off and level in a PATCH, and applies nothing of a refused one', async () => {
    const id = await selfRunning();
    for (const autonomy of [null, { paused: true }, { ownerUserId: 'x' }, { level: 'yolo' }]) {
      await request.patch(`/api/projects/${id}`).send({ name: 'renamed', autonomy }).expect(400);
    }
    expect(findProject(id)!.name).not.toBe('renamed');
    expect(await stored(id)).toMatchObject({ enabled: true, paused: false });
  });
});

describe('a project created without the option', () => {
  it('can never get it', async () => {
    const id = (await createProject()).id as string;
    const writes = [
      request.patch(`/api/projects/${id}`).send({ autonomy: { enabled: true } }),
      request.patch(`/api/projects/${id}/settings`).send({ autonomy: { enabled: true } }),
      request.patch(`/api/projects/${id}`).send({ autonomy: null }),
      request.post(`/api/projects/${id}/autonomy/pause`),
      request.post(`/api/projects/${id}/autonomy/resume`),
    ];
    for (const write of writes) {
      const res = await write;
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('autonomy_only_at_creation');
    }
    restart();
    expect('autonomy' in findProject(id)!).toBe(false);
  });

  it('gets no field from an option that was not chosen, and none from an invalid one', async () => {
    const off = await createProject({ autonomy: { enabled: false } } as never);
    expect(off).not.toHaveProperty('autonomy');
    await request
      .post('/api/projects')
      .send({ id: `bad-${Date.now()}`, autonomy: { level: 'yolo' } })
      .expect(400);
  });
});

describe('New Project provisioning', () => {
  afterAll(() => resetProvisioningExecutorFactory());

  it('stores the option only when it was chosen', async () => {
    setProvisioningExecutorFactory(() => ({ runPhase: async () => ({ status: 'ok' }) }));
    const provision = async (autonomy: unknown) => {
      const res = await request
        .post('/api/projects/provision')
        .send({
          description: 'An app',
          name: `auto-${Math.random().toString(36).slice(2)}`,
          autonomy,
        })
        .expect(201);
      return findProject(res.body.projectId as string)!;
    };
    expect((await provision({ level: 'self_running' })).autonomy).toMatchObject({
      enabled: true,
      level: 'self_running',
    });
    expect('autonomy' in (await provision(undefined))).toBe(false);
    await request
      .post('/api/projects/provision')
      .send({ description: 'An app', autonomy: 'yes' })
      .expect(400);
  });
});

describe('who may change it', () => {
  const SECRET = 'autonomy-secret';
  let originalApiKey: string | null;
  let id: string;
  let adminId: string;
  const keys: Record<'User' | 'Admin', string> = { User: '', Admin: '' };

  beforeAll(async () => {
    originalApiKey = config.apiKey;
    config.apiKey = null;
    id = await selfRunning();
    for (const role of ['User', 'Admin'] as const) {
      const user = createUser({
        username: `autonomy-${role}-${Date.now()}@example.com`,
        passwordHash: 'h',
        createdAt: '2026-01-01T00:00:00Z',
      });
      createMembership(user.id, getActiveOrgId(), role);
      keys[role] = createApiKey(user.id, `autonomy-${role}`).token;
      if (role === 'Admin') adminId = user.id;
    }
    config.apiKey = SECRET;
  }, 60_000);

  afterAll(() => {
    config.apiKey = originalApiKey;
    vi.restoreAllMocks();
  });

  const attempts = (key: string) => [
    request
      .patch(`/api/projects/${id}`)
      .set('x-api-key', key)
      .send({ autonomy: { level: 'supervised' } }),
    request.post(`/api/projects/${id}/autonomy/pause`).set('x-api-key', key),
    request.post(`/api/projects/${id}/autonomy/resume`).set('x-api-key', key),
  ];

  it('refuses the key agents carry, for changes and for creation', async () => {
    const create = request
      .post('/api/projects')
      .set('x-api-key', SECRET)
      .send({ id: `agent-made-${Date.now()}`, autonomy: {} });
    for (const attempt of [...attempts(SECRET), create]) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('autonomy_requires_person');
    }
  });

  it('refuses a User and accepts an Admin', async () => {
    for (const attempt of attempts(keys.User)) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('autonomy_requires_admin');
    }
    for (const attempt of attempts(keys.Admin)) expect((await attempt).status).toBe(200);
  });

  it('records the creator as the person the work runs as', async () => {
    const res = await request
      .post('/api/projects')
      .set('x-api-key', keys.Admin)
      .send({ id: `owned-${Date.now()}`, autonomy: {} })
      .expect(201);
    expect(res.body.autonomy).toMatchObject({ level: 'supervised', ownerUserId: adminId });
  });
});
