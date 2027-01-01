/**
 * What the app earns, from the Stripe account of the project. Without an account, or while
 * Stripe was not read for the days a figure covers, there is no value: a 0 would be a
 * baseline nobody measured.
 */
import { getStripeConnection } from '../billing/stripe-connection-store.js';
import { onlyMoney, projectRevenue } from '../billing/revenue-figures.js';
import { accountSince } from '../billing/revenue-store.js';
import {
  registerGoalMeasureSource,
  type GoalMeasureContext,
  type GoalMeasureResult,
} from '../goal-measure-registry.js';
import { listProductRuns, patchProductRun } from '../product-owner-store.js';
import type { GoalMeasure } from '../../shared/utils/projectGoals.js';
import {
  majorUnits,
  type ProjectRevenueWire,
  type RevenueMoney,
} from '../../shared/utils/projectRevenue.js';

const WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const KEYS: readonly string[] = ['revenue', 'monthly_recurring_revenue', 'paying_customers'];

/**
 * An epic is judged by its measure before and after. When another Stripe account was
 * connected in between, the value before is of the old one and compares with nothing.
 */
function dropBaselinesOfOtherAccount({ project, orgId }: GoalMeasureContext): void {
  const owner = { orgId, projectId: project.id };
  const account = getStripeConnection(owner, 'live');
  if (!account) return;
  const since = accountSince({ ...owner, accountId: account.accountId }, account.connectedAt);
  for (const run of listProductRuns(project.id)) {
    if (run.measure_before === null || run.result_json || !run.measure_json) continue;
    const readAt = run.measure_before_at ?? run.epic_started_at;
    const { source } = JSON.parse(run.measure_json) as GoalMeasure;
    if (KEYS.includes(source) && readAt && readAt < since) {
      patchProductRun(run.id, { measure_before: null, measure_before_at: null });
    }
  }
}

const withAccount =
  (valueOf: (read: ProjectRevenueWire) => GoalMeasureResult) =>
  (ctx: GoalMeasureContext): GoalMeasureResult => {
    const { project, orgId, now } = ctx;
    const days = { from: utcDay(now - (WINDOW_DAYS - 1) * DAY_MS), to: utcDay(now) };
    const read = projectRevenue(project, days, { orgId, now });
    if (!read?.connected) return { unreadable: 'The project has no Stripe account connected.' };
    dropBaselinesOfOtherAccount(ctx);
    return valueOf(read);
  };

const inOneCurrency = (
  valueOf: (read: ProjectRevenueWire, money: RevenueMoney) => GoalMeasureResult,
) =>
  withAccount((read) => {
    const only = onlyMoney(read);
    return only.ok ? valueOf(read, only.money) : { unreadable: only.reason };
  });

const ACCOUNT_CURRENCY = 'in the currency of the Stripe account';

registerGoalMeasureSource({
  key: 'revenue',
  label: 'Revenue',
  description:
    'What buyers paid in the last 30 days, today included, without the tax Stripe withheld. Refunds and fees are not taken off.',
  unit: ACCOUNT_CURRENCY,
  order: 17,
  read: inOneCurrency((_, money) => ({ value: majorUnits(money.revenue, money.currency) })),
});

registerGoalMeasureSource({
  key: 'monthly_recurring_revenue',
  label: 'Monthly recurring revenue',
  description:
    'Subscriptions Stripe has as active, at the price of their plan, per month, as the Costs and revenue page shows it. Not what was paid: that is Revenue.',
  unit: ACCOUNT_CURRENCY,
  order: 18,
  read: inOneCurrency(({ subscriptions }, { currency }) => {
    const recurring = subscriptions?.recurring;
    if (!recurring) {
      return { unreadable: 'A subscription has a price without a fixed amount.' };
    }
    if (recurring.length > 1 || recurring[0]!.currency !== currency) {
      const names = recurring.map((r) => r.currency.toUpperCase()).join(' and ');
      return {
        unreadable: `The plans are priced in ${names} and the Stripe account is paid in ${currency.toUpperCase()}. Agent Hub does not convert one into the other.`,
      };
    }
    return { value: majorUnits(recurring[0]!.amount, currency) };
  }),
});

registerGoalMeasureSource({
  key: 'paying_customers',
  label: 'Paying customers',
  description:
    'Customers with a subscription at a price that Stripe has as active. Whether each was paid for cannot be seen. Trials and buyers of one-time purchases do not count.',
  unit: 'customers',
  order: 19,
  read: withAccount((read) =>
    read.subscriptions
      ? { value: read.subscriptions.payingCustomers }
      : { unreadable: read.problem ?? 'The subscriptions could not be read.' },
  ),
});
