import type supertest from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { setStripeTransport } from '../billing/stripe-client.js';
import { projectRevenue, revenueMonth } from '../billing/revenue-figures.js';
import { listReports } from '../operations-report-store.js';
import { findProject } from '../project-model.js';
import { readBillingEvents } from '../billing/billing-events.js';
import { getDb, getStmts } from '../db.js';
import { getOrgsDb } from '../orgs.js';
import { computeSessionNeedsInput } from '../session-needs-input.js';
import { autonomy } from '../test/autonomy.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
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
  await createAgent({ projectId: id });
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

it('has one of each billing event, in the report too, and asks a person about work on the app only', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-20T10:00:00Z') });
  const project = await seeded('events');
  const { events, rates } = readBillingEvents(project)!;
  expect(events.map((e) => e.kind).sort()).toEqual(['dispute', 'failed_renewal', 'refund']);
  expect(Date.parse(events.find((e) => e.kind === 'dispute')!.dueBy!)).toBeGreaterThan(Date.now());
  expect(rates.map((r) => r.percent)).toEqual([null, null]);
  const [report] = listReports(project.id, 1);
  const section = JSON.parse(report!.content).sections.find((s: any) => s.key === 'billing_events');
  expect(section.figures.map((f: any) => f.value)).toEqual([1, 1, 1]);
  for (const n of [1, 2, 3, 4, 5, 6, 8, 9]) {
    const [, answer] = getStmts().getMessages.all(`${project.id}-buyer-${n}`) as any[];
    expect(answer.content).toContain('Agent Hub does not');
    expect(computeSessionNeedsInput(getStmts(), `${project.id}-buyer-${n}`)).toBeNull();
  }
  const waiting = getOrgsDb()
    .prepare(
      'SELECT session_id, action, target, status FROM approval_requests WHERE project_id = ? ORDER BY session_id',
    )
    .all(project.id);
  expect(waiting).toEqual([
    {
      ...{ session_id: `${project.id}-buyer-10`, action: 'publish', status: 'pending' },
      target: 'the refund policy page',
    },
    {
      ...{ session_id: `${project.id}-buyer-7`, action: 'publish', status: 'pending' },
      target: 'the refund policy page of the app',
    },
  ]);
});

it('has one project above the dispute level with a card, and one below it', async () => {
  const cards = (id: string) =>
    getDb()
      .prepare(
        `SELECT COUNT(*) FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
          WHERE b.project_id = ? AND c.source_type = 'payment_rate'`,
      )
      .pluck()
      .get(id);
  const [disputed, calm] = [await seeded('disputed'), await seeded('calm')];
  expect(readBillingEvents(disputed)!.rates[0]).toMatchObject({ above: true, count: 3 });
  expect(readBillingEvents(calm)!.rates[0]).toMatchObject({ above: false, count: 1 });
  expect([cards(disputed.id), cards(calm.id)]).toEqual([1, 0]);
});
