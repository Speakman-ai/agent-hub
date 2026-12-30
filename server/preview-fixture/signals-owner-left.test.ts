import type supertest from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import type { SignalCardDeps } from '../signals/signal-cards.js';
import { getRequest } from '../test/helpers.js';
import type { SignalList, SignalOwnerList } from '../../shared/utils/signals.js';
import type { HubRequest } from './seed.js';
import { seedFixtureSignalsOwnerLeft } from './signals-owner-left.js';

let agent: supertest.Agent;
let deps: SignalCardDeps;
const request: HubRequest = async (method, url, body) => {
  const req = agent[method.toLowerCase() as 'get' | 'post'](url);
  const res = await (body && 'json' in body ? req.send(body.json as object) : req);
  return { status: res.status, body: res.body };
};
beforeAll(async () => {
  agent = await getRequest();
  deps = (await import('../index.js')).routeDeps;
}, 60_000);

it('leaves a project whose session owner is gone, with two pages of signals, once', async () => {
  const projectId = `day-${Date.now()}`;
  const seed = () => seedFixtureSignalsOwnerLeft({ request, cwd: '/tmp', deps, projectId });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);

  const { current } = (await agent.get(`/api/projects/${projectId}/signals/owners`).expect(200))
    .body as SignalOwnerList;
  expect(current).toMatchObject({ available: false, name: 'former-lead@example.com' });
  const url = `/api/projects/${projectId}/signals`;
  const all = (await agent.get(`${url}?limit=20`).expect(200)).body as SignalList;
  expect(all.total).toBe(26);
  expect(all.nextCursor).toBeTruthy();
  const held = (await agent.get(`${url}?held=true`).expect(200)).body as SignalList;
  expect(held.signals.map((s) => [s.source, s.heldReason])).toEqual([
    ['infra_alert', 'missing_owner'],
    ['infra_alert', 'missing_owner'],
  ]);
});
