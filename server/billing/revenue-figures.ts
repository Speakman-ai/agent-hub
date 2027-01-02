/**
 * What the app of a self-running project earned. For other modules:
 *   - {@link projectRevenue}: every figure of a period, beside what the project cost
 *   - {@link onlyMoney}: the one currency of a period, for figures that are one number
 *   - `billingRecords` in `revenue-store.ts`: refunds, disputes and failed renewals
 *
 * A figure is null with a reason where Stripe was not read for the period. Zero means that
 * it was read and there was nothing. `docs/deployment/revenue.md` defines each figure.
 */
import { getActiveOrgId } from '../orgs.js';
import { projectCostTotal } from '../project-costs.js';
import type { Project } from '../types.js';
import type {
  ProjectRevenueWire,
  RevenueAmounts,
  RevenueDay,
  RevenueMoney,
  RevenueSubscriptions,
} from '../../shared/utils/projectRevenue.js';
import { planOfPrice } from './plan-catalog.js';
import { otherAccountPeriods } from './stripe-account-history.js';
import { getStripeConnection, othersWithAccount } from './stripe-connection-store.js';
import {
  getRevenueSync,
  getSnapshot,
  ledgerCurrencies,
  ledgerSums,
  listSubscriptions,
  listTrials,
  type LedgerSum,
  type RevenueKey,
  type RevenueSync,
} from './revenue-store.js';
import {
  plansNow,
  subscriptionChanges,
  type SubscriptionSnapshot,
} from './revenue-subscriptions.js';

const DAY_MS = 86_400_000;
/** Older than this, what was read says nothing about now. Rounds are an hour apart. */
export const REVENUE_STALE_MS = 3 * 60 * 60_000;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const minuteText = (ms: number): string =>
  `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The days of the current UTC month until today, as the Costs page counts them. */
export const revenueMonth = (now = Date.now()): { from: string; to: string } => ({
  from: `${utcDay(now).slice(0, 7)}-01`,
  to: utcDay(now),
});

/** The sum of entries in one currency. What each kind adds is in the order of the fields. */
function amountsOf(sums: readonly LedgerSum[]): RevenueAmounts {
  const a = { revenue: 0, tax: 0, refunds: 0, disputes: 0, fees: 0, other: 0 };
  for (const { kind, amount, fee, tax } of sums) {
    const beforeTax = amount - tax;
    a.fees += fee - tax;
    if (kind !== 'tax' && kind !== 'moved') a.tax += tax;
    if (kind === 'payment') a.revenue += beforeTax;
    else if (kind === 'refund') a.refunds -= beforeTax;
    else if (kind === 'dispute') a.disputes -= beforeTax;
    else if (kind === 'fee') a.fees -= beforeTax;
    else if (kind === 'other') a.other += beforeTax;
    else if (kind === 'tax') {
      a.revenue += amount;
      a.tax -= amount;
    }
  }
  const known = !sums.some((s) => s.kind === 'unknown');
  return {
    ...a,
    netIncome: known ? a.revenue - a.refunds - a.disputes - a.fees + a.other : null,
  };
}

function moneyOf(sync: RevenueSync, key: RevenueKey, sums: readonly LedgerSum[]): RevenueMoney[] {
  const used = ledgerCurrencies(key);
  // Nothing was sold yet, so it is zero in any of them.
  const [unused = 'usd'] = sync.currencies.includes('usd') ? ['usd'] : sync.currencies;
  return (used.length > 0 ? used : [unused]).map((currency) => {
    const own = sums.filter((s) => s.currency === currency);
    return {
      ...{ currency, ...amountsOf(own) },
      payments: own.reduce((n, s) => n + (s.kind === 'payment' ? s.incoming : 0), 0),
    };
  });
}

const daysOf = (sums: readonly LedgerSum[]): RevenueDay[] =>
  [...new Set(sums.map((s) => `${s.day} ${s.currency}`))]
    .map((slot) => {
      const [day, currency] = slot.split(' ') as [string, string];
      const own = sums.filter((s) => s.day === day && s.currency === currency);
      return { day, currency, ...amountsOf(own) };
    })
    .filter((d) => d.netIncome !== 0 || d.revenue !== 0 || d.refunds !== 0 || d.disputes !== 0)
    .reverse();

const wireOf = (
  { at, figures }: { at: number; figures: SubscriptionSnapshot },
  currency: string,
): RevenueSubscriptions => {
  const { recurring, unpriced, ...counts } = figures;
  return {
    ...{ at: new Date(at).toISOString(), ...counts },
    recurring: unpriced ? null : recurring.length > 0 ? recurring : [{ currency, amount: 0 }],
  };
};

/** Why the period is not known, or null when it was read. */
export function unreadBecause(sync: RevenueSync | null, from: number, to: number, now: number) {
  const last = sync?.problem ? ` ${sync.problem}` : '';
  if (!sync?.readUntil) return `Stripe was not read yet.${last}`;
  if (from < sync.readFrom) {
    return `Payments are read from ${utcDay(sync.readFrom)} on, and this period begins before.`;
  }
  return sync.readUntil < Math.min(to, now) - REVENUE_STALE_MS
    ? `Stripe was read until ${minuteText(sync.readUntil)} only.${last}`
    : null;
}

function differenceOf(
  money: RevenueMoney[] | null,
  costUsd: number,
): Pick<ProjectRevenueWire, 'differenceUsd' | 'differenceProblem'> {
  const none = (differenceProblem: string) => ({ differenceUsd: null, differenceProblem });
  if (!money || money.some((m) => m.netIncome === null)) {
    return none('The net income is not known, so there is no difference to show.');
  }
  const [only] = money;
  if (money.length > 1 || only!.currency !== 'usd') {
    const names = money.map((m) => m.currency.toUpperCase()).join(' and ');
    return none(
      `Income is in ${names} and cost in US dollars. Agent Hub does not convert one into the other, so it shows no difference.`,
    );
  }
  return {
    differenceUsd: (only!.netIncome! - Math.round(costUsd * 100)) / 100,
    differenceProblem: null,
  };
}

/** The days are `YYYY-MM-DD`, both included. Null for a project without the option. */
export function projectRevenue(
  project: Pick<Project, 'id' | 'autonomy'>,
  { from, to }: { from: string; to: string },
  { orgId = getActiveOrgId(), now = Date.now() } = {},
): ProjectRevenueWire | null {
  if (!project.autonomy) return null;
  const [start, end] = [Date.parse(from), Date.parse(to) + DAY_MS];
  const cost = projectCostTotal(project.id, start, end, now);
  const costUsd = Math.round(cost.totalUsd * 100) / 100;
  const base: ProjectRevenueWire = {
    ...{ projectId: project.id, from, to, connected: false, sharedAccount: false },
    otherAccounts: [],
    ...{ readUntil: null, problem: null, money: null, days: null },
    ...{ subscriptions: null, subscriptionsProblem: null, changes: null, plans: [] },
    ...{ costUsd, costEstimatedUsd: Math.round(cost.estimatedUsd * 100) / 100 },
    ...{ differenceUsd: null, differenceProblem: null },
  };
  const owner = { orgId, projectId: project.id };
  const account = getStripeConnection(owner, 'live');
  if (!account) return base;

  const key: RevenueKey = { ...owner, accountId: account.accountId };
  const sync = getRevenueSync(key);
  const problem = unreadBecause(sync, start, end, now);
  const connected = {
    ...{ ...base, connected: true },
    sharedAccount: othersWithAccount(owner, 'live', account.accountId).length > 0,
    otherAccounts: otherAccountPeriods(key, 'live', start, end).map((p) => ({
      accountId: p.accountId,
      connectedAt: new Date(p.connectedAt).toISOString(),
      disconnectedAt: p.disconnectedAt === null ? null : new Date(p.disconnectedAt).toISOString(),
    })),
    readUntil: sync?.readUntil ? new Date(sync.readUntil).toISOString() : null,
  };
  if (problem || !sync) return { ...connected, problem, ...differenceOf(null, costUsd) };

  const sums = ledgerSums(key, start, end);
  const money = moneyOf(sync, key, sums);
  const current = end > now;
  const snapshot = getSnapshot(key, current ? utcDay(sync.readUntil!) : to);
  const all = listSubscriptions(key);
  return {
    ...{ ...connected, money, days: daysOf(sums) },
    subscriptions: snapshot && wireOf(snapshot, money[0]!.currency),
    subscriptionsProblem: snapshot
      ? null
      : `Stripe was not read on ${to}, and it does not say which subscriptions were running on a day that is over.`,
    changes: subscriptionChanges(all, listTrials(key), start, end),
    plans: current ? plansNow(all, (priceId) => planOfPrice(owner, 'live', priceId)) : [],
    ...differenceOf(money, costUsd),
  };
}

/** The money of an account with a single currency, or why it cannot be one number. */
export function onlyMoney(
  read: ProjectRevenueWire,
): { ok: true; money: RevenueMoney } | { ok: false; reason: string } {
  const { money, problem } = read;
  if (!money) return { ok: false, reason: problem ?? 'The income could not be read.' };
  if (money.length > 1) {
    const names = money.map((m) => m.currency.toUpperCase()).join(' and ');
    return {
      ok: false,
      reason: `The Stripe account is paid in ${names}, which cannot be one number.`,
    };
  }
  return { ok: true, money: money[0]! };
}
