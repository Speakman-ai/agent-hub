import '../test/setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listCheckProposals } from '../check-proposals.js';
import { getRequest } from '../test/helpers.js';
import type { RouteDeps } from '../types.js';
import { seedFixtureCheckProposals } from './check-proposals.js';
import type { HubRequest } from './seed.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'seed-check-proposals-'));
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

it('leaves a proposal of each trigger, one approved and one dismissed, once', async () => {
  const projectId = `studio-${Date.now()}`;
  const seed = () => seedFixtureCheckProposals({ request, dataDir, deps, projectId });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);
  const proposals = listCheckProposals(deps.stmts, projectId, () => true);
  expect(proposals.map((p) => [p.trigger, p.status, p.evidence.length]).sort()).toEqual([
    ['chat_correction', 'proposed', 2],
    ['chat_correction', 'started', 1],
    ['escaped_defect', 'proposed', 1],
    ['qa_failure', 'proposed', 2],
    ['review_category', 'dismissed', 3],
    ['review_category', 'proposed', 3],
    ['tool_error', 'proposed', 3],
  ]);
});
