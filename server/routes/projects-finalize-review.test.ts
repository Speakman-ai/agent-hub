/**
 * Project.finalizeReview.allowDiffOnly: off by default, a person may turn it
 * on, an agent may not.
 */
import '../test/setup.js';
import type supertest from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getRequest, createProject } from '../test/helpers.js';
import config from '../config.js';

let request: supertest.Agent;
const originalApiKey = config.apiKey;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

afterAll(() => {
  config.apiKey = originalApiKey;
});

describe('finalizeReview.allowDiffOnly', () => {
  it('is off by default and can be turned on and off by a person', async () => {
    const project = await createProject();
    const id = project.id as string;
    const before = await request.get(`/api/projects/${id}`).expect(200);
    expect(before.body.finalizeReview?.allowDiffOnly ?? false).toBe(false);

    const on = await request
      .patch(`/api/projects/${id}`)
      .send({ finalizeReview: { allowDiffOnly: true } })
      .expect(200);
    expect(on.body.finalizeReview).toEqual({ allowDiffOnly: true });

    const off = await request
      .patch(`/api/projects/${id}`)
      .send({ finalizeReview: { allowDiffOnly: false } })
      .expect(200);
    expect(off.body.finalizeReview).toEqual({ allowDiffOnly: false });
  });

  it('refuses the global API key that spawned agents carry', async () => {
    const project = await createProject();
    config.apiKey = 'diff-only-secret';
    const res = await request
      .patch(`/api/projects/${project.id as string}`)
      .set('x-api-key', 'diff-only-secret')
      .send({ finalizeReview: { allowDiffOnly: true } })
      .expect(403);
    expect(res.body.code).toBe('finalize_review_diff_only_requires_person');
    config.apiKey = originalApiKey;
  });

  it('rejects a malformed value', async () => {
    const project = await createProject();
    await request
      .patch(`/api/projects/${project.id as string}`)
      .send({ finalizeReview: { allowDiffOnly: 'yes' } })
      .expect(400);
  });
});
