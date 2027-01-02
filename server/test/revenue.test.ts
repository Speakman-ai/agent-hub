/**
 * What an app earns, from Stripe's answers to everything that shows it, through the real
 * app. Stripe is a stand-in: nothing here leaves the process.
 */
import { randomUUID } from 'crypto';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import {
  setStripeTransport,
  type StripeRequest,
  type StripeTransport,
} from '../billing/stripe-client.js';
import { forgetStripe } from '../billing/stripe-connection.js';
import { insertPlan, setCurrentPrice } from '../billing/plan-catalog-store.js';
import {
  deleteStripeConnection,
  saveStripeConnection,
} from '../billing/stripe-connection-store.js';
import { projectRevenue } from '../billing/revenue-figures.js';
import { REVENUE_TABLES } from '../billing/revenue-schema.js';
import { billingRecords, forgetRevenue, ledgerSources } from '../billing/revenue-store.js';
import { createRevenueSync } from '../billing/revenue-sync.js';
import config from '../config.js';
import { currentDbHandle, getDb } from '../db.js';
import { goalMeasureSource, type GoalMeasureResult } from '../goal-measure-registry.js';
import { createMembership } from '../memberships-store.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { standInAccount, standInKey } from '../preview-fixture/stripe-stand-in.js';
import {
  BUYER_TRACES,
  answerFrom,
  dispute,
  emptyAccount,
  entry,
  refund,
  shopAccount,
  subscription,
  type StandInData,
} from '../preview-fixture/stripe-stand-in-data.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { judgeShippedEpics } from '../product-owner-results.js';
import { getProductRun, insertProductRun, stampProductEpicStart } from '../product-owner-store.js';
import { recordGoalMeasures } from '../project-goals.js';
import { goalReadingsBetween, recordGoalGap, recordGoalValue } from '../project-goals-store.js';
import { addProjectMember } from '../project-members-store.js';
import { findProject } from '../project-model.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';
import {
  compareLines,
  moneyText,
  planTitle,
  subscriptionNotes,
  type ProjectRevenueWire,
} from '../../shared/utils/projectRevenue.js';
import type { PlanValues } from '../../shared/utils/billingPlans.js';
import { autonomy } from './autonomy.js';
import { createProject, getRequest } from './helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-28T10:00:00Z');
const MONTH = Date.parse('2026-12-01T00:00:00Z');
/** From the begin of the month to an hour ago. */
const at = (part: number) => MONTH + part * (NOW - HOUR - MONTH);
const on = (day: string, hour = 12) => Date.parse(`${day}T00:00:00Z`) + hour * HOUR;

let request: supertest.Agent;
let project: Project;
let account: string;
let data: StandInData;
let asked: StripeRequest[] = [];
/** Answers instead of the stand-in when it gives something. */
let instead: (r: StripeRequest) => ReturnType<StripeTransport> | null = () => null;
const logged: string[] = [];

const stripe: StripeTransport = async (r) => {
  asked.push(r);
  const other = instead(r);
  if (other) return other;
  // A copy, as over the network.
  const body = structuredClone(answerFrom(data, r.path, r.params));
  return body
    ? { status: 200, body }
    : { status: 404, body: { error: { message: 'No such object' } } };
};
const down: typeof instead = async () => {
  throw new Error('connect ETIMEDOUT');
};

const key = () => ({ orgId: getActiveOrgId(), projectId: project.id });
const accountKey = () => ({ ...key(), accountId: account });
function connect(name = randomUUID().replace(/-/g, '').slice(0, 12)) {
  account = standInAccount('live', name);
  saveStripeConnection({
    ...{ ...key(), mode: 'live', accountId: account, accountFrom: 'stripe' },
    ...{ webhookSecret: null, connectedBy: null, now: Date.now(), nextCheckAt: NOW + 365 * DAY },
    hubKey: standInKey('live', 'hub', name),
    appKey: standInKey('live', 'app', name),
    ...{ managedExpected: true, managedState: 'active', managedFrom: 'person', managedAt: NOW },
  });
}
const sleep = vi.fn(async () => {});
/** A round of a Hub that has just started. */
const round = (time = Date.now()) => {
  vi.setSystemTime(time);
  return createRevenueSync({ sleep, chance: () => 0 }).tick();
};
const revenue = (from = '2026-12-01', to = '2026-12-28'): ProjectRevenueWire =>
  projectRevenue(project, { from, to })!;
const spend = (usd: number, time: number, id = project.id) =>
  getDb()
    .prepare(
      `INSERT INTO model_spend_turns (turn_id, project_id, session_id, agent_id, engine, cost_usd, recorded_at)
       VALUES (?, ?, 's', 'a', 'claude-code', ?, ?)`,
    )
    .run(randomUUID(), id, usd, new Date(time).toISOString().slice(0, 19).replace('T', ' '));
const measured = (source: string) =>
  goalMeasureSource(source)!.read({
    ...{ project, org: currentDbHandle(), orgId: getActiveOrgId(), now: Date.now() },
    measure: { id: 'm', name: 'M', source, unit: null },
  }) as GoalMeasureResult;
const measure = (source: string) => {
  const { basis: _of, ...figure } = measured(source);
  return figure;
};
const report = async (from: string, to: string, of = project) =>
  (
    await buildReport({
      ...{ project: of, orgId: getActiveOrgId(), now: Date.now() },
      ...{ from: Date.parse(from), to: Date.parse(to) },
    })
  ).content.sections.find((s) => s.key === 'revenue');
const input = async (of = project) =>
  (await gatherProductInputs({ project: of, now: Date.now(), deps: {} as never })).find(
    (i) => i.key === 'revenue',
  )!;

const SHOP = {
  ...{ currency: 'usd', payments: 6, revenue: 18_500, tax: 1300, refunds: 1000 },
  ...{ disputes: 1000, fees: 2890, other: 0, netIncome: 13_610 },
};

beforeAll(async () => {
  request = await getRequest();
  for (const level of ['log', 'warn', 'error'] as const) {
    const real = console[level].bind(console);
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
      real(...args);
    });
  }
}, 60_000);
let restore: () => void;
beforeEach(async () => {
  restore = setStripeTransport(stripe);
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  [asked, instead] = [[], () => null];
  const { id } = await createProject({ name: 'Shop' });
  project = findProject(id as string)!;
  project.autonomy = autonomy({});
  data = shopAccount(at);
});
afterEach(() => {
  forgetStripe(key());
  forgetRevenue(key());
  config.apiKey = null;
  restore();
  vi.useRealTimers();
});
afterAll(() => vi.restoreAllMocks());

describe('the figures', () => {
  it('are right for payments, a refund, a dispute and subscriptions', async () => {
    connect();
    spend(30.25, at(0.5));
    await round();
    const { body } = await request.get(`/api/projects/${project.id}/revenue`).expect(200);
    expect(body).toMatchObject({
      ...{ from: '2026-12-01', to: '2026-12-28', connected: true, problem: null },
      money: [SHOP],
      subscriptions: {
        recurring: [{ currency: 'usd', amount: 4000 }],
        ...{ payingCustomers: 4, running: 4, trialing: 1 },
      },
      changes: { started: 5, cancelled: 2, trialsEnded: 2, trialsConvertedAtMost: 1 },
      ...{ costUsd: 30.25, differenceUsd: 105.85, differenceProblem: null },
    });
    expect(body.plans).toMatchObject([
      { priceId: 'price_monthly', subscriptions: 3, monthly: 3000 },
      { priceId: 'price_yearly', subscriptions: 1, amount: 12_000, monthly: 1000 },
    ]);
    // The days add up to the period.
    const sum = (field: string) => body.days.reduce((n: number, d: any) => n + d[field], 0);
    for (const field of ['revenue', 'refunds', 'disputes', 'fees', 'netIncome'] as const) {
      expect(sum(field), field).toBe(SHOP[field]);
    }
    expect(asked.every((r) => r.method === 'GET' && r.key.startsWith('rk_live_hub_'))).toBe(true);
  });

  it('count a payment once when rounds overlap or begin anew', async () => {
    connect();
    await round(NOW - HOUR);
    await round(NOW);
    const first = revenue();
    expect(first.money).toEqual([SHOP]);
    getOrgsDb().prepare('UPDATE revenue_sync SET next_at = 0').run();
    await round();
    expect(revenue()).toEqual(first);
    forgetRevenue(key());
    await round();
    expect(revenue()).toEqual(first);
  });

  it('put a late refund and a dispute that is won on the days Stripe booked them', async () => {
    data = emptyAccount();
    data.balance_transactions = [
      entry('a', on('2026-11-10'), 5000, { fee: 200 }),
      entry('b', on('2026-11-10'), 5000, { fee: 200 }),
    ];
    connect();
    await round(on('2026-11-11'));
    data.balance_transactions.push(
      entry('r', on('2026-12-05'), -5000, { type: 'refund', source: 're_a' }),
      entry('d', on('2026-12-06'), -5000, {
        ...{ fee: 1500, type: 'adjustment', category: 'dispute', source: 'dp_b' },
      }),
    );
    data.refunds = [refund('a', on('2026-12-05'), 5000)];
    data.disputes = [dispute('b', on('2026-12-06'), 5000)];
    await round(on('2026-12-07'));
    expect(revenue('2026-12-01', '2026-12-07').money).toMatchObject([
      { revenue: 0, refunds: 5000, disputes: 5000, fees: 1500, netIncome: -11_500 },
    ]);
    data.disputes[0]!.status = 'won';
    data.balance_transactions.push(
      entry('w', on('2026-12-20'), 5000, {
        ...{ type: 'adjustment', category: 'dispute_reversal', source: 'dp_b' },
      }),
    );
    await round(NOW);
    const days = revenue().days!.map((d) => [d.day, d.refunds, d.disputes, d.netIncome]);
    expect(days).toEqual([
      ['2026-12-20', 0, -5000, 5000],
      ['2026-12-06', 0, 5000, -6500],
      ['2026-12-05', 5000, 0, -5000],
    ]);
    expect(revenue('2026-11-01', '2026-11-30').money).toMatchObject([{ netIncome: 9600 }]);
    expect(billingRecords(accountKey())).toMatchObject({
      refunds: [{ id: 're_a', chargeId: 'ch_a', amount: 5000 }],
      disputes: [{ id: 'dp_b', status: 'won', dueBy: on('2026-12-13') }],
    });
  });

  it('take tax out of a refund where Stripe gives it back, and a failed refund back in', async () => {
    data = emptyAccount();
    const refunded = { type: 'refund', source: 're_a' };
    data.balance_transactions = [
      entry('a', at(0.1), 1200, { fee: 50, tax: 200 }),
      entry('back', at(0.2), -1200, { ...refunded, tax: -200 }),
      entry('failed', at(0.3), 1200, { ...refunded, type: 'refund_failure', tax: 200 }),
      entry('fee', at(0.4), -300, { type: 'stripe_fee' }),
      entry('fix', at(0.5), 70, { type: 'adjustment' }),
    ];
    connect();
    await round();
    expect(revenue().money).toMatchObject([
      { revenue: 1000, tax: 200, refunds: 0, fees: 350, other: 70, netIncome: 720 },
    ]);
  });

  it('do not make up a net income from an entry nobody knows', async () => {
    data.balance_transactions.push(entry('x', at(0.6), -700, { type: 'moon_levy' }));
    connect();
    await round();
    const read = revenue();
    expect(read.money).toMatchObject([{ revenue: 18_500, netIncome: null }]);
    expect([read.differenceUsd, compareLines(read)[1]!.value]).toEqual([null, 'Not readable']);
  });

  it('read more than a page, and go on where a round was cut short', async () => {
    data = emptyAccount();
    data.balance_transactions = Array.from({ length: 250 }, (_, i) =>
      entry(String(i), at(i / 250), 100),
    );
    data.balance_transactions.push(entry('old', on('2026-02-01'), 900));
    connect();
    instead = (r) =>
      r.path.endsWith('balance_transactions') && r.params.starting_after ? down(r) : null;
    await round(NOW - HOUR);
    expect(revenue()).toMatchObject({ money: null, problem: expect.stringContaining('reached') });
    const { until } = getOrgsDb()
      .prepare('SELECT ledger_until AS until FROM revenue_sync WHERE project_id = ?')
      .get(project.id) as { until: number };
    expect(until).toBeGreaterThan(on('2026-02-01'));
    [instead, asked] = [() => null, []];
    await round(NOW);
    const begins = asked
      .filter((r) => r.path.endsWith('balance_transactions'))
      .map((r) => (r.params.created as { gte: number }).gte * 1000);
    expect(Math.min(...begins)).toBe(until - 2 * DAY);
    expect(revenue().money).toMatchObject([{ payments: 250, revenue: 25_000 }]);
    expect(revenue('2026-02-01', '2026-02-28').money).toMatchObject([{ revenue: 900 }]);
  });
});

describe('subscriptions', () => {
  it('count ending ones, and not late, paused, unpaid, free ones or trials', async () => {
    data = emptyAccount();
    data.subscriptions = [
      subscription('ending', at(0.1), {}, { cancel_at_period_end: true }),
      subscription('reduced', at(0.1), {}, { discounts: ['di_1'] }),
      subscription('two', at(0.1), {}, { customer: 'cus_ending' }),
      subscription('late', at(0.1), {}, { status: 'past_due' }),
      subscription('free', at(0.1), { amount: 0 }),
      subscription('paused', at(0.1), {}, { pause_collection: { behavior: 'void' } }),
      subscription('unpaid', at(0.1), {}, { status: 'unpaid' }),
      subscription('trial', at(0.1), {}, { status: 'trialing', trial_end: NOW / 1000 + 900 }),
      subscription('never', at(0.1), {}, { status: 'incomplete_expired' }),
    ];
    connect();
    await round();
    const { subscriptions, changes } = revenue();
    expect(subscriptions).toMatchObject({
      recurring: [{ amount: 3000 }],
      ...{ payingCustomers: 2, running: 3, ending: 1, discounted: 1 },
      ...{ trialing: 1, pastDue: 1 },
    });
    expect(subscriptionNotes(subscriptions!).join(' ')).toContain('1 subscription has a discount');
    expect(changes!.started).toBe(8);
  });

  it('say nothing about payments, and read nothing that only looks like one', async () => {
    connect();
    await round();
    expect(asked.map((r) => r.path)).not.toContain('/v1/charges');
    const note = 'Agent Hub cannot see whether each one was paid for.';
    expect(subscriptionNotes(revenue().subscriptions!).join(' ')).toContain(note);
    expect((await input()).text).toContain(note);
    expect(JSON.stringify(await report('2026-12-22', '2026-12-29'))).toContain(note);
    for (const source of ['monthly_recurring_revenue', 'paying_customers']) {
      expect(goalMeasureSource(source)!.description).toContain('Stripe has as active');
    }
  });

  it('are the same whatever their customers buy besides', async () => {
    data = emptyAccount();
    const due = on('2026-12-28', 8);
    data.subscriptions = [
      subscription('a', on('2026-12-14'), { periodStart: due }, { trial_end: due / 1000 }),
      subscription('b', on('2026-12-14'), {}, { status: 'canceled', ended_at: due / 1000 }),
    ];
    connect();
    await round(NOW - HOUR);
    const { subscriptions, changes } = revenue();
    data.balance_transactions.push(entry('a', due + HOUR, 1000), entry('b', due + HOUR, 1000));
    await round(NOW);
    expect(revenue()).toMatchObject({
      subscriptions: { ...subscriptions, at: expect.any(String) },
      ...{ changes, money: [{ revenue: 2000 }] },
    });
  });

  describe('of a period that is over', () => {
    const due = on('2026-12-20', 8);
    const began = on('2026-12-06');
    const trial = { trial_end: due / 1000 };
    const past = () => revenue('2026-12-01', '2026-12-21').changes;
    const look = async (subscriptions: object[], time: number) => {
      Object.assign(data, { ...emptyAccount(), subscriptions });
      await round(time);
    };
    beforeEach(() => connect());

    it('do not follow a price or status of later', async () => {
      const then = [subscription('a', began), subscription('free', began, { amount: 0 })];
      const ended = { status: 'canceled', ended_at: due / 1000 };
      const gone = (amount: number) => subscription('gone', began, { amount }, ended);
      await look([...then, gone(1000)], on('2026-12-21'));
      const before = past();
      expect(before).toEqual({
        ...{ started: 3, cancelled: 1, trialsEnded: 0, trialsConvertedAtMost: 0 },
      });
      const swapped = [subscription('a', began, { amount: 0 }), subscription('free', began)];
      await look([...swapped, gone(0)], NOW);
      expect(past()).toEqual(before);
      await look(
        [subscription('a', began, {}, { status: 'past_due' }), ...then.slice(1), gone(0)],
        NOW + HOUR,
      );
      expect(past()).toEqual(before);
    });

    it('keep a trial that went on, also when it is cancelled soon or gets another one', async () => {
      const after = (more: object) =>
        subscription('a', began, { periodStart: due }, { ...trial, ...more });
      const wentOn = { trialsEnded: 1, trialsConvertedAtMost: 1 };
      await look([after({})], due + HOUR);
      expect(revenue('2026-12-01', '2026-12-20').changes).toMatchObject(wentOn);
      await look([after({ status: 'canceled', ended_at: due / 1000 + 1800 })], on('2026-12-21'));
      expect(past()).toMatchObject({ ...wentOn, cancelled: 1 });
      const again = { trial_end: NOW / 1000 + 86_400, status: 'trialing' };
      await look([subscription('a', began, { periodStart: NOW - DAY }, again)], NOW);
      expect(past()).toMatchObject(wentOn);
    });

    it('count a trial that was not kept, and a subscription cancelled in a later trial', async () => {
      const at = { status: 'canceled', ended_at: due / 1000 };
      await look(
        [
          subscription('unkept', began, {}, { ...trial, ...at }),
          // It ran for months before somebody gave it a trial.
          subscription(
            'old',
            on('2026-08-01'),
            { periodStart: on('2026-12-10') },
            {
              ...{ ...at, trial_end: NOW / 1000 },
            },
          ),
        ],
        on('2026-12-21'),
      );
      expect(past()).toEqual({
        ...{ started: 1, cancelled: 2, trialsEnded: 2, trialsConvertedAtMost: 0 },
      });
    });
  });

  it('have the name of the plan the Hub made the price for', async () => {
    connect();
    const planId = randomUUID();
    insertPlan({
      ...{ ...key(), id: planId, key: 'team', lastChangeId: 'c', createdAt: NOW },
      values: { name: 'Team' } as PlanValues,
    });
    for (const [priceId, amount] of [
      ['price_monthly', 1000],
      ['price_newer', 1200],
    ] as const) {
      const price = { priceId, amount, mode: 'live', accountId: account, planId } as const;
      setCurrentPrice({ ...price, currency: 'usd', billing: 'month' }, NOW);
    }
    await round();
    expect(revenue().plans.map(planTitle)).toEqual([
      ...['Team, $10.00 a month, an earlier price', '$120.00 a year'],
    ]);
    expect((await input()).text).toContain(
      '- Team, $10.00 a month, an earlier price: 3 subscriptions',
    );
  });

  it('have no sum when a price is no fixed amount', async () => {
    const tiers = { billing_scheme: 'tiered', unit_amount: null, unit_amount_decimal: null };
    data.subscriptions.push(subscription('tiers', at(0.1), { price: 'p', priceOver: tiers }));
    connect();
    await round();
    expect(revenue().subscriptions).toMatchObject({ recurring: null, payingCustomers: 5 });
    expect(measure('monthly_recurring_revenue')).toHaveProperty('unreadable');
    expect(measure('paying_customers')).toEqual({ value: 5 });
  });

  it('say what was running at the end of a past period only where it was read', async () => {
    connect();
    await round(on('2026-12-20', 23));
    data.subscriptions = [];
    await round(NOW);
    expect(revenue('2026-12-14', '2026-12-20').subscriptions).toMatchObject({
      recurring: [{ amount: 4000 }],
    });
    expect(revenue('2026-12-14', '2026-12-21')).toMatchObject({
      subscriptions: null,
      subscriptionsProblem: expect.stringContaining('2026-12-21'),
    });
  });

  it('keep a record of each payment that failed', async () => {
    data = emptyAccount();
    data.subscriptions = [
      subscription('a', at(0.1), {}, { status: 'past_due' }),
      subscription('b', at(0.1), {}, { status: 'past_due' }),
    ];
    connect();
    await round(NOW - HOUR);
    await round(NOW);
    expect(billingRecords(accountKey()).failedRenewals).toMatchObject([
      { id: 'in_a', subscriptionId: 'sub_a', state: 'open', seenAt: NOW - HOUR },
      { id: 'in_b', state: 'open' },
    ]);
    data.subscriptions[0]!.status = 'active';
    Object.assign(data.subscriptions[1]!, { status: 'canceled', ended_at: NOW / 1000 });
    await round(NOW + HOUR);
    expect(billingRecords(accountKey()).failedRenewals.map((f) => [f.id, f.state])).toEqual([
      ['in_a', 'recovered'],
      ['in_b', 'ended'],
    ]);
  });
});

describe('what was not read', () => {
  const unknown = { money: null, days: null, subscriptions: null, changes: null };

  it('is never zero: nothing was read yet, or Stripe does not answer', async () => {
    connect();
    expect(revenue()).toMatchObject({ ...unknown, problem: 'Stripe was not read yet.' });
    instead = down;
    await round();
    expect(sleep).toHaveBeenCalled();
    expect(revenue()).toMatchObject({
      ...{ ...unknown, differenceUsd: null },
      problem: 'Stripe was not read yet. Stripe could not be reached.',
    });
    for (const source of ['revenue', 'monthly_recurring_revenue', 'paying_customers']) {
      expect(measure(source), source).toHaveProperty('unreadable');
    }
    expect((await input()).text).toContain('It is not zero.');
    expect((await report('2026-12-21', '2026-12-28'))!.notes[0]).toContain('not known');
  });

  it('stops figures of now after an outage, keeps finished days, and catches up', async () => {
    connect();
    await round(on('2026-12-20'));
    instead = down;
    for (let h = 1; h <= 30; h++) await round(on('2026-12-20', 12 + h));
    expect(revenue('2026-12-01', '2026-12-21')).toMatchObject({
      ...unknown,
      problem: 'Stripe was read until 2026-12-20 12:00 UTC only. Stripe could not be reached.',
    });
    expect(revenue('2026-12-01', '2026-12-19').money).not.toBeNull();
    // Later and later, not at every look.
    const tries = asked.filter((r) => r.path === '/v1/balance').length;
    expect(tries).toBeLessThan(60);
    instead = () => null;
    await round(NOW);
    expect(revenue().money).toEqual([SHOP]);
  });

  it('is a real zero once an empty account was read', async () => {
    data = emptyAccount();
    connect();
    await round();
    expect(revenue()).toMatchObject({
      money: [{ currency: 'usd', revenue: 0, netIncome: 0 }],
      subscriptions: { recurring: [{ currency: 'usd', amount: 0 }], payingCustomers: 0 },
    });
    expect(measure('revenue')).toEqual({ value: 0 });
  });

  it('covers no day before the first one that is read', async () => {
    connect();
    await round();
    expect(revenue('2025-11-01', '2025-11-30')).toMatchObject({
      ...unknown,
      problem: expect.stringContaining('read from 2025-11-23 on'),
    });
  });

  it.each([
    ['a cut off answer', { status: 200, body: null }, 'something unexpected'],
    ['a list without its end', { status: 200, body: { data: [] } }, 'something unexpected'],
    [
      'a missing permission',
      { status: 403, body: { error: { message: 'permission dana.buyer@example.com' } } },
      'lacks a permission',
    ],
    ['too many requests', { status: 429, body: {} }, 'fewer requests'],
  ])('%s is no empty account', async (_, answer, words) => {
    connect();
    instead = async () => answer;
    await round();
    expect(revenue()).toMatchObject({ money: null, problem: expect.stringContaining(words) });
  });

  it('stores nothing for an account that was disconnected meanwhile', async () => {
    connect();
    instead = (r) => {
      if (r.path === '/v1/subscriptions') forgetStripe(key());
      return null;
    };
    await round();
    connect(account.replace('acct_live', ''));
    expect(revenue()).toMatchObject({ money: null, readUntil: null });
  });
});

describe('a round that fails after it stored payments', () => {
  const T0 = on('2026-11-28');
  /** Long after the entries below, so the overlap of two rounds does not hold them. */
  const FAILED = on('2026-12-15');
  const taken = { type: 'adjustment', category: 'dispute', fee: 1500 };
  /** Everything that is stored of the account and does not say when it was read. */
  const stored = () => ({
    ledger: getOrgsDb()
      .prepare('SELECT * FROM revenue_ledger WHERE project_id = ? ORDER BY id')
      .all(project.id),
    records: billingRecords(accountKey()),
    money: revenue('2026-11-01', '2026-12-28').money,
    plans: revenue().plans,
  });

  beforeEach(async () => {
    data = emptyAccount();
    data.balance_transactions = [
      ...['x', 'y', 'z'].map((id) => entry(id, on('2026-11-05'), 2500)),
      entry('lost', on('2026-11-10'), -2500, { ...taken, source: 'dp_x' }),
      entry('back', on('2026-11-11'), -2500, { type: 'refund', source: 're_y' }),
    ];
    data.disputes = [dispute('x', on('2026-11-10'), 2500, { status: 'lost' })];
    data.refunds = [refund('y', on('2026-11-11'), 2500)];
    data.subscriptions = [subscription('z', on('2026-11-05'))];
    vi.setSystemTime(on('2026-11-01'));
    connect();
    await round(T0);
    // What was over changes after all, and the payments say so.
    data.balance_transactions.push(
      entry('won', on('2026-12-01'), 2500, { ...taken, fee: 0, source: 'dp_x' }),
      entry('failed', on('2026-12-02'), 2500, { type: 'refund_failure', source: 're_y' }),
    );
    data.disputes[0]!.status = 'won';
    data.refunds[0]!.status = 'failed';
    data.subscriptions[0]!.status = 'past_due';
  });

  it.each<[string, (r: StripeRequest) => boolean]>([
    ['the list of refunds', (r) => r.path === '/v1/refunds'],
    ['one refund', (r) => r.path === '/v1/refunds/re_y'],
    ['the list of disputes', (r) => r.path === '/v1/disputes'],
    ['one dispute', (r) => r.path === '/v1/disputes/dp_x'],
    ['the subscriptions', (r) => r.path === '/v1/subscriptions'],
  ])('at %s ends as if it had read everything at once', async (_, fails) => {
    instead = (r) => (fails(r) ? down(r) : null);
    await round(FAILED);
    await round(FAILED + 7 * HOUR);
    expect(stored().ledger).toHaveLength(7);
    expect(billingRecords(accountKey()).disputes).toMatchObject([{ status: 'lost' }]);
    instead = () => null;
    // `round` is a Hub that was started anew, so nothing is left in memory.
    await round(NOW);
    const after = stored();
    expect(after.records).toMatchObject({
      disputes: [{ id: 'dp_x', status: 'won' }],
      refunds: [{ id: 're_y', status: 'failed' }],
      failedRenewals: [{ state: 'open' }],
    });
    forgetRevenue(key());
    await round(NOW);
    expect(stored()).toEqual(after);
  });

  it('while it stores the records, as when the Hub is killed there', async () => {
    const db = getOrgsDb();
    db.exec(`CREATE TEMP TRIGGER no_records BEFORE INSERT ON revenue_snapshots
             BEGIN SELECT RAISE(ABORT, 'disk'); END`);
    try {
      await round(FAILED);
    } finally {
      db.exec('DROP TRIGGER no_records');
    }
    expect(billingRecords(accountKey()).disputes).toMatchObject([{ status: 'lost' }]);
    await round(NOW);
    expect(billingRecords(accountKey()).disputes).toMatchObject([{ status: 'won' }]);
  });

  it('does not count a window as read that was not stored', async () => {
    const db = getOrgsDb();
    db.exec(`CREATE TEMP TRIGGER no_mark BEFORE INSERT ON revenue_sync WHEN NEW.failures = 0
             BEGIN SELECT RAISE(ABORT, 'disk'); END`);
    try {
      await round(FAILED);
    } finally {
      db.exec('DROP TRIGGER no_mark');
    }
    await round(NOW);
    expect(stored().ledger).toHaveLength(7);
    expect(billingRecords(accountKey()).disputes).toMatchObject([{ status: 'won' }]);
  });

  it('is made good once for what an earlier version of the Hub left behind', async () => {
    await round(NOW - DAY);
    getOrgsDb()
      .prepare("UPDATE revenue_disputes SET status = 'lost' WHERE project_id = ?")
      .run(project.id);
    await round(NOW - HOUR);
    expect(billingRecords(accountKey()).disputes).toMatchObject([{ status: 'lost' }]);
    getOrgsDb().prepare('UPDATE revenue_sync SET records_until = NULL').run();
    await round(NOW);
    expect(billingRecords(accountKey()).disputes).toMatchObject([{ status: 'won' }]);
    asked = [];
    await round(NOW + HOUR);
    expect(asked.map((r) => r.path)).not.toContain('/v1/disputes/dp_x');
  });
});

describe('currencies', () => {
  it('shows no difference between euros and dollars, and measures goals in euros', async () => {
    data = shopAccount(at, 'eur');
    connect();
    spend(30.25, at(0.5));
    await round();
    const read = revenue();
    expect(read).toMatchObject({
      costUsd: 30.25,
      differenceUsd: null,
      money: [{ ...SHOP, currency: 'eur' }],
    });
    expect(compareLines(read).map((l) => l.value)).toEqual(['$30.25', '136.10 EUR', 'None']);
    expect(read.differenceProblem).toContain('Income is in EUR and cost in US dollars.');
    expect(measure('monthly_recurring_revenue')).toEqual({ value: 40 });
  });

  it('does not add up two of them', async () => {
    data.balance_transactions.push(entry('yen', at(0.1), 5000, { currency: 'jpy' }));
    connect();
    await round();
    expect(revenue().money!.map((m) => [m.currency, m.revenue])).toEqual([
      ['jpy', 5000],
      ['usd', 18_500],
    ]);
    expect(measure('revenue')).toHaveProperty('unreadable');
    expect(measure('paying_customers')).toEqual({ value: 4 });
  });

  it('knows currencies without decimals', () => {
    expect([moneyText(5000, 'jpy'), moneyText(500, 'isk'), moneyText(-1250, 'usd')]).toEqual([
      ...['5000 JPY', '5.00 ISK', '-$12.50'],
    ]);
  });
});

describe('who shows it', () => {
  it('the report has cost, net income and the difference of its own days', async () => {
    data = shopAccount((part) => on('2026-12-21', 0) + part * 7 * DAY);
    connect();
    spend(42, on('2026-12-23'));
    spend(500, on('2026-12-05'));
    await round();
    const section = (await report('2026-12-21', '2026-12-28'))!;
    expect(section.figures.map((f) => [f.label, f.value])).toEqual([
      ['Cost', 42],
      ['Net income', 136.1],
      ['Profit', 94.1],
    ]);
    const items = section.lists.flatMap((l) => l.items.map((i) => i.title));
    expect(items).toEqual(expect.arrayContaining(['Revenue: $185.00', 'Stripe fees: -$28.90']));
  });

  it('the product owner reads the figures of the page', async () => {
    connect();
    spend(200, at(0.5));
    await round();
    const { text } = await input();
    for (const words of [
      ...['- revenue: $185.00', '- monthly recurring revenue: $40.00', '- paying customers: 4'],
      ...['- net income: $136.10', '- loss (estimate): -$63.90'],
    ]) {
      expect(text).toContain(words);
    }
  });

  it('a goal reads monthly recurring revenue, and nothing before Stripe was read', async () => {
    connect();
    expect(measure('monthly_recurring_revenue')).toHaveProperty('unreadable');
    await round();
    expect(measure('monthly_recurring_revenue')).toEqual({ value: 40 });
    expect(measure('revenue')).toEqual({ value: 185 });
    expect(measure('paying_customers')).toEqual({ value: 4 });
  });

  describe('an epic that is judged by revenue', () => {
    const SOURCE = 'revenue';
    const connectAt = (time: number, name: string) => {
      vi.setSystemTime(time);
      connect(name);
    };
    const disconnectAt = (time: number) => deleteStripeConnection(key(), 'live', time);
    /** As the hourly job does. */
    const record = (time: number) => {
      vi.setSystemTime(time);
      const read = measured(SOURCE);
      const { basis = null } = read;
      const of = [getDb(), project.id, SOURCE] as const;
      if ('value' in read) recordGoalValue(...of, read.value, new Date(time), null, basis);
      else recordGoalGap(...of, read.unreadable, new Date(time), { basis });
      return read;
    };
    const startEpic = (time: number) => {
      const epicId = randomUUID();
      const { id } = insertProductRun({
        ...{ project_id: project.id, trigger: 'epic_completed', state: 'waiting', epic_id: epicId },
        case_json: JSON.stringify({ direction: 'up' }),
        measure_json: JSON.stringify({ id: 'r', name: 'Revenue', source: SOURCE, unit: null }),
        created_at: time,
      });
      stampProductEpicStart(epicId, time);
      getDb()
        .prepare(
          "UPDATE product_owner_runs SET state = 'started', epic_shipped_at = ? WHERE id = ?",
        )
        .run(time + DAY, id);
      return id;
    };
    const judge = (id: string) => {
      judgeShippedEpics(project, 7, NOW);
      return JSON.parse(getProductRun(id)!.result_json!);
    };
    const START = NOW - 15 * DAY;
    const earned = (...amounts: Array<[time: number, amount: number]>) => {
      data = emptyAccount();
      data.balance_transactions = amounts.map(([t, n], i) => entry(`v${i}`, t, n));
    };
    /** One payment before the start and one after the epic shipped. */
    const grows = () => earned([START - DAY, 1000], [START + 3 * DAY, 3000]);
    const moved = { result: 'moved', before: 10, after: 40 };
    const ofAnother = {
      ...{ result: 'unknown', before: null, after: null },
      reason: expect.stringContaining('Another Stripe account was connected in between'),
    };
    beforeEach(grows);

    it('is not when two known accounts were switched between two rounds', async () => {
      const B = START - 2 * HOUR;
      connectAt(B, 'bbb');
      await round();
      connectAt(B + 10 * MINUTE, 'aaa');
      await round();
      // Back to B, whose figures are still fresh, and to A again. No round in between.
      connectAt(B + 20 * MINUTE, 'bbb');
      expect(record(B + 30 * MINUTE)).toMatchObject({ value: 10 });
      const id = startEpic(START);
      connectAt(START + 10 * MINUTE, 'aaa');
      await round(START + 5 * DAY);
      expect(record(START + 5 * DAY)).toMatchObject({ value: 40 });
      expect(judge(id)).toMatchObject(ofAnother);
    });

    it('is not when it went to another account and back, though both values are of one', async () => {
      connectAt(START - DAY, 'aaa');
      await round(START);
      record(START);
      const id = startEpic(START + MINUTE);
      connectAt(START + HOUR, 'bbb');
      connectAt(START + 2 * HOUR, 'aaa');
      await round(START + 5 * DAY);
      record(START + 5 * DAY);
      expect(judge(id)).toMatchObject(ofAnother);
    });

    it.each(['are replaced', 'are removed and entered again'])(
      'is when the keys of the same account %s',
      async (how) => {
        connectAt(START - DAY, 'aaa');
        await round(START);
        record(START);
        const id = startEpic(START + MINUTE);
        if (how === 'are removed and entered again') disconnectAt(START + HOUR);
        connectAt(START + 2 * HOUR, 'aaa');
        await round(START + 5 * DAY);
        record(START + 5 * DAY);
        expect(judge(id)).toMatchObject(moved);
      },
    );

    it('is when the other account came after its time was over', async () => {
      connectAt(START - DAY, 'aaa');
      await round(START);
      record(START);
      const id = startEpic(START + MINUTE);
      await round(START + 5 * DAY);
      record(START + 5 * DAY);
      connectAt(NOW - HOUR, 'bbb');
      await round(NOW);
      record(NOW);
      expect(judge(id)).toMatchObject(moved);
    });

    it('is not by a value from before the accounts were kept', async () => {
      recordGoalValue(getDb(), project.id, SOURCE, 10, new Date(START));
      const id = startEpic(START + MINUTE);
      connectAt(START + HOUR, 'aaa');
      await round(START + 5 * DAY);
      record(START + 5 * DAY);
      expect(judge(id)).toMatchObject({
        result: 'unknown',
        reason: expect.stringContaining('not recorded which Stripe account'),
      });
    });

    it('is not when neither value says which account it is of', async () => {
      const legacy = (value: number, time: number) =>
        recordGoalValue(getDb(), project.id, SOURCE, value, new Date(time));
      connectAt(START - DAY, 'aaa');
      legacy(10, START);
      const id = startEpic(START + MINUTE);
      legacy(40, START + 5 * DAY);
      expect(getProductRun(id)).toMatchObject({ measure_before: 10, measure_before_basis: null });
      expect(judge(id)).toMatchObject({
        ...{ result: 'unknown', before: null, after: null },
        reason: expect.stringContaining('not recorded which Stripe account'),
      });
    });

    it('has each day of its history with the account it is of, also one that was not read', async () => {
      connectAt(START - DAY, 'aaa');
      await round(START);
      record(START);
      connectAt(START + 7 * DAY, 'bbb');
      const gap = record(START + 7 * DAY);
      expect(gap).toHaveProperty('unreadable');
      const [old, now] = goalReadingsBetween(getDb(), project.id, SOURCE, '', '9999');
      expect([old!.value, now!.value]).toEqual([10, null]);
      expect(old!.basis).toContain('aaa');
      expect(now!.basis).toContain('bbb');
    });
  });

  it('tells which other account the project had in the period, and adds nothing of it', async () => {
    vi.setSystemTime(on('2026-12-02'));
    connect('first');
    const before = account;
    await round();
    vi.setSystemTime(on('2026-12-10'));
    data = emptyAccount();
    connect('second');
    await round(NOW);
    const otherAccounts = [
      {
        ...{ accountId: before, connectedAt: '2026-12-02T12:00:00.000Z' },
        disconnectedAt: '2026-12-10T12:00:00.000Z',
      },
    ];
    const { body } = await request.get(`/api/projects/${project.id}/revenue`).expect(200);
    expect(body).toMatchObject({ money: [{ revenue: 0, netIncome: 0 }], otherAccounts });
    expect(revenue('2026-12-11', '2026-12-28').otherAccounts).toEqual([]);
    const words = `${before} from 2026-12-02 12:00 UTC to 2026-12-10 12:00 UTC`;
    expect((await input()).text).toContain(words);
    expect(JSON.stringify(await report('2026-12-08', '2026-12-15'))).toContain(words);
    // What was read from the first one is still there.
    const first = { ...key(), accountId: before };
    expect(ledgerSources(first, 0).length).toBeGreaterThan(0);
  });

  it('has the same figures after another account was connected and removed again', async () => {
    vi.setSystemTime(NOW - 2 * HOUR);
    connect('shop');
    await round(NOW - HOUR);
    const { otherAccounts: _none, ...before } = revenue();
    vi.setSystemTime(NOW - 10 * MINUTE);
    connect('other');
    vi.setSystemTime(NOW - 9 * MINUTE);
    connect('shop');
    expect(revenue()).toMatchObject(before);
    await round(NOW);
    expect(revenue()).toMatchObject({
      ...{ ...before, readUntil: expect.any(String) },
      subscriptions: { ...before.subscriptions, at: expect.any(String) },
    });
    expect(billingRecords(accountKey())).toMatchObject({ refunds: [{}], disputes: [{}] });
  });

  it('is nowhere without a Stripe account, where only the cost is known', async () => {
    spend(12, at(0.5));
    await round();
    const { body } = await request.get(`/api/projects/${project.id}/revenue`).expect(200);
    expect(body).toMatchObject({ connected: false, money: null, costUsd: 12, problem: null });
    expect(await report('2026-12-21', '2026-12-28')).toBeUndefined();
    expect((await input()).text).toBe('');
    expect(measure('revenue')).toEqual({
      unreadable: 'The project has no Stripe account connected.',
    });
    expect(asked).toEqual([]);
  });
});

describe('who can read it', () => {
  it('an ordinary project has none of it, whatever is stored', async () => {
    connect();
    await round();
    project.autonomy = undefined;
    await request.get(`/api/projects/${project.id}/revenue`).expect(404);
    expect(projectRevenue(project, { from: '2026-12-01', to: '2026-12-28' })).toBeNull();
    expect(await report('2026-12-21', '2026-12-28')).toBeUndefined();
    expect((await input()).text).toBe('');
    await recordGoalMeasures([project]);
    expect(goalReadingsBetween(getDb(), project.id, 'revenue', '', '9999')).toEqual([]);
  });

  it('only people who can open the project', async () => {
    connect();
    await round();
    const person = (): string => {
      const { id } = createUser({ username: `${randomUUID()}@example.com`, passwordHash: 'h' });
      createMembership(id, getActiveOrgId(), 'User');
      return id;
    };
    const [member, stranger] = [person(), person()];
    addProjectMember(project.id, member, null);
    config.apiKey = 'revenue-secret';
    const url = `/api/projects/${project.id}/revenue`;
    const as = (id: string) =>
      request.get(url).set('x-api-key', createApiKey(id, randomUUID()).token);
    expect((await as(member).expect(200)).body.money).toHaveLength(1);
    const refused = await as(stranger).expect(404);
    expect(JSON.stringify(refused.body)).not.toContain('money');
    await request.get(url).expect(401);
  });

  it.each([
    '?from=yesterday',
    '?from=2026-12-10&to=2026-12-01',
    '?from=2020-01-01',
    '?from=2027-02-01&to=2027-02-02',
  ])('refuses the period %s', async (query) => {
    await request.get(`/api/projects/${project.id}/revenue${query}`).expect(400);
  });
});

it('stores, answers and logs nothing about a buyer, and deletes all with the project', async () => {
  connect();
  await round();
  const { body } = await request.get(`/api/projects/${project.id}/revenue`);
  const rows = () =>
    REVENUE_TABLES.flatMap((t) =>
      getOrgsDb().prepare(`SELECT * FROM ${t} WHERE project_id = ?`).all(project.id),
    );
  expect(rows().length).toBeGreaterThan(10);
  const seen = JSON.stringify([
    ...[rows(), body, logged, await input(), billingRecords(accountKey())],
    await report('2026-12-21', '2026-12-28'),
  ]);
  for (const trace of [...BUYER_TRACES, 'rk_live']) expect(seen).not.toContain(trace);
  expect(JSON.stringify(body)).not.toContain('cus_');
  await request.delete(`/api/projects/${project.id}`);
  expect(rows()).toEqual([]);
});
