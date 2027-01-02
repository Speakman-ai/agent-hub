/**
 * Refunds, disputes and failed renewals of a self-running project's app, and how often
 * they happen. For other modules:
 *   - {@link billingEvents}: each of them once, by Stripe's id, newest first
 *   - {@link billingRates}: the dispute and the refund rate against their levels
 *   - {@link readBillingEvents}: both, as the page shows them
 *
 * All of it is read from the records of the revenue sync, so nothing is stored twice and an
 * object that changes at Stripe changes here. Acting on it is `billing-events-review.ts`.
 *
 * Nothing in the Hub refunds, answers a dispute or writes to a buyer. Stripe's questions to
 * the seller ("escalations") are in none of its API objects, so they are not here.
 * `docs/deployment/billing-events.md` has the rules and the sources.
 */
import { getActiveOrgId } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import type { Project } from '../types.js';
import {
  BILLING_EVENTS_SHOWN,
  BILLING_RATE_KINDS,
  RATE_MIN_PAYMENTS,
  RATE_WINDOW_DAYS,
  isInquiry,
  type BillingEvent,
  type BillingEventsWire,
  type BillingRate,
  type BillingRateKind,
} from '../../shared/utils/billingEvents.js';
import { moneyText } from '../../shared/utils/projectRevenue.js';
import { rateLevels } from './billing-events-store.js';
import { planOfPrice } from './plan-catalog.js';
import { unreadBecause } from './revenue-figures.js';
import type { RefundRow, SubscriptionItem, SubscriptionRow } from './revenue-objects.js';
import {
  billingRecords,
  getRevenueSync,
  ledgerSums,
  listSubscriptions,
  type BillingRecords,
  type RevenueKey,
} from './revenue-store.js';
import { getStripeConnection, othersWithAccount } from './stripe-connection-store.js';

const DAY_MS = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Stripe documents the address of a Dashboard page as its account and the page. It is the
 * live account, so no mode is named.
 */
export const dashboardLink = (accountId: string, ...page: string[]): string =>
  ['https://dashboard.stripe.com', ...[accountId, ...page].map(encodeURIComponent)].join('/');

/** The live account of a project, or null without one. */
export function liveAccount(owner: ProjectKey): RevenueKey | null {
  const account = getStripeConnection(owner, 'live');
  return account && { ...owner, accountId: account.accountId };
}

type Plans = Pick<BillingEvent, 'currentPlans' | 'endedPlans'>;

/**
 * Names the plans of subscriptions, asking for each price once. A subscription is stored as
 * it was last read and Stripe changes its items in place, so its plan is never that of an
 * earlier payment.
 */
function planNames(key: RevenueKey, currencyOf: SubscriptionRow[]) {
  const known = new Map<string, string>();
  const nameOf = (item: SubscriptionItem, currency: string): string => {
    const name = planOfPrice(key, 'live', item.priceId)?.name;
    if (name) return name;
    if (item.amount === null) return 'a price without a fixed amount';
    const every = item.intervalCount === 1 ? 'a' : `every ${item.intervalCount}`;
    const unit = `${item.interval}${item.intervalCount === 1 ? '' : 's'}`;
    return `${moneyText(item.amount, currency)} ${every} ${unit}`;
  };
  const ofSubscription = (s: SubscriptionRow): string[] =>
    s.items.map((item) => {
      const name = known.get(item.priceId) ?? nameOf(item, s.currency);
      known.set(item.priceId, name);
      return name;
    });
  const plansOf = (some: SubscriptionRow[]): Plans => {
    const names = (ended: boolean) => [
      ...new Set(some.filter((s) => (s.endedAt !== null) === ended).flatMap(ofSubscription)),
    ];
    return { currentPlans: names(false), endedPlans: names(true) };
  };
  return {
    ofSubscription: (id: string): Plans => plansOf(currencyOf.filter((s) => s.id === id)),
    /**
     * Of the subscriptions the buyer had when they paid. Stripe does not say on a payment
     * what it was for, so this is about the buyer and not about the payment.
     */
    ofBuyer: ({ customerId, paidAt }: RefundRow): Plans =>
      plansOf(
        customerId === null || paidAt === null
          ? []
          : currencyOf
              .filter((s) => s.customerId === customerId)
              // The first payment can be made a moment before the subscription is.
              .filter((s) => s.createdAt <= paidAt + DAY_MS && (s.endedAt ?? paidAt) >= paidAt),
      ),
  };
}

const newestFirst = (records: BillingRecords) =>
  [
    ...records.refunds.map((r) => ({ kind: 'refund' as const, at: r.createdAt, r })),
    ...records.disputes.map((r) => ({ kind: 'dispute' as const, at: r.createdAt, r })),
    ...records.failedRenewals.map((r) => ({ kind: 'failed_renewal' as const, at: r.seenAt, r })),
  ].sort((a, b) => b.at - a.at || (a.r.id < b.r.id ? -1 : 1));

/** Those that began from `from` on and before `to` (epoch ms), with the number of all. */
export function billingEvents(
  key: RevenueKey,
  { from = 0, to = Infinity, limit = Infinity } = {},
): { events: BillingEvent[]; total: number } {
  const all = newestFirst(billingRecords(key, from)).filter((e) => e.at < to);
  const plans = planNames(key, listSubscriptions(key));
  const events = all.slice(0, limit).map((e): BillingEvent => {
    const base = { id: e.r.id, kind: e.kind, at: iso(e.at) };
    if (e.kind === 'failed_renewal') {
      return {
        ...{ ...base, amount: null, currency: null, status: e.r.state, reason: null },
        ...{ dueBy: null, paidAt: null, ...plans.ofSubscription(e.r.subscriptionId) },
        link: dashboardLink(key.accountId, 'subscriptions', e.r.subscriptionId),
      };
    }
    const { amount, currency, status, reason, paidAt, chargeId } = e.r;
    const dueBy = e.kind === 'dispute' ? e.r.dueBy : null;
    return {
      ...{ ...base, amount, currency, status, reason },
      dueBy: dueBy === null ? null : iso(dueBy),
      paidAt: paidAt === null ? null : iso(paidAt),
      ...plans.ofBuyer(e.r),
      link: chargeId
        ? dashboardLink(key.accountId, 'payments', chargeId)
        : dashboardLink(key.accountId, e.kind === 'dispute' ? 'disputes' : 'payments'),
    };
  });
  return { events, total: all.length };
}

/** Counts as card networks do: when it was made, whatever became of it. */
const countsAsDispute = (e: { status: string }): boolean =>
  !isInquiry(e.status) && e.status !== 'prevented';
const countsAsRefund = (e: { status: string; reason: string | null }): boolean =>
  !['failed', 'canceled'].includes(e.status) && e.reason !== 'expired_uncaptured_charge';

/**
 * The window of the rates ends where the last round that read everything began. A round
 * stores payments before it asks for refunds and disputes, so one that fails in between
 * leaves payments whose disputes nobody knows yet. Those are after the end.
 */
export function rateWindow(key: RevenueKey, now: number): { from: number; to: number } {
  const to = Math.min(getRevenueSync(key)?.readUntil ?? now, now);
  return { from: to - RATE_WINDOW_DAYS * DAY_MS, to };
}

/** The records a rate is made of, newest first. */
export function countedIn(
  kind: BillingRateKind,
  key: RevenueKey,
  now: number,
): BillingRecords['refunds'] {
  const { from, to } = rateWindow(key, now);
  const { refunds, disputes } = billingRecords(key, from);
  const counted =
    kind === 'dispute_rate' ? disputes.filter(countsAsDispute) : refunds.filter(countsAsRefund);
  return counted.filter((r) => r.createdAt < to);
}

/**
 * Both rates. `percent` is null with the reason while Stripe was not read for the window,
 * or there were too few payments in it. That says nothing: it raises and clears nothing.
 */
export function billingRates(key: RevenueKey, now: number): BillingRate[] {
  const { from, to } = rateWindow(key, now);
  const levels = rateLevels(key.projectId);
  const unread = unreadBecause(getRevenueSync(key), from, now, now);
  const sums = unread ? [] : ledgerSums(key, from, to);
  const unknown = sums.some((s) => s.kind === 'unknown' && s.incoming > 0)
    ? 'Stripe booked an entry of a kind Agent Hub does not know, so the payments cannot be counted.'
    : null;
  const payments = sums.reduce((n, s) => n + (s.kind === 'payment' ? s.incoming : 0), 0);
  return BILLING_RATE_KINDS.map((kind): BillingRate => {
    const base = { kind, level: levels[kind], above: false };
    const problem = unread ?? unknown;
    if (problem) return { ...base, percent: null, problem, payments: null, count: null };
    const counted = countedIn(kind, key, now);
    // A payment that was paid back in parts is one.
    const count =
      kind === 'refund_rate'
        ? new Set(counted.map((r) => r.chargeId ?? r.id)).size
        : counted.length;
    const least = RATE_MIN_PAYMENTS[kind];
    if (payments < least) {
      const were = payments === 1 ? 'was 1 payment' : `were ${payments} payments`;
      return {
        ...{ ...base, percent: null, payments, count },
        problem: `There ${were} in the last ${RATE_WINDOW_DAYS} days. With fewer than ${least} one case would decide the rate.`,
      };
    }
    const percent = (count / payments) * 100;
    return { ...base, percent, problem: null, payments, count, above: percent > base.level };
  });
}

/** Null for a project without the option. */
export function readBillingEvents(
  project: Pick<Project, 'id' | 'autonomy'>,
  { canChange = false, orgId = getActiveOrgId(), now = Date.now() } = {},
): BillingEventsWire | null {
  if (!project.autonomy) return null;
  const key = liveAccount({ orgId, projectId: project.id });
  const base = { projectId: project.id, canChange };
  if (!key) {
    return {
      ...{ ...base, connected: false, sharedAccount: false, readUntil: null, problem: null },
      ...{ events: [], total: 0, rates: [] },
    };
  }
  const sync = getRevenueSync(key);
  return {
    ...{ ...base, connected: true },
    sharedAccount: othersWithAccount(key, 'live', key.accountId).length > 0,
    readUntil: sync?.readUntil ? iso(sync.readUntil) : null,
    problem: unreadBecause(sync, sync?.readFrom ?? now, now, now),
    ...billingEvents(key, { limit: BILLING_EVENTS_SHOWN }),
    rates: billingRates(key, now),
  };
}
