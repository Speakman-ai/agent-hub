import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readBillingEvents } from '../billing/billing-events.js';
import { setStripeTransport } from '../billing/stripe-client.js';
import { getDb } from '../db.js';
import { judgeShippedEpics } from '../product-owner-results.js';
import { listProductRuns } from '../product-owner-store.js';
import { findProject } from '../project-model.js';
import { billingEventLines } from '../../shared/utils/billingEvents.js';
import { autonomy } from '../test/autonomy.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import { PRICING_EPIC, seedProductOwner } from './product-owner.js';
import {
  REVENUE_HISTORY_PROJECTS,
  seedRevenueHistory,
  type SeedRevenueHistory,
} from './revenue-history.js';
import { stripeStandIn } from './stripe-stand-in.js';

const NOW = Date.parse('2027-01-20T10:00:00Z');
let request: Awaited<ReturnType<typeof getRequest>>;
let restore: () => void;
beforeAll(async () => {
  request = await getRequest();
  restore = setStripeTransport(stripeStandIn);
}, 60_000);
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
afterAll(() => {
  restore();
  vi.useRealTimers();
});

async function seeded(kind: SeedRevenueHistory) {
  const id = REVENUE_HISTORY_PROJECTS[kind];
  await createProject({ id, name: id });
  const agent = await createAgent({ projectId: id });
  const project = findProject(id)!;
  project.autonomy = autonomy({ ownerUserId: 'owner' });
  // The second time is another boot.
  for (let n = 0; n < 2; n++) {
    await seedRevenueHistory(project, kind);
    if (kind === 'reversed' || kind === 'upgraded') continue;
    await seedProductOwner({
      ...{ project, kind, agentId: String(agent.id) },
      send: async (method, url, json, headers = {}) => {
        const verb = method.toLowerCase() as 'get' | 'post' | 'put';
        const res = await request[verb](url)
          .set(headers)
          .send(json as object);
        if (res.status >= 400) throw new Error(`${method} ${url}: ${res.status}`);
        return res.body;
      },
    });
  }
  return project;
}

it('has one dispute, which is won', async () => {
  const read = readBillingEvents(await seeded('reversed'))!;
  expect(read).toMatchObject({ problem: null, events: [{ kind: 'dispute', status: 'won' }] });
});

it('names Pro nowhere as the plan of a payment for Basic', async () => {
  const project = await seeded('upgraded');
  const { events } = readBillingEvents(project)!;
  expect(events.map((e) => [e.kind, e.currentPlans])).toEqual([
    ['dispute', ['Basic']],
    ['dispute', ['Pro']],
    ['refund', ['Pro']],
    ['dispute', ['Basic']],
  ]);
  const card = getDb()
    .prepare("SELECT title, description FROM kanban_cards WHERE source_type = 'payment_rate'")
    .all() as Array<{ title: string; description: string }>;
  expect(card).toHaveLength(1);
  expect(card[0]!.title).toMatch(/^Dispute rate too high/);
  expect(card[0]!.description).toContain('when this card was filed: 2 Basic, 1 Pro');
  for (const text of [...events.map((e) => billingEventLines(e).join(' ')), card[0]!.description]) {
    expect(text).toMatch(/when (paying|they paid) (is|are) not known/);
  }
});

it.each<[SeedRevenueHistory, object]>([
  ['switched', { result: 'unknown', before: null, after: null }],
  ['rekeyed', { result: 'moved', before: 10, after: 40 }],
])('judges the epic of %s as the feature map says', async (kind, result) => {
  const project = await seeded(kind);
  judgeShippedEpics(project, 7, NOW);
  const runs = listProductRuns(project.id);
  expect(runs).toHaveLength(1);
  expect(JSON.parse(runs[0]!.result_json!)).toMatchObject({ epicName: PRICING_EPIC, ...result });
  // Both values are there, so it is the accounts that decide.
  const values = getDb()
    .prepare('SELECT value FROM goal_measure_values WHERE project_id = ? ORDER BY day')
    .pluck();
  expect(values.all(project.id)).toEqual([kind === 'switched' ? 50 : 10, 40]);
});
