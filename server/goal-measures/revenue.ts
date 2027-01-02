/**
 * What the app earns, from the Stripe account of the project. Without an account, or while
 * Stripe was not read for the days a figure covers, there is no value: a 0 would be a
 * baseline nobody measured.
 */
import { onlyMoney, projectRevenue } from '../billing/revenue-figures.js';
import { accountStretch } from '../billing/stripe-account-history.js';
import {
  registerGoalMeasureSource,
  type GoalMeasureContext,
  type GoalMeasureResult,
} from '../goal-measure-registry.js';
import {
  majorUnits,
  type ProjectRevenueWire,
  type RevenueMoney,
} from '../../shared/utils/projectRevenue.js';

const WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The figures of another Stripe account are those of another business, so each has the
 * account it is from with it. An epic is not judged by two that differ in it.
 */
const withAccount =
  (valueOf: (read: ProjectRevenueWire) => GoalMeasureResult) =>
  ({ project, orgId, now }: GoalMeasureContext): GoalMeasureResult => {
    const days = { from: utcDay(now - (WINDOW_DAYS - 1) * DAY_MS), to: utcDay(now) };
    const read = projectRevenue(project, days, { orgId, now });
    if (!read?.connected) return { unreadable: 'The project has no Stripe account connected.' };
    const stretch = accountStretch({ orgId, projectId: project.id }, 'live');
    return {
      ...valueOf(read),
      ...(stretch && { basis: `${stretch.accountId}:${stretch.id}` }),
    };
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
  hasBasis: true,
  read: inOneCurrency((_, money) => ({ value: majorUnits(money.revenue, money.currency) })),
});

registerGoalMeasureSource({
  key: 'monthly_recurring_revenue',
  label: 'Monthly recurring revenue',
  description:
    'Subscriptions Stripe has as active, at the price of their plan, per month, as the Costs and revenue page shows it. Not what was paid: that is Revenue.',
  unit: ACCOUNT_CURRENCY,
  order: 18,
  hasBasis: true,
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
  hasBasis: true,
  read: withAccount((read) =>
    read.subscriptions
      ? { value: read.subscriptions.payingCustomers }
      : { unreadable: read.problem ?? 'The subscriptions could not be read.' },
  ),
});
