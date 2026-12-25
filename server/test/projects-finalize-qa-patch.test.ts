import type supertest from 'supertest';
import { randomUUID } from 'crypto';
import { getDb } from '../db.js';
import { getRequest, createProject } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

type Body = {
  error?: string;
  code?: string;
  gap?: { check: string | null; nextStep: string };
  name?: string;
  finalizeQa?: Record<string, unknown>;
};

/** A finished readiness check of the default branch. Its setup is long gone. */
function checked(projectId: string, level: string, checks: object[] = []) {
  getDb()
    .prepare(
      `INSERT INTO qa_readiness_checks
         (id, project_id, head_sha, status, level, checks, fingerprint, created_at, finished_at)
       VALUES (?, ?, 'x', 'finished', ?, ?, 'old', 1, ?)`,
    )
    .run(randomUUID(), projectId, level, JSON.stringify(checks), Date.now());
}

describe('PATCH /api/projects/:projectId finalizeQa', () => {
  it('is absent by default, merges partial updates, and is returned on GET', async () => {
    const { id } = await createProject();
    checked(id as string, 'testable');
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
      .send({ finalizeQa: { mode: 'required', overrideReadiness: true } })
      .expect(200);
    const res = await request.patch(url).send({ finalizeQa: null }).expect(200);
    expect((res.body as Body).finalizeQa).toBeUndefined();
  });
});

describe('turning Finalize QA on', () => {
  const refused = async (url: string, over: object = {}) =>
    (
      await request
        .patch(url)
        .send({ name: 'renamed', finalizeQa: { mode: 'advisory' }, ...over })
        .expect(409)
    ).body as Body;

  it('is refused below testable, names the failed check, and changes nothing', async () => {
    const { id, name } = await createProject();
    const url = `/api/projects/${id}`;
    const never = await refused(url);
    expect(never).toMatchObject({ code: 'finalize_qa_not_ready', gap: { check: null } });
    expect(never.error).toContain('Run the readiness check.');

    checked(id as string, 'app_runs', [
      { id: 'boot', status: 'passed', detail: 'ok', nextStep: null },
      {
        id: 'data',
        status: 'failed',
        detail: 'Without data: Orders.',
        nextStep: 'Orders is empty: add orders to the seed.',
      },
    ]);
    const failed = await refused(url);
    expect(failed.gap).toMatchObject({ check: 'data' });
    expect(failed.error).toContain('"Main screens show data"');
    expect(failed.error).toContain('Orders is empty: add orders to the seed.');
    // The settings alias goes through the same gate.
    await request
      .patch(`${url}/settings`)
      .send({ finalizeQa: { mode: 'required' } })
      .expect(409);

    const after = (await request.get(url).expect(200)).body as Body;
    expect(after.name).toBe(name);
    expect(after.finalizeQa).toBeUndefined();
    // Saving anything else about it is not turning it on.
    await request
      .patch(url)
      .send({ finalizeQa: { mode: 'off', maxCases: 4, productionLikeData: true } })
      .expect(200);
  });

  it('is allowed from testable, also when the result is out of date', async () => {
    const { id } = await createProject();
    checked(id as string, 'production_like');
    const url = `/api/projects/${id}/qa/readiness`;
    expect((await request.get(url).expect(200)).body).toMatchObject({
      outOfDate: true,
      canTurnOn: true,
    });
    await request
      .patch(`/api/projects/${id}`)
      .send({ finalizeQa: { mode: 'required' } })
      .expect(200);
  });

  it('stays on and changeable for a project that has it on', async () => {
    const { id } = await createProject();
    const url = `/api/projects/${id}`;
    checked(id as string, 'testable');
    await request
      .patch(url)
      .send({ finalizeQa: { mode: 'advisory' } })
      .expect(200);
    checked(id as string, 'none');
    const res = await request
      .patch(url)
      .send({ finalizeQa: { mode: 'required', maxFixRounds: 1 } })
      .expect(200);
    expect((res.body as Body).finalizeQa).toEqual({ mode: 'required', maxFixRounds: 1 });
  });

  it('can be forced by a person, not by an agent, and does not store that', async () => {
    const { id } = await createProject();
    const url = `/api/projects/${id}`;
    const finalizeQa = { mode: 'advisory', overrideReadiness: true };
    const agent = await request
      .patch(url)
      .set('X-Agent-Hub-Session-Id', 'some-session')
      .send({ finalizeQa })
      .expect(403);
    expect((agent.body as Body).code).toBe('override_needs_person');
    const res = await request.patch(url).send({ finalizeQa }).expect(200);
    expect((res.body as Body).finalizeQa).toEqual({ mode: 'advisory' });
  });
});
