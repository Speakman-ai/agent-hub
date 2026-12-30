import '../test/setup.js';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthenticatedRequest } from '../auth.js';
import { getDb } from '../db.js';
import { createProjectVisibilityGate } from '../project-visibility-middleware.js';
import { createSpendRecorder } from '../spend-ledger.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import type supertest from 'supertest';
import type { EnrichedAgent, Project } from '../types.js';
import createProjectSpendRoutes from './project-spend.js';

const project = {
  id: `spend-${randomUUID()}`,
  name: 'Spend',
  visibility: 'private',
  ownerUserId: 'member',
  agents: [],
  autonomy: autonomy(),
} as unknown as Project;

/** The router behind the gate that `index.ts` mounts, with a signed-in caller. */
function as(userId: string) {
  const findProject = (id: string) => (id === project.id ? project : undefined);
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req as AuthenticatedRequest, {
      authUserId: userId,
      authUser: userId,
      authRole: 'User',
    });
    next();
  });
  app.use(
    '/api/projects/:projectId',
    createProjectVisibilityGate({ findProject } as Parameters<
      typeof createProjectVisibilityGate
    >[0]),
  );
  app.use(
    createProjectSpendRoutes({
      findProject,
      getEnrichedAgent: (id: string) => ({ id, name: 'Dev' }) as EnrichedAgent,
    } as Parameters<typeof createProjectSpendRoutes>[0]),
  );
  return request(app);
}

let hub: supertest.Agent;
beforeAll(async () => {
  hub = await getRequest();
}, 60_000);

describe('GET /api/projects/:projectId/spend', () => {
  it('answers a member and hides the project from anyone else', async () => {
    const spend = createSpendRecorder(getDb(), {
      turnId: randomUUID(),
      projectId: project.id,
      sessionId: randomUUID(),
      agentId: 'dev',
      engine: 'claude-code',
      model: null,
    });
    spend.onEvent({
      type: 'result',
      text: '',
      durationMs: 1,
      costUsd: 1.5,
      numTurns: 1,
      isError: false,
    });

    const res = await as('member').get(`/api/projects/${project.id}/spend`).expect(200);
    expect(res.body).toMatchObject({
      project_id: project.id,
      from: null,
      to: null,
      totals: { total_usd: 1.5, complete: true, priced: { turns: 1 } },
      by_agent: [{ agent_id: 'dev', name: 'Dev', total_usd: 1.5 }],
    });
    expect(res.body.by_epic).toHaveLength(1);
    expect(res.body.by_day).toHaveLength(1);

    const refused = await as('stranger').get(`/api/projects/${project.id}/spend`).expect(404);
    expect(refused.body).toEqual({ error: 'Project not found' });
  });

  it('refuses a malformed window', async () => {
    await as('member').get(`/api/projects/${project.id}/spend?from=soon`).expect(400);
  });

  it('is served by the Hub', async () => {
    const id = (await createProject({ autonomy: { level: 'supervised' } })).id as string;
    const res = await hub.get(`/api/projects/${id}/spend?from=2026-12-01&to=2026-12-31`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: '2026-12-01 00:00:00', to: '2027-01-01 00:00:00' });
    expect(res.body.by_epic).toEqual([]);
    await hub.get('/api/projects/no-such-project/spend').expect(404);
  });

  it('answers as for an unknown project when the project was created without the option', async () => {
    const id = (await createProject()).id as string;
    const res = await hub.get(`/api/projects/${id}/spend`).expect(404);
    expect(res.body).toEqual({ error: 'Project not found' });
  });
});
