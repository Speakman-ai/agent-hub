import '../test/setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getRequest } from '../test/helpers.js';
import type { RouteDeps } from '../types.js';
import type { PipelineMetrics } from '../../shared/utils/pipelineMetrics.js';
import { seedFixturePipelineMetrics } from './pipeline-metrics.js';
import type { HubRequest } from './seed.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'seed-pipeline-metrics-'));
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

it('leaves a project with rates and one with too few merges, once', async () => {
  const [projectId, quietProjectId] = [`books-${Date.now()}`, `corner-${Date.now()}`];
  const seed = () =>
    seedFixturePipelineMetrics({ request, dataDir, deps, projectId, quietProjectId });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);
  const metrics = async (id: string) =>
    (
      (await request('GET', `/api/projects/${id}/stats/pipeline?months=6`)).body as {
        pipeline: PipelineMetrics;
      }
    ).pipeline;

  const { overall, by_agent } = await metrics(projectId);
  expect(overall).toMatchObject({
    ...{ merged_cards: 24, unmerged_runs: 3 },
    review_first_pass: { rate: 0.75, numerator: 18, denominator: 24 },
    ci_first_pass: { numerator: 20, denominator: 24 },
    qa_first_pass: { numerator: 18, denominator: 20, excluded: { nothing_to_test: 4 } },
    human_touches: { numerator: 10, denominator: 24, zero_touch_cards: 16 },
    escaped_defects: { numerator: 1, denominator: 24, provisional: true },
    cost_per_card: { enough: true, complete: true },
  });
  expect(by_agent.map((a) => [a.agent_id, a.merged_cards])).toEqual([
    [`${projectId}-dev`, 16],
    [`${projectId}-web`, 8],
  ]);

  const quiet = (await metrics(quietProjectId)).overall;
  expect(quiet).toMatchObject({
    review_first_pass: { rate: null, denominator: 2, reason: 'not enough data' },
    cost_per_card: { rate: null, numerator: null, reason: 'no cost data recorded' },
  });
});
