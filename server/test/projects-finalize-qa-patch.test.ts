import type supertest from 'supertest';
import { getRequest, createProject } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

type Body = { error?: string; name?: string; finalizeQa?: Record<string, unknown> };

describe('PATCH /api/projects/:projectId finalizeQa', () => {
  it('is absent by default, merges partial updates, and is returned on GET', async () => {
    const { id } = await createProject();
    const url = `/api/projects/${id}`;
    const initial = await request.get(url).expect(200);
    expect((initial.body as Body).finalizeQa).toBeUndefined();

    await request
      .patch(url)
      .send({ finalizeQa: { mode: 'advisory', maxCases: 5 } })
      .expect(200);
    const res = await request
      .patch(url)
      .send({ finalizeQa: { timeoutMinutes: 45 } })
      .expect(200);
    const expected = { mode: 'advisory', maxCases: 5, timeoutMinutes: 45 };
    expect((res.body as Body).finalizeQa).toEqual(expected);
    const after = await request.get(url).expect(200);
    expect((after.body as Body).finalizeQa).toEqual(expected);
  });

  it('rejects a bad value without applying any other field', async () => {
    const { id } = await createProject();
    const url = `/api/projects/${id}`;
    const before = await request.get(url).expect(200);
    const res = await request
      .patch(url)
      .send({ name: 'renamed', finalizeQa: { mode: 'required', maxCases: 0 } })
      .expect(400);
    expect((res.body as Body).error).toMatch(/finalizeQa\.maxCases must be a whole number/);
    const after = await request.get(url).expect(200);
    expect((after.body as Body).name).toBe((before.body as Body).name);
    expect((after.body as Body).finalizeQa).toBeUndefined();
  });

  it('clears the setting when null is sent', async () => {
    const { id } = await createProject();
    const url = `/api/projects/${id}`;
    await request
      .patch(url)
      .send({ finalizeQa: { mode: 'required' } })
      .expect(200);
    const res = await request.patch(url).send({ finalizeQa: null }).expect(200);
    expect((res.body as Body).finalizeQa).toBeUndefined();
  });
});
