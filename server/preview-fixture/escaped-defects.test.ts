import '../test/setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getAcceptanceCases } from '../card-acceptance-cases.js';
import { cardEscapedDefects, listEscapedDefects } from '../signals/escaped-defects.js';
import { getRequest } from '../test/helpers.js';
import type { RouteDeps } from '../types.js';
import { seedFixtureEscapedDefects } from './escaped-defects.js';
import type { HubRequest } from './seed.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'seed-escaped-defects-'));
let agent: supertest.Agent;
let deps: RouteDeps;
const request: HubRequest = async (method, url, body) => {
  const req = agent[method.toLowerCase() as 'get' | 'post'](url);
  const res = await (body && 'json' in body ? req.send(body.json as object) : req);
  return { status: res.status, body: res.body };
};
beforeAll(async () => {
  agent = await getRequest();
  deps = (await import('../index.js')).routeDeps;
}, 60_000);
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

it('leaves a project with a link of each kind to look at, once', async () => {
  const projectId = `shop-${Date.now()}`;
  const seed = () => seedFixtureEscapedDefects({ request, dataDir, deps, projectId });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);
  const links = listEscapedDefects({ projectId, includeRemoved: true });
  expect(
    links.map((l) => [l.cause.cardTitle, l.matchedBy, l.confidence, l.state, l.defect.cardTitle]),
  ).toEqual([
    [
      ...['Show the basket total', 'revert', 'certain', 'unconfirmed'],
      'Take the basket total out again',
    ],
    [
      ...['Remember the last search', 'path', 'medium', 'removed'],
      'Bug report: The search box is empty after a restart',
    ],
    [
      ...['Take card payments', 'release_path', 'high', 'unconfirmed'],
      'Log issue: PaymentError: Card was charged twice',
    ],
  ]);
  const revertCard = links[0]!.defect.cardId!;
  expect(getAcceptanceCases({ projectId, cardId: revertCard }).state).toBe('not_needed');
  expect(cardEscapedDefects(projectId, revertCard).proposedCase).toMatchObject({
    title: expect.stringContaining('Does not happen again'),
  });
  const cardId = links[2]!.defect.cardId!;
  expect(getAcceptanceCases({ projectId, cardId })).toMatchObject({
    state: 'draft',
    cases: [{ featureId: 'checkout' }],
  });
});
