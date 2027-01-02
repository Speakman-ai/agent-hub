/**
 * Projects whose Stripe account was changed, or was read in part, some days ago. The past is
 * played through the Hub's own connection store and revenue sync, with Stripe as the
 * stand-in:
 *
 *   - `reversed`: a dispute of $25.00 that was stored as lost and came back. The round that
 *     read the entry of it failed after it had stored the payments, and the next one that
 *     worked was eight days later;
 *   - `switched`: accounts B, A, B and A again. An epic started with $50.00 of B, and A has
 *     $40.00 since. Stripe was not read between the last two changes (`product-owner.ts`);
 *   - `rekeyed`: one account whose keys were replaced. An epic started with $10.00, and the
 *     account has $40.00 since;
 *   - `unrecorded`: the same two values, stored before the Hub kept which account one is from;
 *   - `upgraded`: buyers of the plan Basic. One payment was refunded and read while its buyer
 *     had Basic. That buyer and another one then went to Pro, and the payment of the other
 *     one was disputed after that. 3 disputes in 240 payments, so there is a card.
 */
import '../goal-measures/revenue.js';
import { createBillingEventsReview } from '../billing/billing-events-review.js';
import { accountOf } from '../billing/plan-catalog.js';
import { currentPrice, listPlans } from '../billing/plan-catalog-store.js';
import { changePlans } from '../billing/price-change.js';
import { createRevenueSync } from '../billing/revenue-sync.js';
import { setStripeTransport } from '../billing/stripe-client.js';
import { getStripeConnection, saveStripeConnection } from '../billing/stripe-connection-store.js';
import { currentDbHandle } from '../db.js';
import { goalMeasureSource } from '../goal-measure-registry.js';
import { getActiveOrgId } from '../orgs.js';
import { recordGoalValue } from '../project-goals-store.js';
import { findProject } from '../project-model.js';
import type { BroadcastFn, Project } from '../types.js';
import type { PlanInput } from '../../shared/utils/billingPlans.js';
import { setStandInAccount, standInAccount, standInKey, stripeStandIn } from './stripe-stand-in.js';
import {
  dispute,
  disputedAccount,
  emptyAccount,
  entry,
  refund,
  subscription,
  type StandInData,
} from './stripe-stand-in-data.js';

export const REVENUE_HISTORY_PROJECTS = {
  reversed: 'self-running-dispute-reversed',
  switched: 'self-running-next-account-switched',
  rekeyed: 'self-running-next-keys-replaced',
  unrecorded: 'self-running-next-account-unrecorded',
  upgraded: 'self-running-plan-upgraded',
} as const;
export type SeedRevenueHistory = keyof typeof REVENUE_HISTORY_PROJECTS;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** When the epics that are measured by revenue started. */
export const EPIC_STARTED_AGO = 15 * DAY;
const MEASURED_AGO = 6 * DAY;

const payments = (...of: Array<[at: number, amount: number]>): StandInData => ({
  ...emptyAccount(),
  balance_transactions: of.map(([at, amount], i) => entry(`h${i}`, at, amount)),
});

function reversedAccount(now: number, status: 'lost' | 'won'): StandInData {
  const taken = { type: 'adjustment', category: 'dispute', source: 'dp_h' };
  return {
    ...emptyAccount(),
    balance_transactions: [
      entry('h', now - 40 * DAY, 2500),
      entry('h-taken', now - 30 * DAY, -2500, { ...taken, fee: 1500 }),
      ...(status === 'won'
        ? [entry('h-back', now - 12 * DAY, 2500, { ...taken, category: 'dispute_reversal' })]
        : []),
    ],
    disputes: [dispute('h', now - 30 * DAY, 2500, { status })],
  };
}

const PLAN_PRICES = { Basic: 10, Pro: 20 } as const;
type PlanName = keyof typeof PLAN_PRICES;
const UPGRADED_AGO = 18 * DAY;

/** As it was before the upgrades, or as it is now. */
function upgradedAccount(
  now: number,
  priceOf: Record<PlanName, string>,
  when: 'before' | 'now',
): StandInData {
  const data = disputedAccount(now - HOUR, 240, 3);
  // Paid 22 days ago. Its refund is older than the upgrade.
  const refunded = data.balance_transactions[150]!;
  const disputed = data.disputes[1]!.charge.replace('ch_', 'sub_');
  const refundedId = refunded.id.replace('txn_', '');
  const all = [...data.subscriptions, subscription(refundedId, refunded.created * 1000)];
  const upgrades = [disputed, `sub_${refundedId}`];
  return {
    ...data,
    refunds: [refund(refundedId, now - 20 * DAY, 1000)],
    disputes: data.disputes.filter((d) => when === 'now' || d.created * 1000 < now - UPGRADED_AGO),
    subscriptions: all.map((s) => {
      const plan = when === 'now' && upgrades.includes(s.id) ? 'Pro' : 'Basic';
      const priced = { price: priceOf[plan], amount: PLAN_PRICES[plan] * 100 };
      return subscription(s.id.replace('sub_', ''), s.created * 1000, priced);
    }),
  };
}

/** Puts both on sale and gives their prices at Stripe. */
async function seedPlans(project: Project): Promise<Record<PlanName, string>> {
  const key = { orgId: getActiveOrgId(), projectId: project.id };
  const priceOf = async (name: PlanName): Promise<string> => {
    const find = () => listPlans(key).find((p) => p.values.name === name);
    if (!find()) {
      const plan: PlanInput = {
        ...{ name, billing: 'month', price: PLAN_PRICES[name], currency: 'usd', trialDays: 0 },
        taxCode: 'txcd_10103001',
        limits: { lowest: 5, highest: 60, step: 10, everyDays: 30 },
      };
      const userId = project.autonomy!.ownerUserId;
      const result = await changePlans({
        ...{ project, actor: { kind: 'person', name: 'Owner', userId } },
        command: { action: 'save', plan },
      });
      if (!result.ok) throw new Error(`Preview fixture: ${project.id}: ${result.message}`);
    }
    return currentPrice(find()!.id, 'live', accountOf(key, 'live')!)!.priceId;
  };
  return { Basic: await priceOf('Basic'), Pro: await priceOf('Pro') };
}

/** A round of the sync at that time. Nobody is told of what it finds. */
const readAt = (at: number): Promise<void> =>
  createRevenueSync({ now: () => at, sleep: async () => {} }).tick();

/** Adds what is missing. The accounts are only in memory, so they are made on every boot. */
export async function seedRevenueHistory(
  project: Project,
  kind: SeedRevenueHistory,
  now = Date.now(),
  broadcast: BroadcastFn = () => {},
): Promise<void> {
  const key = { orgId: getActiveOrgId(), projectId: project.id };
  const first = !getStripeConnection(key, 'live');
  const hold = (name: string, data: StandInData) =>
    setStandInAccount(standInAccount('live', name), data);
  const connect = (name: string, at: number) =>
    saveStripeConnection({
      ...{ ...key, mode: 'live', accountId: standInAccount('live', name) },
      ...{ accountFrom: 'stripe', webhookSecret: null, connectedBy: project.autonomy!.ownerUserId },
      ...{ hubKey: standInKey('live', 'hub', name), appKey: standInKey('live', 'app', name) },
      ...{ managedExpected: true, managedState: 'active', managedFrom: 'person' },
      ...{ managedAt: at, now: at, nextCheckAt: now + DAY },
    });

  if (kind === 'reversed') {
    hold('historydispute', reversedAccount(now, first ? 'lost' : 'won'));
    if (!first) return;
    connect('historydispute', now - 20 * DAY);
    await readAt(now - 20 * DAY);
    hold('historydispute', reversedAccount(now, 'won'));
    setStripeTransport(async (request) => {
      if (request.path === '/v1/subscriptions') throw new Error('connect ETIMEDOUT');
      return stripeStandIn(request);
    });
    try {
      await readAt(now - 8 * DAY);
    } finally {
      // What the function it returned puts back is the real network.
      setStripeTransport(stripeStandIn);
    }
    return readAt(now);
  }

  if (kind === 'upgraded') {
    if (first) connect('historyupgraded', now - 30 * DAY);
    const prices = await seedPlans(project);
    if (first) {
      hold('historyupgraded', upgradedAccount(now, prices, 'before'));
      await readAt(now - UPGRADED_AGO);
    }
    hold('historyupgraded', upgradedAccount(now, prices, 'now'));
    if (!first) return;
    return createRevenueSync({
      ...{ now: () => now, sleep: async () => {} },
      review: createBillingEventsReview({
        findProject: (id) => findProject(id) ?? null,
        ...{ broadcast, now: () => now },
      }),
    }).tick();
  }

  const a = `history${kind}`;
  const b = `${a}before`;
  const started = now - EPIC_STARTED_AGO;
  hold(a, payments([started - DAY, 1000], [now - 8 * DAY, 3000]));
  hold(b, payments([started - DAY, 5000]));
  if (!first) return;
  const measure = async (at: number) => {
    const org = currentDbHandle();
    const read = await goalMeasureSource('revenue')!.read({
      ...{ project, org, orgId: key.orgId, now: at },
      measure: { id: 'revenue', name: 'Revenue', source: 'revenue', unit: null },
    });
    if (!('value' in read)) throw new Error(`Preview fixture: ${read.unreadable}`);
    const basis = kind === 'unrecorded' ? null : read.basis;
    recordGoalValue(org.db, project.id, 'revenue', read.value, new Date(at), null, basis);
  };
  if (kind === 'switched') {
    connect(b, started - 120 * MINUTE);
    await readAt(started - 120 * MINUTE);
    connect(a, started - 100 * MINUTE);
    await readAt(started - 100 * MINUTE);
    connect(b, started - 80 * MINUTE);
  } else {
    connect(a, started - 120 * MINUTE);
    await readAt(started - 120 * MINUTE);
  }
  await measure(started - 10 * MINUTE);
  // New keys of the same account, or the other account again.
  if (kind !== 'unrecorded') connect(a, started + HOUR);
  await readAt(now - MEASURED_AGO);
  await measure(now - MEASURED_AGO);
  await readAt(now);
}
