import type supertest from 'supertest';
import { getRequest, createProject } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

describe('PATCH /api/projects/:projectId — securityScan.aiTriageMaxPerRun', () => {
  it('persists a valid per-run cap next to aiTriage', async () => {
    const project = await createProject();
    const res = await request
      .patch(`/api/projects/${project.id as string}`)
      .send({ securityScan: { aiTriage: true, aiTriageMaxPerRun: 5 } })
      .expect(200);
    expect(res.body.securityScan).toMatchObject({ aiTriage: true, aiTriageMaxPerRun: 5 });
  });

  it.each([0, 101, 2.5, '5'])('rejects %p', async (value) => {
    const project = await createProject();
    const res = await request
      .patch(`/api/projects/${project.id as string}`)
      .send({ securityScan: { aiTriageMaxPerRun: value } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/aiTriageMaxPerRun must be an integer/);
  });
});
