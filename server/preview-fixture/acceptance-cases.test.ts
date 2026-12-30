import type supertest from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { getRequest } from '../test/helpers.js';
import { seedFixtureAcceptanceCases } from './acceptance-cases.js';
import { seedPreviewFixture, type HubRequest } from './seed.js';

let agent: supertest.Agent;
const request: HubRequest = async (method, url, body) => {
  let req = agent[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](url);
  if (body && 'json' in body) req = req.send(body.json as object);
  else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
  const res = await req;
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  agent = await getRequest();
}, 60_000);

it('leaves a card with each kind of list, once', async () => {
  const projectId = `preview-cases-${Date.now()}`;
  await seedPreviewFixture({ request, cwd: '/tmp', projectId });
  expect(seedFixtureAcceptanceCases(projectId)).toBe(4);
  expect(seedFixtureAcceptanceCases(projectId)).toBe(0);
  const res = await agent.get(`/api/projects/${projectId}/board/cards`).expect(200);
  const states = (res.body as Array<Record<string, unknown>>)
    .filter((c) => c.acceptance_case_state !== 'none')
    .map((c) => `${c.acceptance_case_state} ${c.acceptance_case_decided_by}`);
  expect(states.sort()).toEqual([
    'approved auto',
    'approved user',
    'draft null',
    'not_needed user',
  ]);
});
