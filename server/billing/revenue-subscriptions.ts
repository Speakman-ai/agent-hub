/**
 * What the subscriptions of an account come to. Every rule on which one counts is here.
 *
 * None of it says that something was paid, and nothing here may try to. That is on the
 * invoices, which the Hub key may not read, and nothing else stands for it: Stripe has a
 * subscription `active` before it collects and while a payment is processing, an invoice can
 * be paid from a credit or outside of Stripe, and a charge does not name what it was for.
 * What was paid is in the ledger, as a sum.
 *
 *   now:            what Stripe has as `active`, at the price it has now
 *   on a past day:  the snapshot of that day
 *   in a period:    only what does not change afterwards: when a subscription was made, when
 *                   it ended, and each trial as it was seen to end. Never its price or status
 *                   of today
 */
import { monthlyOf, type SubscriptionRow } from './revenue-objects.js';
import type { TrialRow } from './revenue-store.js';
import type { RevenuePlan } from '../../shared/utils/projectRevenue.js';

/** What was running when the account was read. */
export interface SubscriptionSnapshot {
  /** Per month, by the currency of the price. Integers in its smallest unit. */
  recurring: Array<{ currency: string; amount: number }>;
  /** Subscriptions whose price has no fixed amount. The sum is unknown with any. */
  unpriced: number;
  /** Customers with at least one that is running. */
  payingCustomers: number;
  /** The next three are parts of it. */
  running: number;
  ending: number;
  discounted: number;
  taxInclusive: number;
  /** These two are not in it. */
  trialing: number;
  pastDue: number;
}

const hasPrice = (s: SubscriptionRow): boolean => s.monthly === null || s.monthly > 0;

/** `active`, with a price above zero and collection not paused. */
export const isRunning = (s: SubscriptionRow): boolean =>
  s.status === 'active' && s.collecting && hasPrice(s);

export function subscriptionSnapshot(all: readonly SubscriptionRow[]): SubscriptionSnapshot {
  const running = all.filter(isRunning);
  const perCurrency = new Map<string, number>();
  for (const s of running) {
    if (s.monthly !== null)
      perCurrency.set(s.currency, (perCurrency.get(s.currency) ?? 0) + s.monthly);
  }
  const count = (test: (s: SubscriptionRow) => boolean) => running.filter(test).length;
  const withStatus = (status: string) =>
    all.filter((s) => s.status === status && hasPrice(s)).length;
  return {
    // Rounded once, so that three yearly plans do not lose a cent each.
    recurring: [...perCurrency]
      .map(([currency, amount]) => ({ currency, amount: Math.round(amount) }))
      .sort((a, b) => (a.currency < b.currency ? -1 : 1)),
    unpriced: count((s) => s.monthly === null),
    payingCustomers: new Set(running.map((s) => s.customerId)).size,
    running: running.length,
    ending: count((s) => s.endsAt !== null),
    discounted: count((s) => s.discounted),
    taxInclusive: count((s) => s.taxInclusive),
    trialing: withStatus('trialing'),
    pastDue: withStatus('past_due'),
  };
}

/** The trials that are over at `at`. A subscription shows its latest one only. */
export const endedTrials = (all: readonly SubscriptionRow[], at: number): TrialRow[] =>
  all.flatMap((s) => {
    if (s.trialEnd === null || s.status === 'trialing') return [];
    const endedAt = Math.min(s.trialEnd, s.endedAt ?? Infinity);
    // Stripe begins a period at the end of a trial, unless the subscription stops there.
    const wentOn = s.periodStart !== null && s.periodStart >= s.trialEnd;
    return endedAt > at ? [] : [{ id: `${s.id}:${s.trialEnd}`, endedAt, wentOn }];
  });

export interface SubscriptionChanges {
  started: number;
  cancelled: number;
  trialsEnded: number;
  /** How many went on after it. No more than these can have been paid for. */
  trialsConvertedAtMost: number;
}

/** What changed from `from` on and before `to`. */
export function subscriptionChanges(
  all: readonly SubscriptionRow[],
  trials: readonly TrialRow[],
  from: number,
  to: number,
): SubscriptionChanges {
  const within = (at: number | null): boolean => at !== null && at >= from && at < to;
  const ended = trials.filter((t) => within(t.endedAt));
  return {
    // `incomplete`: the checkout was not finished, and after a day it never will be.
    started: all.filter((s) => within(s.createdAt) && !s.status.startsWith('incomplete')).length,
    cancelled: all.filter((s) => s.status === 'canceled' && within(s.endedAt)).length,
    trialsEnded: ended.length,
    trialsConvertedAtMost: ended.filter((t) => t.wentOn).length,
  };
}

/** The running subscriptions by the price they are on, most first. */
export function plansNow(
  all: readonly SubscriptionRow[],
  planOf: (priceId: string) => { name: string; current: boolean } | null,
): RevenuePlan[] {
  const plans = new Map<string, Omit<RevenuePlan, 'name' | 'current'>>();
  for (const s of all.filter(isRunning)) {
    for (const item of s.items) {
      const plan = plans.get(item.priceId) ?? {
        ...{ priceId: item.priceId, currency: s.currency, amount: item.amount },
        ...{ interval: item.interval, intervalCount: item.intervalCount },
        ...{ subscriptions: 0, monthly: 0 },
      };
      const monthly = monthlyOf(item);
      plan.subscriptions += 1;
      plan.monthly = plan.monthly === null || monthly === null ? null : plan.monthly + monthly;
      plans.set(item.priceId, plan);
    }
  }
  return [...plans.values()]
    .map((p) => {
      const { name = null, current = true } = planOf(p.priceId) ?? {};
      const monthly = p.monthly === null ? null : Math.round(p.monthly);
      return { ...p, name, current, monthly };
    })
    .sort((a, b) => b.subscriptions - a.subscriptions || (a.priceId < b.priceId ? -1 : 1));
}
