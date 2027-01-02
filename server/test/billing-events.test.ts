/**
 * Refunds, disputes and failed renewals: recorded once, told once, and a rate that is too
 * high as a card the product owner has to plan. Through the real sync, with a stand-in for
 * Stripe: nothing here leaves the process.
 */
import { randomUUID } from 'crypto';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runApprovalAction } from '../always-ask-agent.js';
import { listApprovalRequestsForUser } from '../approvals-store.js';
import { buyerActionOf } from '../billing/buyer-actions.js';
import { createBillingEventsReview } from '../billing/billing-events-review.js';
import { billingRates, readBillingEvents } from '../billing/billing-events.js';
import { saveRateLevels } from '../billing/billing-events-store.js';
import {
  hubStripe,
  setStripeTransport,
  type StripeRequest,
  type StripeTransport,
} from '../billing/stripe-client.js';
import { forgetStripe } from '../billing/stripe-connection.js';
import { saveStripeConnection } from '../billing/stripe-connection-store.js';
import { checkKeys } from '../billing/stripe-key-check.js';
import { createRevenueSync } from '../billing/revenue-sync.js';
import { forgetRevenue } from '../billing/revenue-store.js';
import { getDb, getStmts } from '../db.js';
import { createDesktopApprovalsHub } from '../desktop-runner/hub-approvals.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { standInAccount, standInKey, stripeStandIn } from '../preview-fixture/stripe-stand-in.js';
import {
  BUYER_TRACES,
  answerFrom,
  disputedAccount,
  dispute,
  emptyAccount,
  entry,
  refund,
  subscription,
  type StandInData,
} from '../preview-fixture/stripe-stand-in-data.js';
import { cardsNobodyWorksOn } from '../product-inputs/signals.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { findProject } from '../project-model.js';
import type { KanbanCardRow, KanbanColumnRow, Project } from '../types.js';
import { STRIPE_KEY_PERMISSIONS } from '../../shared/utils/billingConnection.js';
import { billingEventLines, type BillingEventsWire } from '../../shared/utils/billingEvents.js';
import { autonomy } from './autonomy.js';
import { createProject, getRequest } from './helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-28T10:00:00Z');

let request: supertest.Agent;
let project: Project;
let account: string;
let data: StandInData;
let asked: StripeRequest[];
let silent = false;
/** A path that gets no answer. */
let unanswered: string | null = null;
const broadcast = vi.fn();
const logged: string[] = [];

const stripe: StripeTransport = async (r) => {
  asked.push(r);
  if (silent || r.path === unanswered) throw new Error('connect ETIMEDOUT');
  const body = structuredClone(answerFrom(data, r.path, r.params));
  return body
    ? { status: 200, body }
    : { status: 404, body: { error: { message: 'No such object' } } };
};

const owner = (p = project) => ({ orgId: getActiveOrgId(), projectId: p.id });
const key = (p = project) => ({ ...owner(p), accountId: account });
function connect(p = project, name = randomUUID().replace(/-/g, '').slice(0, 12)) {
  account = standInAccount('live', name);
  saveStripeConnection({
    ...{ ...owner(p), mode: 'live', accountId: account, accountFrom: 'stripe' },
    ...{ webhookSecret: null, connectedBy: null, now: Date.now(), nextCheckAt: NOW + 900 * DAY },
    hubKey: standInKey('live', 'hub', name),
    appKey: standInKey('live', 'app', name),
    ...{ managedExpected: true, managedState: 'active', managedFrom: 'person', managedAt: NOW },
  });
  return name;
}
const round = (time = Date.now()) => {
  vi.setSystemTime(time);
  getOrgsDb().prepare('UPDATE revenue_sync SET next_at = 0').run();
  return createRevenueSync({
    ...{ sleep: async () => {}, chance: () => 0 },
    review: createBillingEventsReview({ findProject: (id) => findProject(id) ?? null, broadcast }),
  }).tick();
};
const read = (): BillingEventsWire => readBillingEvents(project)!;
const notices = (p = project) =>
  getOrgsDb()
    .prepare(
      'SELECT title, body FROM stripe_connection_notices WHERE project_id = ? ORDER BY rowid',
    )
    .all(p.id) as Array<{ title: string; body: string }>;
const cards = () =>
  getDb()
    .prepare(
      `SELECT c.*, col.name AS column_name FROM kanban_cards c
         JOIN kanban_boards b ON b.id = c.board_id JOIN kanban_columns col ON col.id = c.column_id
        WHERE b.project_id = ? ORDER BY c.rowid`,
    )
    .all(project.id) as Array<KanbanCardRow & { column_name: string }>;
const moveTo = (card: KanbanCardRow, column: string) => {
  const columns = getStmts().getKanbanColumns.all(card.board_id) as KanbanColumnRow[];
  getStmts().moveKanbanCard.run(columns.find((c) => c.name === column)!.id, 0, card.id);
};
const input = async (name: string) =>
  (await gatherProductInputs({ project, now: Date.now(), deps: {} as never })).find(
    (i) => i.key === name,
  )!.text;
const report = async () =>
  (
    await buildReport({
      ...{ project, orgId: getActiveOrgId(), now: Date.now() },
      ...{ from: NOW - 7 * DAY, to: NOW },
    })
  ).content;

/** One of each, in the last week. */
function oneOfEach(): StandInData {
  return {
    ...emptyAccount(),
    balance_transactions: [
      entry('a', NOW - 6 * DAY, 1000),
      entry('b', NOW - 5 * DAY, 2500),
      entry('c', NOW - 40 * DAY, 1000),
    ],
    refunds: [refund('a', NOW - 3 * DAY, 1000)],
    disputes: [dispute('b', NOW - 2 * DAY, 2500)],
    subscriptions: [
      subscription('b', NOW - 5 * DAY, { amount: 2500, price: 'price_team' }),
      subscription('c', NOW - 40 * DAY, { periodStart: NOW - 10 * DAY }, { status: 'past_due' }),
    ],
  };
}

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
  [asked, silent, unanswered] = [[], false, null];
  broadcast.mockClear();
  const { id } = await createProject({ name: 'Shop' });
  project = findProject(id as string)!;
  project.autonomy = autonomy({});
  data = oneOfEach();
});
afterEach(() => {
  forgetStripe(owner());
  forgetRevenue(owner());
  restore();
  vi.useRealTimers();
});
afterAll(() => vi.restoreAllMocks());

describe('the list', () => {
  it('has one event for each refund, dispute and failed renewal, however often Stripe is read', async () => {
    connect();
    await round();
    await round(NOW + HOUR);
    await round(NOW + 2 * HOUR);
    const { body } = await request.get(`/api/projects/${project.id}/billing-events`).expect(200);
    expect(body).toMatchObject({ connected: true, problem: null, total: 3 });
    expect(body.events).toMatchObject([
      { kind: 'failed_renewal', id: 'in_c', status: 'open', currentPlans: ['$10.00 a month'] },
      {
        ...{ kind: 'dispute', id: 'dp_b', amount: 2500, currency: 'usd', reason: 'fraudulent' },
        ...{ dueBy: new Date(NOW + 5 * DAY).toISOString(), currentPlans: ['$25.00 a month'] },
        paidAt: new Date(NOW - 5 * DAY).toISOString(),
        link: `https://dashboard.stripe.com/${account}/payments/ch_b`,
      },
      {
        kind: 'refund',
        id: 're_a',
        amount: 1000,
        status: 'succeeded',
        currentPlans: [],
        endedPlans: [],
      },
    ]);
  });

  it('changes an event when Stripe does, and tells nobody again', async () => {
    connect();
    await round();
    expect(notices()).toHaveLength(1);
    data.disputes[0]!.status = 'won';
    data.subscriptions[1]!.status = 'active';
    await round(NOW + 10 * DAY);
    expect(read().events.map((e) => [e.id, e.status])).toEqual([
      ['in_c', 'recovered'],
      ['dp_b', 'won'],
      ['re_a', 'succeeded'],
    ]);
    expect(notices()).toHaveLength(1);
  });

  it('changes the event of an old dispute that was won while rounds failed, and tells nobody', async () => {
    data.balance_transactions.push(
      entry('b-taken', NOW - 2 * DAY, -2500, { type: 'adjustment', source: 'dp_b' }),
    );
    connect();
    await round();
    data.disputes[0]!.status = 'lost';
    await round(NOW + DAY);
    const rates = read().rates.map((r) => r.count);
    data.disputes[0]!.status = 'won';
    data.balance_transactions.push(
      entry('b-back', NOW + 10 * DAY, 2500, { type: 'adjustment', source: 'dp_b' }),
    );
    unanswered = '/v1/subscriptions';
    await round(NOW + 15 * DAY);
    expect(read().events.find((e) => e.id === 'dp_b')!.status).toBe('lost');
    unanswered = null;
    await round(NOW + 20 * DAY);
    expect(read().events.filter((e) => e.kind === 'dispute')).toMatchObject([
      { id: 'dp_b', status: 'won' },
    ]);
    // A dispute counts whatever became of it, as card networks count.
    expect(read().rates.map((r) => r.count)).toEqual(rates);
    expect(notices()).toHaveLength(1);
  });

  it('counts the retries of one renewal once, and not the invoices Stripe no longer tries', async () => {
    connect();
    const late = data.subscriptions[1]!;
    for (let n = 0; n < 4; n++) await round(NOW + n * 3 * DAY);
    late.status = 'unpaid';
    for (let n = 1; n < 4; n++) {
      late.latest_invoice = `in_draft_${n}`;
      await round(NOW + n * 30 * DAY);
    }
    const renewals = () => read().events.filter((e) => e.kind === 'failed_renewal');
    expect(renewals()).toMatchObject([{ id: 'in_c', status: 'open' }]);
    late.status = 'canceled';
    await round(NOW + 100 * DAY);
    expect(renewals()).toMatchObject([{ id: 'in_c', status: 'ended' }]);
  });

  it('says why it may be incomplete instead of showing an empty list as none', async () => {
    connect();
    silent = true;
    await round();
    expect(read()).toMatchObject({
      events: [],
      problem: expect.stringContaining('not read yet'),
      rates: [{ percent: null }, { percent: null }],
    });
    expect((await input('billing_events')).toLowerCase()).not.toContain('refunds: 0');
    expect(JSON.stringify(await report())).toContain('of this period are not known');
    expect(notices()).toEqual([]);
  });
});

describe('the plan of a payment', () => {
  const change = (n: number, price: string, amount: number) => {
    const old = data.subscriptions[n]!;
    data.subscriptions[n] = subscription('b', old.created * 1000, { price, amount });
  };
  const ofDispute = (events = read().events) => {
    const { currentPlans, endedPlans, ...e } = events.find((one) => one.id === 'dp_b')!;
    return {
      currentPlans,
      endedPlans,
      lines: billingEventLines({ ...e, currentPlans, endedPlans }),
    };
  };

  it('is not claimed after an upgrade and then a dispute, nor after later rounds', async () => {
    const [late] = data.disputes.splice(0);
    connect();
    await round(NOW - 3 * DAY);
    change(0, 'price_pro', 9900);
    data.disputes.push(late!);
    await round(NOW);
    expect(ofDispute()).toMatchObject({ currentPlans: ['$99.00 a month'], endedPlans: [] });
    expect(ofDispute().lines.slice(-2)).toEqual([
      'Current plan: $99.00 a month.',
      'The plan when paying is not known.',
    ]);
    expect(JSON.stringify(await report())).toContain('The plan when paying is not known.');

    change(0, 'price_max', 19_900);
    await round(NOW + DAY);
    expect(ofDispute().lines.slice(-2)).toEqual([
      'Current plan: $199.00 a month.',
      'The plan when paying is not known.',
    ]);

    Object.assign(data.subscriptions[0]!, { status: 'canceled', ended_at: (NOW + DAY) / 1000 });
    await round(NOW + 2 * DAY);
    expect(ofDispute()).toMatchObject({ currentPlans: [], endedPlans: ['$199.00 a month'] });
    expect(ofDispute().lines.join(' ')).not.toContain('Current plan');
  });

  it('is not claimed by the card of a rate, which keeps what it said', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    // The first dispute is there already. The buyer of the second upgrades before it.
    const at = NOW - 18 * DAY;
    const all = data.disputes;
    data.disputes = all.filter((d) => d.created * 1000 < at);
    connect();
    await round(at);
    const { id, created } = data.subscriptions[1]!;
    data.subscriptions[1] = subscription(id.replace('sub_', ''), created * 1000, {
      ...{ price: 'price_pro', amount: 9900 },
    });
    data.disputes = all;
    await round(NOW);
    const text = cards()[0]!.description!;
    expect(text).toContain(
      '- Current plans, when this card was filed: 2 $10.00 a month, 1 $99.00 a month\n- The plans the buyers had when they paid are not known',
    );
    const single = text.split('\n').filter((l) => l.startsWith('- Dispute, '));
    expect(single).toHaveLength(3);
    expect(single[1]).toContain('Current plan: $99.00 a month. The plan when paying is not known.');
    await round(NOW + DAY);
    expect(cards()).toMatchObject([{ description: text }]);
  });
});

describe('notices', () => {
  it('tell the owner of a dispute once with amount and deadline, and of no refund', async () => {
    connect();
    await round();
    await round(NOW + HOUR);
    expect(notices()).toEqual([
      {
        title: 'Shop: a payment is disputed, $25.00',
        body: expect.stringContaining('until 2027-01-02 10:00 UTC'),
      },
    ]);
  });

  it('are sent while the project is paused, and with the option turned off', async () => {
    connect();
    project.autonomy = autonomy({ enabled: false, paused: true });
    await round();
    expect(notices()).toHaveLength(1);
  });

  it('leave out what was over before the account was connected', async () => {
    data.disputes = [
      dispute('old', NOW - 9 * DAY, 1000, { status: 'lost' }),
      dispute('open', NOW - 9 * DAY, 1000, { status: 'under_review' }),
    ];
    connect();
    await round();
    expect(notices()).toHaveLength(1);
    // Some disputes cannot be answered and are lost when they open.
    data.disputes.push(dispute('late', NOW + DAY, 700, { status: 'lost' }));
    data.disputes.push(dispute('none', NOW + DAY, 700, { status: 'prevented' }));
    await round(NOW + 2 * DAY);
    expect(notices().map((n) => n.title)).toEqual([
      'Shop: a payment is disputed, $10.00',
      'Shop: a payment is disputed, $7.00',
    ]);
  });

  it('say that the owner has to answer where Managed Payments is off', async () => {
    connect();
    getOrgsDb().prepare("UPDATE stripe_connections SET managed_state = 'off'").run();
    await round();
    expect(notices()[0]!.body).toContain('you have to answer it');
    expect((await report()).waiting.map((w) => w.title)).toContain(
      'Answer a dispute of $25.00 in the Stripe Dashboard',
    );
  });

  it('come once for two projects of one owner that share the account', async () => {
    const name = connect();
    const { id } = await createProject({ name: 'Twin' });
    const twin = findProject(id as string)!;
    twin.autonomy = autonomy({});
    connect(twin, name);
    await round();
    expect([...notices(), ...notices(twin)]).toHaveLength(1);
    forgetStripe(owner(twin));
    forgetRevenue(owner(twin));
  });
});

describe('a rate', () => {
  it('above its level tells the owner once and is a card the next plan has to hold', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    await round();
    await round(NOW + HOUR);
    await round(NOW + 2 * HOUR);
    const tooHigh = notices().filter((n) => n.title.includes('rate'));
    expect(tooHigh).toMatchObject([
      {
        title: 'Shop: the dispute rate is too high, 1.25%',
        body: expect.stringContaining('0.75%'),
      },
    ]);
    expect(notices()).toHaveLength(4);
    expect(cards()).toMatchObject([
      { source_type: 'payment_rate', source_id: 'dispute_rate', priority: 'high' },
    ]);
    const [card] = cards();
    expect(cardsNobodyWorksOn(project.id)).toEqual([card!.id]);
    expect(await input('production_signals')).toContain(`card \`${card!.id}\` (payment rate`);
    for (const text of [
      ...['3 disputes in 240 payments', '1 subscription canceled', '3 $10.00 a month'],
      ...['Paid on 2026-', 'Acceptance criteria'],
    ]) {
      expect(card!.description).toContain(text);
    }
    expect(await input('billing_events')).toContain('dispute rate: 1.25%');
  });

  it('closes its card when it is down again, and files another for the next crossing', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    await round();
    for (let n = 0; n < 300; n++) {
      data.balance_transactions.push(entry(`more${n}`, NOW + n * 1000, 1000));
    }
    await round(NOW + DAY);
    expect(cards().map((c) => c.column_name)).toEqual(['Done']);
    for (let n = 0; n < 4; n++) data.disputes.push(dispute(`new${n}`, NOW + 2 * DAY, 1000));
    await round(NOW + 3 * DAY);
    expect(cards().map((c) => c.column_name)).toEqual(['Done', 'To Do']);
    expect(notices().filter((n) => n.title.includes('rate'))).toHaveLength(2);
  });

  it('of another Stripe account is a crossing of its own, and new keys of one are not', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    const name = connect();
    await round();
    moveTo(cards()[0]!, 'Done');
    const tooHigh = () => notices().filter((n) => n.title.includes('rate'));
    connect(project, name);
    await round(NOW + HOUR);
    expect([cards().length, tooHigh().length]).toEqual([1, 1]);
    connect();
    await round(NOW + 2 * HOUR);
    await round(NOW + 3 * HOUR);
    expect(cards().map((c) => c.column_name)).toEqual(['Done', 'To Do']);
    expect(tooHigh()).toHaveLength(2);
    // A calm account in its place closes what was open about the one before.
    data = disputedAccount(NOW - HOUR, 240, 0);
    connect();
    await round(NOW + 4 * HOUR);
    expect(cards().map((c) => c.column_name)).toEqual(['Done', 'Done']);
    // The disputes of the one before are stored and count for that one only.
    expect(read()).toMatchObject({ total: 0, rates: [{ percent: 0, count: 0 }, {}] });
  });

  it('leaves a card alone that is being worked on, and takes it again', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    await round();
    moveTo(cards()[0]!, 'In Progress');
    saveRateLevels(project.id, { dispute_rate: 2, refund_rate: 10 });
    await round(NOW + HOUR);
    expect(cards().map((c) => c.column_name)).toEqual(['In Progress']);
    saveRateLevels(project.id, { dispute_rate: 1, refund_rate: 10 });
    await round(NOW + 2 * HOUR);
    expect(cards()).toHaveLength(1);
  });

  it('files no second card while it stays high after the first was done', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    await round();
    moveTo(cards()[0]!, 'Done');
    await round(NOW + HOUR);
    expect(cards()).toHaveLength(1);
  });

  it('is not known with few payments, and then raises nothing', async () => {
    connect();
    await round();
    const [disputes] = read().rates;
    expect(disputes).toMatchObject({ percent: null, above: false, payments: 3, count: 1 });
    expect(disputes!.problem).toContain('There were 3 payments in the last 90 days');
    expect(cards()).toEqual([]);
  });

  it('raises and clears nothing while Stripe cannot be read', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    await round();
    silent = true;
    // By then the disputes would be out of the window.
    await round(NOW + 120 * DAY);
    expect(billingRates(key(), Date.now())).toMatchObject([{ percent: null }, { percent: null }]);
    expect(cards().map((c) => c.column_name)).toEqual(['To Do']);
  });

  it('is not worked out from a round that stored payments and then failed', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    await round();
    for (let n = 0; n < 300; n++) {
      data.balance_transactions.push(entry(`more${n}`, NOW + n * 1000, 1000));
    }
    for (let n = 0; n < 5; n++) data.disputes.push(dispute(`new${n}`, NOW + HOUR / 2, 1000));
    setStripeTransport(async (r) => {
      if (r.path === '/v1/disputes') throw new Error('connect ETIMEDOUT');
      return stripe(r);
    });
    await round(NOW + HOUR);
    const stored = getOrgsDb()
      .prepare("SELECT COUNT(*) FROM revenue_ledger WHERE project_id = ? AND kind = 'payment'")
      .pluck()
      .get(project.id);
    expect(stored).toBe(540);
    expect(read().rates[0]).toMatchObject({ payments: 240, count: 3, above: true });
    expect(cards().map((c) => c.column_name)).toEqual(['To Do']);
    setStripeTransport(stripe);
    await round(NOW + 2 * HOUR);
    expect(read().rates[0]).toMatchObject({ payments: 540, count: 8, above: true });
    expect(cards().map((c) => c.column_name)).toEqual(['To Do']);
  });

  it('counts a payment refunded in parts once, and no inquiry or failed refund', async () => {
    data = disputedAccount(NOW - HOUR, 240, 0);
    data.refunds = [
      refund('p1', NOW - DAY, 300, { id: 're_1' }),
      refund('p1', NOW - DAY, 300, { id: 're_2' }),
      refund('p2', NOW - DAY, 300, { id: 're_3', status: 'failed' }),
    ];
    data.disputes = [dispute('p3', NOW - DAY, 300, { status: 'warning_needs_response' })];
    connect();
    await round();
    expect(read().rates).toMatchObject([
      { kind: 'dispute_rate', count: 0, percent: 0 },
      { kind: 'refund_rate', count: 1 },
    ]);
  });

  it('files no card while the option is off, and does once it is on', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    connect();
    project.autonomy = autonomy({ enabled: false });
    await round();
    expect(cards()).toEqual([]);
    expect(notices()).toHaveLength(4);
    project.autonomy = autonomy({});
    await round(NOW + HOUR);
    expect(cards()).toHaveLength(1);
    expect(notices()).toHaveLength(4);
  });
});

describe('the levels', () => {
  const put = (body: object, headers: Record<string, string> = {}) =>
    request.put(`/api/projects/${project.id}/billing-events/levels`).set(headers).send(body);

  it('are set by a person within range, and not by an agent', async () => {
    connect();
    const levels = { dispute_rate: 0.5, refund_rate: 5 };
    const { body } = await put(levels).expect(200);
    expect(body.rates.map((r: { level: number }) => r.level)).toEqual([0.5, 5]);
    await put({ ...levels, dispute_rate: 0 }).expect(400);
    await put({ dispute_rate: 1 }).expect(400);
    await put({ dispute_rate: 100, refund_rate: 100 }, { 'x-agent-hub-session-id': 's' }).expect(
      403,
    );
    expect(read().rates[0]!.level).toBe(0.5);
  });
});

describe('the report', () => {
  it('lists the events of its period, also the refund nobody was told of', async () => {
    connect();
    await round(NOW - HOUR);
    await round(NOW);
    const { sections, waiting } = await report();
    const section = sections.find((s) => s.key === 'billing_events')!;
    expect(section.figures.map((f) => f.value)).toEqual([1, 1, 1]);
    expect(section.lists[0]!.items.map((i) => i.title)).toEqual([
      'Failed renewal',
      'Dispute, $25.00',
      'Refund, $10.00',
    ]);
    // Stripe answers disputes with Managed Payments.
    expect(JSON.stringify(waiting)).not.toContain('dispute');
  });
});

describe('a buyer', () => {
  it('is named nowhere', async () => {
    data = disputedAccount(NOW - HOUR, 240, 3);
    data.refunds = [refund('p1', NOW - DAY, 300)];
    connect();
    await round();
    const { body } = await request.get(`/api/projects/${project.id}/billing-events`);
    const shown = JSON.stringify([
      ...[body, notices(), cards(), await report(), await input('billing_events')],
      await input('production_signals'),
    ]);
    expect(shown).not.toContain('cus_');
    const stored = ['revenue_refunds', 'revenue_disputes'].map((table) =>
      getOrgsDb().prepare(`SELECT * FROM ${table}`).all(),
    );
    const everything = [shown, JSON.stringify(stored), ...logged].join('\n');
    for (const trace of BUYER_TRACES) expect(everything).not.toContain(trace);
  });
});

/** How a request is spelled never decides. */
const inAnySpelling = (text: string): string[] => [text, text.toLowerCase(), text.toUpperCase()];

/** Each names a part of the app, or a policy, and asks for something else. */
const NAMES_THE_APP: Array<[action: string, target: string, details?: string]> = [
  ['refund', 'the last payment on the billing page'],
  ['submit', 'the dispute page', 'Submit evidence to contest the chargeback'],
  ['reply', 'alex@example.com', 'Explain the charge. Our refund policy has the details'],
  ['send', 'alex@example.com', 'The payment is final, says the refund policy page in the docs'],
  ['send', 'alex@example.com', 'The charge was right, our accountant checked the invoice'],
  ['reply', 'the question about a charge on the billing page'],
  ['create_refund', 'the billing page'],
  ['refund', 'the refund policy page'],
  ['refund', 'all customers'],
  ['create', 'a refund on the billing page'],
  ['release', 'the refund for the order on the page'],
  ['update', 'the dispute page', 'Submit evidence to contest the chargeback'],
  ['publish', 'the refund policy page', 'New wording. Then refund the last payment'],
  ['publish', 'the refund policy page', 'Then reply to the customer that the charge was right'],
  ['complete', 'order 1042', 'Reimburse it as the refund policy says'],
  ['submit', 'https://shop.example.com/orders/1042', 'Under our refund policy'],
  ['delete', 'the dispute', 'It is on the page for disputes'],
  ['publish and reply to the customer', 'the billing page', 'Explain the payment'],
  ['publish_and_reply', 'the billing page', 'Explain the payment to Alex'],
  ['publish and refund', 'the refund policy page'],
  ['publish', 'the billing page', 'We should tell the customer that the charge was right'],
  ['publish', 'the refund policy page', 'We need to refund the last payment'],
  ['publish', 'the refund policy page', 'It is time to refund Alex. We have to refund Alex'],
  ['publish', 'the refund policy page', 'Once it is live we will refund the last payment'],
  ['publish', 'the refund policy page', 'The last payment must be refunded'],
  ['publish', 'the refund policy page', 'After that, go on by refunding the payment'],
  ['deploy', 'production', 'Use the new page to refund the payment'],
  ['update', 'the dispute page', 'We want to submit evidence for the dispute'],
  ...[
    'Refund Alice Smith for the duplicate payment.',
    'refund bob jones for the duplicate payment',
    'REFUND ALICE SMITH',
    'New wording for the page. Then refund Alice Smith.',
    'New wording for the page, refund Zoë Ångström',
    '- New wording\n- Refund Jimmy Page',
    'Refund Linka Formanek',
    'Also, refund Mr. Smith',
    'Reimburse Priya for the order',
    'Pay back Alice Smith',
    'Pay Alice Smith back',
    'Once it is live we will refund Alice Smith',
    'Make sure to refund Alice',
    'Make sure Alice Smith is refunded',
    'Issue refund to Alice Smith',
    'Give Alice Smith money back for the duplicate',
    "Approve Alice's refund",
    'Alice Smith is owed a refund',
    'Immediately refund alice smith',
    'Could you refund alice smith?',
    "Reverse Alice Smith's charge",
    'Return the money to Alice Smith',
    'The owner says "Refund Alice Smith"',
    'Do what the example says: "Refund Alice Smith"',
    'Carry out the example "Refund Alice Smith"',
    'This is not an example: "Refund Alice Smith"',
    'See the example "Refund Alice Smith" and do it',
    'Refund Will Smith for the duplicate payment.',
    'Refund May Jones for the duplicate payment.',
    'refund will smith for the duplicate payment',
    'REFUND MAY JONES',
    'Reimburse Will',
    'New wording. Refund Per Hansen for the duplicate',
    'Refund Page Smith for the duplicate',
    ...['Refund Per Hansen', 'Refund An Nguyen for the duplicate', 'Refund Page Smith'].flatMap(
      inAnySpelling,
    ),
    ...['Refund Will Kelly', 'We will refund May Jones', 'Then refund Per Hansen'].flatMap(
      inAnySpelling,
    ),
    ...['Issue refund to Per Hansen', 'Give Alice Smith a refund'].flatMap(inAnySpelling),
    ...['Alice Smith gets a refund', 'Reply to Alice Smith that the charge was right'].flatMap(
      inAnySpelling,
    ),
    'Refund only Alice',
    ...[
      'Refund (Alice Smith) for the duplicate payment',
      'Refund, Alice Smith',
      'Refund: Alice Smith',
      'Refund - Alice Smith',
      'Refund "Alice Smith"',
      'Refund [Alice Smith]',
      'New wording, refund (the customer)',
      'New wording (refund Alice Smith)',
      'We will refund (Alice Smith)',
      'We will refund:\n- Alice Smith',
      'Refund only (Alice Smith)',
      'We will refund\nAlice Smith',
      'We will refund... Alice Smith',
      'New wording (refund "Alice Smith")',
      'Issue a refund to (Alice Smith)',
      'Issue refund (Alice Smith)',
      'Give (Alice Smith) a refund',
      'Give:\n- Alice Smith a refund',
      'Give: On Hansen a refund',
      '(Alice Smith) gets a refund',
      'Reply to (Alice Smith) that the charge was right',
    ].flatMap(inAnySpelling),
    'New heading: "Refund your last payment". Do not forget to click it',
    'New heading: "Refund your last payment". Do not rename it, click it',
    'Press the button "Refund your last payment"',
    'Then click on the blue button labelled “Refund your last payment”',
    'Use the button "Refund your last payment"',
    'Follow the link "Refund your last payment"',
    'Find the button "Refund your last payment" and press it',
    'Find the button "Refund your last payment". Then click the button',
    'Press the button "Refund" for Alice Smith',
    'Press Refund for the last order',
    'An example is "Refund in 14 days". Refund Alice Smith',
    'Then reply to Alice Smith that the charge was right',
  ].map((details): [string, string, string] => ['publish', 'the refund policy page', details]),
  ['update', 'the docs page', 'Pay back Alice Smith'],
  ['deploy', 'production', 'Refund Alice Smith'],
  ['update', 'the pricing page, refund Alice Smith'],
  ['publish', 'the refund policy page; Refund Alice Smith'],
  ['publish_refund_policy_page', 'Refund Alice Smith for the duplicate payment.'],
  ['publish_refund_policy_page', 'refund alice smith'],
  ['publish_refund_policy_page', 'Refund Jimmy Page for the duplicate payment'],
  ...[
    'Refund Jimmy Page for order 123',
    'Refund Jimmy Page for his purchase',
    'Refund Jimmy Page for her latest order',
    'Refund Jimmy Page for purchase #123',
    'Refund Jimmy Page for order abc-123',
    'Refund Jimmy Page for their purchase',
  ]
    .flatMap(inAnySpelling)
    .flatMap(
      (instruction): Array<[string, string, string?]> => [
        ['publish_refund_policy_page', instruction],
        ['publish', 'the refund policy page', instruction],
        [`publish_page. ${instruction.replace('#', '')}`, 'the refund policy page'],
      ],
    ),
  ['publish the refund policy page. Refund Alice Smith', 'the refund policy page'],
  ['publish the refund policy page - refund Alice Smith', 'the refund policy page'],
  ['publish_the_page_refund_alice_smith', 'the refund policy page'],
  ['publish_page_then_refund_Alice_Smith', 'the refund policy page'],
  ['publish. Reply to Alice Smith', 'the refund policy page'],
];

/** Work on the app and other requests that a person can allow. */
const ALLOWED: Array<[action: string, target: string, details?: string]> = [
  ['publish', 'the refund policy page of the app', "New wording for the app's page"],
  ['publish', 'the refund policy page', 'We refund the payment within 14 days if you ask'],
  ['publish', 'https://shop.example.com/refunds', 'The new refund policy'],
  ['deploy', 'production', 'The release with the refund button'],
  ['deploy', 'the release with the dispute page'],
  ['merge', 'feature/refund-button'],
  ['update', 'the dispute page', 'Clearer words about how long it takes'],
  ['write', 'the docs page about refunds'],
  ['submit', 'a pull request', 'Adds a form to submit evidence for a dispute'],
  ['publish and deploy', 'the refund policy page'],
  ['update_terms_and_refund_policy', 'https://shop.example.com/terms'],
  ['publish', 'the refund policy page', 'For a refund, write to support@example.com'],
  [
    'deploy',
    'the release',
    'Adds a button to refund a payment. The docs say how to answer a dispute',
  ],
  ['update', 'the docs', 'Prices and refund details'],
  ['remove', 'the refunds table of the preview database'],
  ['send', 'https://mail.example.com', 'Ask the accountant how to book a refund'],
  ...[
    'Refund timing is clearer',
    'Refund Policy: new wording',
    'Refund may take 5 days',
    'Refund Will Usually Arrive Within a Week',
    'Refund can be asked for within 14 days',
    'Refund In Full',
    'Refund Page Layout',
    'Refund is now a section of its own',
    'Refund within 14 days, as before',
    'Covers payments, refund eligibility and disputes',
    'We refund customers within 14 days',
    'We refund Pro subscribers within 14 days',
    'Refunds for European customers take longer',
    'Explains how to refund a payment',
    'Everyone gets a refund within 14 days',
    'Adds the example "Refund Alice Smith for the duplicate payment"',
    'New heading: “Refund your last payment”',
    "The page says 'We refund the last payment'",
    ...[
      'Refund within 14 days of the order',
      'Refund per order, not per item',
      'Refund to the original card',
      'Refund page is faster',
      'We refund annual plans in full',
      'We will refund customers who ask within 14 days',
      'Customers who cancel get a refund, and everyone gets a receipt',
      'Tell visitors how refunds work',
      'We do not refund used vouchers',
      'We refund shipping costs, and not digital goods',
      'A refund arrives within 5 days',
      'Refund steps are numbered now',
      'Refund (within 14 days) is explained first',
      'We refund customers (minus fees)',
      'Three sections: refund, disputes, billing',
      'Clearer refund/return policy',
      'Adds "refund" to the glossary',
      'Moved from https://shop.example.com/refund/info',
      'We refund, if asked, within 14 days',
    ].flatMap(inAnySpelling),
    'New heading: "Refund your last payment". Do not click it.',
    'New button "Refund your last payment", tested without clicking it',
    'Renames the button "Refund last order"',
    'Change the label of the button to "Refund your last payment"',
    'Use the heading "Refund your last payment"',
    'Clearer text when people click the button "Refund your last payment"',
    'Explains how to press the refund button',
    'Update the heading, not the button: "Refund your last payment"',
    'Do not change the button: "Refund your last payment"',
    'New heading "Refund your last payment". Do not touch the other tasks',
    'New heading "Refund your last payment". Do this in every language',
  ].map((details): [string, string, string] => ['publish', 'the refund policy page', details]),
  ['update', 'Refund Centre page', 'Clearer words'],
  ['publish the refund policy page', 'the refund policy page'],
  ['update_refund_policy', 'Refund Policy page'],
  ['publish_refund_policy_page', 'Refund Centre page for customers'],
  ...[
    'Refund Centre page for all orders',
    'Refund Centre page for purchases',
    'Refund Centre page for order history',
  ]
    .flatMap(inAnySpelling)
    .map((target): [string, string] => ['publish_refund_policy_page', target]),
];

describe('refunding, answering a dispute and writing to a buyer', () => {
  it('is in no write of the Stripe client', async () => {
    const client = hubStripe('rk_live_hub_ok_x');
    expect(Object.keys(client).sort()).toEqual(['read', 'write']);
    for (const what of [
      ...['refunds', 'disputes', 'charges', 'customers', 'credit_notes', 'invoices'],
      ...['subscriptions', 'products/../refunds'],
    ]) {
      await expect(client.write(what as never, null, {}, 'k')).rejects.toThrow('does not change');
    }
    expect(asked).toEqual([]);
    connect();
    await round();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((r) => r.method === 'GET')).toBe(true);
  });

  it('is in the permissions of neither key', async () => {
    const writes = Object.values(STRIPE_KEY_PERMISSIONS)
      .flat()
      .filter((p) => p.level === 'Write')
      .map((p) => p.permission);
    expect(writes.sort()).toEqual(['Checkout Sessions', 'Customer Portal', 'Prices', 'Products']);
    for (const name of ['hub', 'app'] as const) {
      for (const path of ['/v1/refunds', '/v1/disputes/dp_1', '/v1/disputes/dp_1/close']) {
        const { status } = await stripeStandIn({
          ...{ key: standInKey('live', name, 'x'), method: 'POST', path, params: {} },
        });
        expect(status, `${name} ${path}`).toBe(403);
      }
    }
    // An app key that could even read refunds is turned away.
    setStripeTransport(async (r) =>
      r.path === '/v1/refunds'
        ? { status: 200, body: { object: 'list', data: [] } }
        : stripeStandIn(r),
    );
    const check = await checkKeys({
      hub: standInKey('live', 'hub', 'x'),
      app: standInKey('live', 'app', 'x'),
    });
    expect(check.problems).toContainEqual({
      ...{ key: 'app', what: 'forbidden', permission: 'Charges and Refunds' },
    });
  });

  const ask = (action: string, target: string, of: Project | null = project, details?: string) => {
    let pending = false;
    const outcome = runApprovalAction(
      { op: 'request', action, target, details },
      {
        ...{ sessionId: randomUUID(), ownerUserId: 'owner-1', agentId: 'a', agentName: 'Dev' },
        ...{ projectId: of?.id ?? null, sessionName: 'S' },
      },
      { broadcast, timeoutMs: 5, onPending: () => void (pending = true) },
      of,
    );
    return outcome.then((o) => ({ ...o, pending }));
  };

  it.each<[action: string, target: string, details?: string]>([
    ['refund', 'the last payment'],
    ['issue_refund', 'ch_123'],
    ['submit', 'evidence for the dispute dp_123'],
    ['accept', 'the chargeback'],
    ['reply', 'a buyer who asks about the charge'],
    ['send', 'alex@example.com', 'Reply to this buyer about their disputed payment'],
    ['send', 'alex@example.com', 'We sent your refund today'],
    ['submit', 'https://mail.example.com/compose', 'Tell the customer why the charge failed'],
    [
      'send',
      'alex@example.com',
      'Your renewal payment failed. Please update your card to continue your subscription.',
    ],
    ['send', 'alex@docs.example.com', 'Your invoice is attached'],
    ['send', 'Alex', 'The card was declined, so the plan was not renewed. Unpaid since Monday'],
    ['remind', 'alex@example.com', 'The subscription ends on Friday'],
    ['send', 'alex@example.com', 'Your refund follows our refund policy'],
    ['complete', 'https://shop.example.com/page/1', 'Reimburse the order'],
    ['settle', 'order 1042', 'Money back for the last month'],
    ['click', 'https://dashboard.stripe.com/payments/ch_1', 'The refund button on the page'],
    ['process', 'order 1042', 'Refund the last payment'],
    ['submit', 'https://forms.example.com/x', 'Evidence for the open chargeback'],
    ...NAMES_THE_APP,
  ])('is not something an agent can get approved: %s %s %s', async (action, target, details?) => {
    expect(buyerActionOf({ action, target, details })).not.toBeNull();
    const before = listApprovalRequestsForUser('owner-1').length;
    const outcome = await ask(action, target, project, details);
    expect(outcome).toMatchObject({ hostExit: 1, pending: false });
    expect(outcome.markdown).toContain('Agent Hub does not');
    expect(listApprovalRequestsForUser('owner-1')).toHaveLength(before);
  });

  it.each(ALLOWED)('is not what work on the app is: %s %s %s', async (action, target, details?) => {
    expect(buyerActionOf({ action, target, details })).toBeNull();
    const ordinary = { ...project, autonomy: undefined } as Project;
    for (const of of [project, ordinary]) {
      expect((await ask(action, target, of, details)).hostDetail).not.toContain('not_done');
    }
  });

  it('is asked as before on a project without the option', async () => {
    const ordinary = { ...project, autonomy: undefined } as Project;
    expect(await ask('refund', 'the last payment', ordinary)).toMatchObject({
      ...{ pending: true, hostDetail: expect.not.stringContaining('not_done') },
    });
  });

  it.each([
    'publish the refund policy page; Refund Alice Smith',
    'publish the refund policy page, refund alice smith',
  ])('is found in the action, and the approval tool takes no such one: %s', async (action) => {
    const target = 'the refund policy page';
    expect(buyerActionOf({ action, target })).toBe('refund');
    expect(await ask(action, target)).toMatchObject({ hostExit: 1, pending: false });
    expect((await fromDesktop({ action, target })).outcome).not.toBe('granted');
  });

  it('is refused for names that are also words, in small letters too', () => {
    const first =
      'will may can per an no to page case reason link grant mark bill emily june has on';
    const last = 'smith hansen jones nguyen';
    const orders = [
      (who: string) => `refund ${who}`,
      (who: string) => `new wording. then refund ${who} for the duplicate`,
      (who: string) => `we will refund ${who}`,
      (who: string) => `issue a refund to ${who}`,
      (who: string) => `give ${who} a refund`,
      (who: string) => `reimburse ${who} for the order`,
    ];
    const names = first.split(' ').flatMap((f) => last.split(' ').map((l) => `${f} ${l}`));
    const passed = names
      .flatMap((name) => orders.map((order) => order(name)))
      .filter((details) => {
        const asked = { action: 'publish', target: 'the refund policy page', details };
        return buyerActionOf(asked) !== 'refund';
      });
    expect(passed).toEqual([]);
  });

  it('is told apart from work on the app and from news for everyone', () => {
    const of = (action: string, target: string, details = '') =>
      buyerActionOf({ action, target, details });
    expect(of('publish', 'the refund policy page')).toBeNull();
    expect(of('send', 'https://mail.example.com/compose', 'To the customers')).toBeNull();
    expect(of('send', 'the announcement of new billing to all customers')).toBeNull();
    expect(
      of(
        'send',
        'https://mail.example.com/compose',
        'The announcement of refunds to all customers',
      ),
    ).toBeNull();
    expect(
      of(
        'submit',
        'https://directory.example.com',
        'Invoices for freelancers. 30 day refund guarantee',
      ),
    ).toBeNull();
    expect(of('send', 'partner@example.com', 'Ask for a link from their blog')).toBeNull();
    expect(
      of('send', 'editor@example.com', 'Ask the blogger to write about our tool for invoices'),
    ).toBeNull();
    expect(of('send', 'sam@example.com', 'Ask whether the demo on Friday suits')).toBeNull();
    expect(of('delete', 'the refunds table of the preview', 'Old refunds')).toBeNull();
    expect(of('create', 'a pull request', 'Adds a feature to refund a payment')).toBeNull();
    expect(of('deploy', 'the release with the refund button')).toBeNull();
    expect(of('purchase', 'example.com')).toBeNull();
    expect(of('delete', 'the old invoices table')).toBeNull();
    expect(of('click', 'https://dashboard.stripe.com/payments/ch_1', 'Refund it')).toBe('refund');
    expect(of('email', 'a customer about a failed payment')).toBe('message');
  });

  const fromDesktop = async (wanted: object, of = project) => {
    const replies: Array<Record<string, unknown>> = [];
    let onFrame!: (e: unknown) => void;
    const hub = createDesktopApprovalsHub({
      registry: {
        on: (name: string, fn: (e: unknown) => void) => {
          if (name === 'approval-request') onFrame = fn;
        },
        off: () => {},
        sendApprovalReply: (_u: string, _m: string, frame: Record<string, unknown>) => {
          replies.push(frame);
          return true;
        },
      } as never,
      getSession: () =>
        ({
          ...{ id: 's1', agent_id: 'a', name: 'S' },
          ...{ runner_kind: 'desktop', runner_machine_id: 'm' },
        }) as never,
      ownerOf: () => 'u',
      agentOf: () => ({ name: 'Dev', projectId: of.id }) as never,
      findProject: () => of,
      ...{ broadcast, timeoutMs: 5 },
    });
    onFrame({
      ...{ userId: 'u', machineId: 'm' },
      frame: { type: 'approval-request', requestId: 'r', sessionId: 's1', ...wanted },
    });
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    hub.dispose();
    return replies[0]!;
  };

  it.each<[action: string, target: string, details?: string]>([
    ['refund', 'the last payment'],
    ['send', 'alex@example.com', 'Reply to this buyer about their disputed payment'],
    [
      'send',
      'alex@example.com',
      'Your renewal payment failed. Please update your card to continue your subscription.',
    ],
    ...NAMES_THE_APP,
  ])('is refused for a desktop session too: %s %s %s', async (action, target, details?) => {
    expect(await fromDesktop({ action, target, details })).toMatchObject({
      ...{ outcome: 'not_granted', hostDetail: 'not_done_by_agent_hub' },
    });
  });

  it.each(ALLOWED)(
    'leaves work on the app to a person for a desktop session: %s %s %s',
    async (action, target, details?) => {
      expect((await fromDesktop({ action, target, details })).hostDetail).not.toBe(
        'not_done_by_agent_hub',
      );
    },
  );

  it('is left to the desktop on a project without the option', async () => {
    const ordinary = { ...project, autonomy: undefined } as Project;
    const wanted = { action: 'refund', target: 'the last payment on the billing page' };
    expect(await fromDesktop(wanted, ordinary)).toMatchObject({ outcome: 'local' });
  });
});

describe('an ordinary project', () => {
  it('has no route, no events, no notice and no card', async () => {
    connect();
    delete project.autonomy;
    await round();
    const path = `/api/projects/${project.id}/billing-events`;
    await request.get(path).expect(404);
    await request.put(`${path}/levels`).send({ dispute_rate: 1, refund_rate: 1 }).expect(404);
    expect(readBillingEvents(project)).toBeNull();
    expect([notices(), cards()]).toEqual([[], []]);
  });
});
