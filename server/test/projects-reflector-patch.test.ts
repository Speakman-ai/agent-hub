import type supertest from 'supertest';
import { getRequest, createProject } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

describe('PATCH /api/projects/:projectId — reflector', () => {
  it('is off by default, then persists enabled and dailyCap', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const before = await request.get(`/api/projects/${projectId}`).expect(200);
    expect((before.body as { reflector?: unknown }).reflector).toBeUndefined();

    await request
      .patch(`/api/projects/${projectId}`)
      .send({ reflector: { enabled: true, dailyCap: 5 } })
      .expect(200);
    await request
      .patch(`/api/projects/${projectId}`)
      .send({ reflector: { enabled: false } })
      .expect(200);
    const read = await request.get(`/api/projects/${projectId}`).expect(200);
    expect((read.body as { reflector?: unknown }).reflector).toEqual({
      enabled: false,
      dailyCap: 5,
    });
  });

  it('rejects an out-of-range cap without mutating the project', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const res = await request
      .patch(`/api/projects/${projectId}`)
      .send({ reflector: { enabled: true, dailyCap: 0 } })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/reflector.dailyCap/);
    const read = await request.get(`/api/projects/${projectId}`).expect(200);
    expect((read.body as { reflector?: unknown }).reflector).toBeUndefined();
  });
});
