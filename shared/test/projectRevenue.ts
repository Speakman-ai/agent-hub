/** `GET /revenue` answers and the words both clients have to show for them. */
import type { ProjectRevenueWire } from '../utils/projectRevenue.js';

export const REVENUE: ProjectRevenueWire = {
  ...{ projectId: 'p1', from: '2026-12-01', to: '2026-12-02', connected: true },
  ...{ sharedAccount: true, readUntil: '2026-12-02T11:30:00.000Z', problem: null },
  otherAccounts: [
    {
      ...{ accountId: 'acct_before', connectedAt: '2026-11-20T09:00:00.000Z' },
      disconnectedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
  money: [
    {
      ...{ currency: 'usd', payments: 6, revenue: 18_500, tax: 1300, refunds: 1000 },
      ...{ disputes: 1000, fees: 2890, other: 0, netIncome: 13_610 },
    },
  ],
  days: [
    {
      ...{ day: '2026-12-02', currency: 'usd', revenue: 18_500, tax: 1300, refunds: 1000 },
      ...{ disputes: 1000, fees: 2890, other: 0, netIncome: 13_610 },
    },
  ],
  subscriptions: {
    ...{ at: '2026-12-02T11:30:00.000Z', recurring: [{ currency: 'usd', amount: 4000 }] },
    ...{ payingCustomers: 4, running: 4, ending: 1, discounted: 0 },
    ...{ taxInclusive: 0, trialing: 2, pastDue: 1 },
  },
  subscriptionsProblem: null,
  changes: { started: 5, cancelled: 1, trialsEnded: 3, trialsConvertedAtMost: 1 },
  plans: [
    {
      ...{ name: 'Team', current: false },
      ...{ priceId: 'price_yearly', currency: 'usd', amount: 12_000, interval: 'year' },
      ...{ intervalCount: 1, subscriptions: 1, monthly: 1000 },
    },
  ],
  ...{ costUsd: 42.5, costEstimatedUsd: 14.5, differenceUsd: 93.6, differenceProblem: null },
};

/** By test id. */
export const REVENUE_SHOWN: Record<string, string> = {
  'revenue-compare-cost': '$42.50',
  'revenue-compare-net': '$136.10',
  'revenue-compare-difference': '$93.60',
  'revenue-read-until': 'Stripe was read until 2026-12-02 11:30 UTC.',
  'revenue-usd-revenue': '$185.00',
  'revenue-usd-refunds': '-$10.00',
  'revenue-usd-disputes': '-$10.00',
  'revenue-usd-fees': '-$28.90',
  'revenue-usd-net': '$136.10',
  'revenue-mrr': '$40.00',
  'revenue-customers': '4',
  'revenue-started': '5',
  'revenue-cancelled': '1',
  'revenue-trials': 'at most 1 of 3',
};

/** Words somewhere in a section, by its test id. */
export const REVENUE_SECTIONS: Record<string, string[]> = {
  'revenue-compare': [
    'From 2026-12-01 to 2026-12-02, days in UTC.',
    'Profit (estimate)',
    '$14.50 of the cost is an estimate',
    'Another project uses the same Stripe account.',
    'another one was connected: acct_before from 2026-11-20 09:00 UTC to 2026-12-01 10:00 UTC.',
  ],
  'revenue-income-usd': ['without the sales tax and VAT that Stripe withheld to pay on ($13.00)'],
  'revenue-subscriptions': [
    'A yearly plan counts as one twelfth of its price.',
    '1 counted subscription was cancelled and ends later.',
    '2 trials are running and not counted.',
    '1 subscription is past due, because a payment failed or was not tried.',
    'Agent Hub cannot see whether each one was paid for.',
  ],
  'revenue-plans': ['Team, $120.00 a year, an earlier price', 'price_yearly', '1 subscription'],
  'revenue-days': ['2026-12-02', 'Revenue $185.00, net income $136.10'],
};

/** A project without a Stripe account. */
export const NO_ACCOUNT: ProjectRevenueWire = {
  ...{ ...REVENUE, connected: false, sharedAccount: false, readUntil: null },
  ...{ money: null, days: null, subscriptions: null, changes: null, plans: [] },
  differenceUsd: null,
};

/** Stripe does not answer. */
export const UNREAD: ProjectRevenueWire = {
  ...{ ...NO_ACCOUNT, connected: true },
  problem: 'Stripe was not read yet. Stripe could not be reached.',
  differenceProblem: 'The net income is not known, so there is no difference to show.',
};
