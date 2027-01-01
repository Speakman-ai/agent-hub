import type supertest from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { setStripeTransport } from '../billing/stripe-client.js';
import { projectRevenue, revenueMonth } from '../billing/revenue-figures.js';
import { listReports } from '../operations-report-store.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import { REVENUE_PROJECTS, seedRevenue, type SeedRevenue } from './revenue.js';
import { stripeStandIn } from './stripe-stand-in.js';

let request: supertest.Agent;
let restore: () => void;
beforeAll(async () => {
  request = await getRequest();
  restore = setStripeTransport(stripeStandIn);
}, 60_000);
afterAll(() => {
  restore();
  vi.useRealTimers();
});

async function seeded(kind: SeedRevenue) {
  const id = REVENUE_PROJECTS[kind];
  if (findProject(id)) await request.delete(`/api/projects/${id}`).expect(204);
  await createProject({ id, name: id });
  const project = findProject(id)!;
  project.autonomy = autonomy({ ownerUserId: 'owner' });
  for (let n = 0; n < 2; n++) await seedRevenue(project, kind, () => {});
  return project;
}

// The feature map names these figures. The second time is the first minutes of a month.
it.each(['2027-01-20T10:00:00Z', '2027-03-01T00:04:00Z'])(
  'has the figures of the feature map at %s',
  async (now) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    const month = async (kind: SeedRevenue) => projectRevenue(await seeded(kind), revenueMonth())!;
    const shop = {
      money: [{ revenue: 18_500, refunds: 1000, disputes: 1000, fees: 2890, netIncome: 13_610 }],
      subscriptions: { recurring: [{ amount: 4000 }], payingCustomers: 4, trialing: 1 },
      changes: { started: 5, cancelled: 2, trialsEnded: 2, trialsConvertedAtMost: 1 },
    };
    if (now.startsWith('2027-01')) {
      expect(await month('shop')).toMatchObject({ ...shop, costUsd: 30.25, differenceUsd: 105.85 });
      expect(await month('private')).toMatchObject({ ...shop, differenceUsd: -43.9 });
      expect(await month('planned')).toMatchObject(shop);
      expect((await month('euro')).money).toMatchObject([{ currency: 'eur', netIncome: 13_610 }]);
      expect(await month('unread')).toMatchObject({ money: null, costUsd: 12 });
      return;
    }
    expect(await month('shop')).toMatchObject({ money: [{ netIncome: 13_610 }] });
  },
);

it('has a report with income and cost of its week', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-20T10:00:00Z') });
  const { id } = await seeded('reported');
  const [report] = listReports(id, 1);
  const section = JSON.parse(report!.content).sections.find((s: any) => s.key === 'revenue');
  expect(section.figures.map((f: any) => f.value)).toEqual([42, 136.1, 94.1]);
  expect(JSON.stringify(section.lists)).toContain('Monthly recurring revenue: $40.00');
});
