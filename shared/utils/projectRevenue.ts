/**
 * What the app of a self-running project earns, as `GET /api/projects/:projectId/revenue`
 * gives it and as the Costs and revenue page words it on web and mobile. Days are UTC. The
 * server owns the numbers.
 */
import { formatUsd } from './infraSpend.js';

/** Integers in the smallest unit of `currency`, as Stripe counts. */
export interface RevenueAmounts {
  /** What buyers paid, without the tax Stripe withheld. */
  revenue: number;
  /** That tax. It is in none of the other figures. */
  tax: number;
  refunds: number;
  disputes: number;
  fees: number;
  /** Adjustments that are none of these. Can be negative. */
  other: number;
  /** `revenue - refunds - disputes - fees + other`, or null when an entry is not understood. */
  netIncome: number | null;
}

export interface RevenueMoney extends RevenueAmounts {
  /** ISO code in small letters, as Stripe writes it. */
  currency: string;
  /** Payments that went through. */
  payments: number;
}

export interface RevenueDay extends RevenueAmounts {
  /** `YYYY-MM-DD`. */
  day: string;
  currency: string;
}

export interface RevenuePlan {
  /** Of the plan the Hub made this price for. Null for a price made elsewhere. */
  name: string | null;
  /** False for a price new subscribers do not get any more. */
  current: boolean;
  /** Stripe's id of the price. */
  priceId: string;
  currency: string;
  /** In the smallest unit, per interval. Null when it is no fixed amount. */
  amount: number | null;
  interval: 'day' | 'week' | 'month' | 'year';
  intervalCount: number;
  subscriptions: number;
  /** What they come to per month. */
  monthly: number | null;
}

export interface RevenueSubscriptions {
  /** ISO time the running ones were counted: now, or on the last day of a past period. */
  at: string;
  /** One per currency of the prices. Null when a price has no fixed amount. */
  recurring: Array<{ currency: string; amount: number }> | null;
  payingCustomers: number;
  /** What Stripe has as active, at a price. The three after it are parts of it. */
  running: number;
  ending: number;
  discounted: number;
  taxInclusive: number;
  /** These two are in none of the above. */
  trialing: number;
  pastDue: number;
}

export interface ProjectRevenueWire {
  projectId: string;
  /** The first and the last day, both included. */
  from: string;
  to: string;
  /** False: no live Stripe account, and nothing below is about income. */
  connected: boolean;
  /** Another project uses the same account, so the figures are of both. */
  sharedAccount: boolean;
  /**
   * When another Stripe account was connected during this period, oldest first. What it
   * earned is stored under its own id and is in no figure here.
   */
  otherAccounts: Array<{
    accountId: string;
    /** ISO times. */
    connectedAt: string;
    /** Null while nothing says that it ended. */
    disconnectedAt: string | null;
  }>;
  /** ISO time up to which Stripe was read, or null before it was. */
  readUntil: string | null;
  /** Why the figures of this period are not known. They are null then, not zero. */
  problem: string | null;
  /** One per currency the account was paid in. */
  money: RevenueMoney[] | null;
  /** Days with entries, newest first. */
  days: RevenueDay[] | null;
  subscriptions: RevenueSubscriptions | null;
  /** Why `subscriptions` is null while `money` is not. */
  subscriptionsProblem: string | null;
  /** What changed in the period. */
  changes: {
    started: number;
    cancelled: number;
    trialsEnded: number;
    /** How many went on after it. No more than these can have been paid for. */
    trialsConvertedAtMost: number;
  } | null;
  /** The running subscriptions by price. Empty for a past period. */
  plans: RevenuePlan[];
  /** In USD, the total of the Costs page for the same days. */
  costUsd: number;
  /** The part of it that is an estimate. */
  costEstimatedUsd: number;
  /** In USD: net income less cost. */
  differenceUsd: number | null;
  /** Why there is none, in a sentence. */
  differenceProblem: string | null;
}

// Money

/** Whole units only, in Stripe's amounts: <https://docs.stripe.com/currencies>. */
const NO_DECIMALS = new Set(
  'bif clp djf gnf jpy kmf krw mga pyg rwf vnd vuv xaf xof xpf'.split(' '),
);
const THREE_DECIMALS = new Set('bhd jod kwd omr tnd'.split(' '));
const decimalsOf = (currency: string): number =>
  NO_DECIMALS.has(currency) ? 0 : THREE_DECIMALS.has(currency) ? 3 : 2;

/** From the smallest unit to the currency itself. */
export const majorUnits = (amount: number, currency: string): number =>
  amount / 10 ** decimalsOf(currency);

/** "$12.50", "-12.50 EUR", "1200 JPY". */
export function moneyText(amount: number, currency: string): string {
  const value = majorUnits(amount, currency);
  return currency === 'usd'
    ? formatUsd(value)
    : `${value.toFixed(decimalsOf(currency))} ${currency.toUpperCase()}`;
}

// Words

const UNKNOWN = 'Not readable';

export const REVENUE_COPY = {
  title: 'Costs and revenue',
  compare: 'Cost and income',
  income: 'Income',
  subscriptions: 'Subscriptions',
  plans: 'Running subscriptions by price',
  days: 'Income per day',
  daysHint: 'Newest first. Days are UTC. A day without an entry is not listed.',
  failed: 'The income could not be loaded.',
  byStatus:
    'Recurring revenue and paying customers follow the status Stripe gives a subscription. Agent Hub cannot see whether each one was paid for. What was really paid is in Revenue.',
  shared:
    'Another project uses the same Stripe account. Stripe does not tell them apart, so these figures are of both.',
} as const;

export interface RevenueLine {
  /** Stable, for test ids. */
  key: string;
  label: string;
  value: string;
  /** What the figure is. */
  hint?: string;
}

/** "2027-01-01 10:05 UTC" */
const timeText = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export const revenuePeriodText = ({ from, to }: Pick<ProjectRevenueWire, 'from' | 'to'>): string =>
  `From ${from} to ${to}, days in UTC.`;

export const readUntilText = ({ readUntil }: ProjectRevenueWire): string =>
  readUntil ? `Stripe was read until ${timeText(readUntil)}.` : 'Stripe was not read yet.';

/** Which other Stripe accounts the project had in the period, or null without one. */
export function otherAccountsText({ otherAccounts }: ProjectRevenueWire): string | null {
  if (otherAccounts.length === 0) return null;
  const times = otherAccounts.map(
    (a) =>
      `${a.accountId} from ${timeText(a.connectedAt)}${a.disconnectedAt ? ` to ${timeText(a.disconnectedAt)}` : ''}`,
  );
  return `All of this is about the Stripe account that is connected now. In this period another one was connected: ${times.join(', ')}. What was read from it is kept apart and is in none of these figures.`;
}

/** Cost, net income and the difference, for the same days. */
export function compareLines(read: ProjectRevenueWire): RevenueLine[] {
  const income = read.money?.map((m) =>
    m.netIncome === null ? UNKNOWN : moneyText(m.netIncome, m.currency),
  );
  const { differenceUsd } = read;
  return [
    {
      ...{ key: 'cost', label: 'Total cost so far', value: formatUsd(read.costUsd) },
      hint: 'Models, hosting and database. In US dollars.',
    },
    {
      ...{ key: 'net', label: 'Net income', value: income?.join(' and ') ?? UNKNOWN },
      hint: 'What was left of the payments in Stripe after refunds, disputes and fees.',
    },
    {
      key: 'difference',
      label:
        differenceUsd === null
          ? 'Difference'
          : differenceUsd < 0
            ? 'Loss (estimate)'
            : 'Profit (estimate)',
      value: differenceUsd === null ? 'None' : formatUsd(differenceUsd),
      hint:
        read.differenceProblem ??
        `Net income less total cost. ${read.costEstimatedUsd === 0 ? '' : `${formatUsd(read.costEstimatedUsd)} of the cost is an estimate. `}It can still change, as the cost can.`,
    },
  ];
}

export function moneyLines(m: RevenueMoney): RevenueLine[] {
  const line = (key: string, label: string, amount: number | null, hint: string): RevenueLine => ({
    ...{ key, label, hint },
    value: amount === null ? UNKNOWN : moneyText(amount, m.currency),
  });
  return [
    line(
      'revenue',
      'Revenue',
      m.revenue,
      `What buyers paid, without the sales tax and VAT that Stripe withheld to pay on${m.tax === 0 ? '' : ` (${moneyText(m.tax, m.currency)})`}. Every figure counts on the day Stripe booked it.`,
    ),
    line(
      'refunds',
      'Refunds',
      0 - m.refunds,
      'What went back to buyers, on the day of the refund. Tax is in it only where Stripe keeps the tax of a refunded payment.',
    ),
    line(
      'disputes',
      'Disputes',
      0 - m.disputes,
      'What banks took back in disputes, less what came back from disputes that were won. Each on the day it was booked.',
    ),
    line(
      'fees',
      'Stripe fees',
      0 - m.fees,
      'What Stripe kept for processing payments, Managed Payments, disputes and its other services. Stripe does not name the part for Managed Payments, so this is one figure.',
    ),
    ...(m.other === 0
      ? []
      : [
          line(
            'other',
            'Other entries',
            m.other,
            'Adjustments Stripe booked that are none of the above.',
          ),
        ]),
    line(
      'net',
      'Net income',
      m.netIncome,
      m.netIncome === null
        ? 'Stripe booked an entry of a kind Agent Hub does not know, so the sum is not known.'
        : 'Revenue less refunds, disputes and fees. What the app costs is not taken off.',
    ),
  ];
}

export const recurringText = ({ recurring }: Pick<RevenueSubscriptions, 'recurring'>): string =>
  recurring?.map((r) => moneyText(r.amount, r.currency)).join(' and ') ?? UNKNOWN;

const some = (n: number, one: string, more: string): string[] =>
  n === 0 ? [] : [n === 1 ? `1 ${one}` : `${n} ${more}`];

/** What to know about the subscriptions that were counted, in full sentences. */
export function subscriptionNotes(s: RevenueSubscriptions): string[] {
  return [
    ...some(
      s.discounted,
      'subscription has a discount that the Hub key cannot read. It counts at the full price of its plan, so less comes in than shown.',
      'subscriptions have a discount that the Hub key cannot read. They count at the full price of their plan, so less comes in than shown.',
    ),
    ...some(
      s.taxInclusive,
      'subscription has a price that includes tax. The tax could not be taken off the monthly recurring revenue.',
      'subscriptions have a price that includes tax. The tax could not be taken off the monthly recurring revenue.',
    ),
    ...some(
      s.ending,
      'counted subscription was cancelled and ends later.',
      'counted subscriptions were cancelled and end later.',
    ),
    ...some(s.trialing, 'trial is running and not counted.', 'trials are running and not counted.'),
    ...some(
      s.pastDue,
      'subscription is past due, because a payment failed or was not tried. It is not counted until Stripe has it as active again.',
      'subscriptions are past due, because a payment failed or was not tried. They are not counted until Stripe has them as active again.',
    ),
    ...(s.running > 0 ? [REVENUE_COPY.byStatus] : []),
  ];
}

export function subscriptionLines(read: ProjectRevenueWire): RevenueLine[] {
  const { subscriptions: s, changes: c } = read;
  return [
    ...(s
      ? [
          {
            ...{ key: 'mrr', label: 'Monthly recurring revenue', value: recurringText(s) },
            hint: s.recurring
              ? 'Subscriptions Stripe has as active, at the price of their plan, per month. A yearly plan counts as one twelfth of its price. Trials, paused and past due subscriptions and one-time purchases do not count. A cancelled one counts until it ends.'
              : 'A subscription has a price without a fixed amount, such as one by usage, so the sum is not known.',
          },
          {
            ...{ key: 'customers', label: 'Paying customers', value: String(s.payingCustomers) },
            hint: 'Customers with at least one of these active subscriptions. Buyers of one-time purchases are not included.',
          },
        ]
      : []),
    ...(c
      ? [
          {
            ...{ key: 'started', label: 'New subscriptions', value: String(c.started) },
            hint: 'Made in this period, with trials and free plans.',
          },
          {
            ...{
              key: 'cancelled',
              label: 'Cancelled subscriptions',
              value: String(c.cancelled),
            },
            hint: 'Ended in this period, with trials and free plans. A cancellation counts on the day it takes effect.',
          },
          {
            ...{ key: 'trials', label: 'Trial conversions' },
            value: `${c.trialsConvertedAtMost === 0 ? '' : 'at most '}${c.trialsConvertedAtMost} of ${c.trialsEnded}`,
            hint: 'Trials that ended in this period, and how many of the subscriptions went on. Agent Hub cannot see which were then paid for, so fewer can have converted, but not more.',
          },
        ]
      : []),
  ];
}

const EVERY = { day: 'day', week: 'week', month: 'month', year: 'year' } as const;

/** "$10.00 a month" */
export function planPriceText(plan: RevenuePlan): string {
  const every =
    plan.intervalCount === 1
      ? `a ${EVERY[plan.interval]}`
      : `every ${plan.intervalCount} ${EVERY[plan.interval]}s`;
  return `${plan.amount === null ? 'No fixed price,' : moneyText(plan.amount, plan.currency)} ${every}`;
}

/** "Team, $20.00 a month" */
export const planTitle = (plan: RevenuePlan): string =>
  [plan.name, planPriceText(plan), plan.current ? null : 'an earlier price']
    .filter((part) => part !== null)
    .join(', ');

export const planCountText = ({ subscriptions: n }: RevenuePlan): string =>
  n === 1 ? '1 subscription' : `${n} subscriptions`;

export const revenueDayText = (d: RevenueDay): string =>
  `Revenue ${moneyText(d.revenue, d.currency)}, net income ${d.netIncome === null ? 'not readable' : moneyText(d.netIncome, d.currency)}`;
