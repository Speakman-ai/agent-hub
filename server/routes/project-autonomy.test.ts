import '../test/setup.js';
import express from 'express';
import type supertest from 'supertest';
import supertestRequest from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'path';
import { getRequest, createProject } from '../test/helpers.js';
import { autonomy } from '../test/autonomy.js';
import type { AuthenticatedRequest } from '../auth.js';
import { getDb } from '../db.js';
import { createSpendRecorder } from '../spend-ledger.js';
import createProjectAutonomyRoutes from './project-autonomy.js';
import config from '../config.js';
import { createUser } from '../users-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { createApiKey } from '../api-keys-store.js';
import { getAddressLabel } from '../preview/production-domains-store.js';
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
  (
    await createProject({
      autonomy: { level: 'self_running', modelSpend: { dailyUsd: 5 } },
    } as never)
  ).id as string;

const stored = async (id: string) =>
  (await request.get(`/api/projects/${id}`).expect(200)).body.autonomy;

const restart = () => reloadProjects(path.dirname(getProjectsPath()));

const addressOf = (projectId: string) => getAddressLabel({ orgId: getActiveOrgId(), projectId });

describe('a project created with the option', () => {
  it('has the name of its public address at once, and no other project has one', async () => {
    const id = await selfRunning();
    expect(addressOf(id)).toEqual(expect.any(String));
    expect(addressOf((await createProject()).id as string)).toBeNull();
  });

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

  it('takes only on/off, level and caps in a PATCH, and applies nothing of a refused one', async () => {
    const id = await selfRunning();
    for (const autonomy of [
      null,
      { paused: true },
      { ownerUserId: 'x' },
      { level: 'yolo' },
      { modelSpend: { dailyUsd: 0 } },
      { modelSpend: { weeklyUsd: 5 } },
    ]) {
      await request.patch(`/api/projects/${id}`).send({ name: 'renamed', autonomy }).expect(400);
    }
    expect(findProject(id)!.name).not.toBe('renamed');
    expect(await stored(id)).toMatchObject({ enabled: true, paused: false });
  });
});

describe('the model spend cap', () => {
  it('is required to create a project at self_running, and not to create a supervised one', async () => {
    const create = (autonomy: unknown) =>
      request
        .post('/api/projects')
        .send({ id: `cap-${Math.random().toString(36).slice(2)}`, autonomy });
    for (const modelSpend of [undefined, null, { dailyUsd: null, monthlyUsd: null }]) {
      const res = await create({ level: 'self_running', modelSpend }).expect(400);
      expect(res.body.code).toBe('autonomy_model_spend_cap_required');
      expect(res.body.error).toContain('model spend cap');
    }
    await create({ level: 'supervised' }).expect(201);
  });

  it('is required to switch to self_running, and cannot be removed there', async () => {
    const id = (await createProject({ autonomy: { level: 'supervised' } } as never)).id as string;
    const patch = (autonomy: unknown) => request.patch(`/api/projects/${id}`).send({ autonomy });
    const refused = await patch({ level: 'self_running' }).expect(400);
    expect(refused.body.code).toBe('autonomy_model_spend_cap_required');
    expect(await stored(id)).toMatchObject({ level: 'supervised' });

    await patch({ level: 'self_running', modelSpend: { dailyUsd: 5 } }).expect(200);
    await patch({ modelSpend: { monthlyUsd: 60 } }).expect(200);
    restart();
    expect(await stored(id)).toMatchObject({
      level: 'self_running',
      modelSpend: { dailyUsd: 5, monthlyUsd: 60 },
    });
    await patch({ modelSpend: { dailyUsd: null } }).expect(200);
    await patch({ modelSpend: null }).expect(400);
    await patch({ level: 'supervised', modelSpend: null }).expect(200);
  });

  it('lets a project stored without one be turned off, but not back on', async () => {
    const id = await selfRunning();
    delete findProject(id)!.autonomy!.modelSpend;
    const patch = (autonomy: unknown) => request.patch(`/api/projects/${id}`).send({ autonomy });
    await patch({ enabled: false }).expect(200);
    await patch({ enabled: true }).expect(400);
    await patch({ enabled: true, modelSpend: { dailyUsd: 5 } }).expect(200);
  });

  it('is read with the current spend, and only on a project created with the option', async () => {
    const id = await selfRunning();
    const res = await request.get(`/api/projects/${id}/autonomy`).expect(200);
    expect(res.body).toMatchObject({
      projectId: id,
      autonomy: { modelSpend: { dailyUsd: 5, monthlyUsd: null } },
      limits: [
        { limit: 'model_spend', window: 'day', capUsd: 5, spentUsd: 0, reached: false },
        { limit: 'model_spend', window: 'month', capUsd: null, spentUsd: 0, reached: false },
        { limit: 'total_spend', window: 'month', capUsd: null, spentUsd: 0, reached: false },
      ],
    });
    const plain = (await createProject()).id as string;
    await request.get(`/api/projects/${plain}/autonomy`).expect(404);
    const res409 = await request
      .patch(`/api/projects/${plain}`)
      .send({ autonomy: { modelSpend: { dailyUsd: 5 } } })
      .expect(409);
    expect(res409.body.code).toBe('autonomy_only_at_creation');
  });
});

describe('what a page shows of it', () => {
  const read = async (id: string) =>
    (await request.get(`/api/projects/${id}/autonomy`).expect(200)).body;

  it('says what stops automatic work: a pause, then the cap that is reached with its figure', async () => {
    const id = await selfRunning();
    expect(await read(id)).toMatchObject({ stop: null, ownerName: null });

    createSpendRecorder(getDb(), {
      turnId: `${id}-t`,
      projectId: id,
      sessionId: `${id}-s`,
      agentId: 'a',
      engine: 'claude-code',
      model: null,
    }).onEvent({
      type: 'result',
      text: '',
      durationMs: null,
      costUsd: 6,
      numTurns: 1,
      isError: false,
    });
    await request.post(`/api/projects/${id}/autonomy/pause`).expect(200);
    const paused = await read(id);
    expect(paused.stop).toEqual({ reason: 'project_paused', detail: null });
    expect(paused.limits[0]).toMatchObject({
      window: 'day',
      capUsd: 5,
      spentUsd: 6,
      reached: true,
    });

    await request.post(`/api/projects/${id}/autonomy/resume`).expect(200);
    const capped = await read(id);
    expect(capped.stop.reason).toBe('model_spend_cap');
    expect(capped.stop.detail).toContain('daily model spend cap: $6.00 of $5.00 is used');

    await request
      .patch(`/api/projects/${id}`)
      .send({ autonomy: { enabled: false } })
      .expect(200);
    expect((await read(id)).stop).toBeNull();
  });

  it('explains work held because its owner is gone', async () => {
    const id = await selfRunning();
    findProject(id)!.autonomy!.ownerUserId = 'deleted-user';
    expect(await read(id)).toMatchObject({
      ownerName: null,
      stop: { reason: 'autonomy_owner_missing', detail: expect.stringContaining('no account') },
    });
  });

  it('keeps the caps and the list while it is turned off and on', async () => {
    const id = await selfRunning();
    const patch = (autonomy: unknown) =>
      request.patch(`/api/projects/${id}`).send({ autonomy }).expect(200);
    await patch({ alwaysAsk: ['purchase'] });
    const before = await stored(id);
    await patch({ enabled: false });
    await patch({ enabled: true });
    expect(await stored(id)).toEqual(before);
  });
});

/** The routes with a recorded broadcast. */
describe('open clients', () => {
  it('hear of a pause and a resume, by project', async () => {
    const broadcast = vi.fn();
    const project = { id: 'heard', autonomy: autonomy({ ownerUserId: null }) };
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      (req as AuthenticatedRequest).authLocalOrgBypass = true;
      next();
    });
    app.use(
      createProjectAutonomyRoutes({
        findProject: () => project as never,
        saveProjects: vi.fn(),
        broadcast,
        runAutonomousLoop: vi.fn().mockResolvedValue(undefined),
      }),
    );
    for (const action of ['pause', 'resume']) {
      await supertestRequest(app).post(`/api/projects/heard/autonomy/${action}`).expect(200);
    }
    const event = {
      type: 'projects_updated',
      reason: 'project-autonomy-updated',
      projectId: 'heard',
    };
    expect(broadcast.mock.calls).toEqual([[event], [event]]);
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
    const chosen = await provision({ level: 'self_running', modelSpend: { monthlyUsd: 100 } });
    expect(addressOf(chosen.id)).toEqual(expect.any(String));
    expect(chosen.autonomy).toMatchObject({
      enabled: true,
      level: 'self_running',
      modelSpend: { dailyUsd: null, monthlyUsd: 100 },
    });
    const plain = await provision(undefined);
    expect('autonomy' in plain).toBe(false);
    expect(addressOf(plain.id)).toBeNull();
    await request
      .post('/api/projects/provision')
      .send({ description: 'An app', autonomy: 'yes' })
      .expect(400);
    const uncapped = await request
      .post('/api/projects/provision')
      .send({ description: 'An app', autonomy: { level: 'self_running' } })
      .expect(400);
    expect(uncapped.body.code).toBe('autonomy_model_spend_cap_required');
  });

  it('creates nothing when what the person chose contradicts the option', async () => {
    setProvisioningExecutorFactory(() => ({ runPhase: async () => ({ status: 'ok' }) }));
    const capped = { level: 'supervised', modelSpend: { dailyUsd: 5 } };
    const send = (buildMode: unknown, autonomy?: unknown) => {
      const name = `mode-${Math.random().toString(36).slice(2)}`;
      return request
        .post('/api/projects/provision')
        .send({ description: 'An app', name, buildMode, autonomy })
        .then((res) => ({ res, project: findProject(name) }));
    };
    for (const [mode, autonomy] of [
      ['launch', undefined],
      ['launch', { ...capped, enabled: false }],
      ['build', capped],
    ] as const) {
      const { res, project } = await send(mode, autonomy);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('autonomy_build_mode_mismatch');
      expect(project).toBeFalsy();
    }
    expect((await send('later')).res.status).toBe(400);
    expect((await send('launch', capped)).project?.autonomy).toBeTruthy();
    const built = await send('build');
    expect(built.res.status).toBe(201);
    expect(built.project).not.toHaveProperty('autonomy');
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

  it("refuses a desktop app's agent, which carries the person's own key", async () => {
    const res = await request
      .patch(`/api/projects/${id}`)
      .set('x-api-key', keys.Admin)
      .set('x-agent-hub-gateway-caller', 'agent')
      .send({ autonomy: { modelSpend: { dailyUsd: 5000 } } })
      .expect(403);
    expect(res.body.code).toBe('autonomy_requires_person');
  });

  it('refuses a User and accepts an Admin', async () => {
    for (const attempt of attempts(keys.User)) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('autonomy_requires_admin');
    }
    for (const attempt of attempts(keys.Admin)) expect((await attempt).status).toBe(200);
  });

  it('tells a User that it is read-only and an Admin that it is not', async () => {
    for (const [role, canChange] of [
      ['User', false],
      ['Admin', true],
    ] as const) {
      const res = await request
        .get(`/api/projects/${id}/autonomy`)
        .set('x-api-key', keys[role])
        .expect(200);
      expect(res.body.canChange).toBe(canChange);
    }
  });

  it('records the creator as the person the work runs as', async () => {
    const res = await request
      .post('/api/projects')
      .set('x-api-key', keys.Admin)
      .send({ id: `owned-${Date.now()}`, autonomy: {} })
      .expect(201);
    expect(res.body.autonomy).toMatchObject({ level: 'supervised', ownerUserId: adminId });
    const page = await request
      .get(`/api/projects/${res.body.id}/autonomy`)
      .set('x-api-key', keys.Admin)
      .expect(200);
    expect(page.body.ownerName).toMatch(/^autonomy-Admin-/);
  });
});
