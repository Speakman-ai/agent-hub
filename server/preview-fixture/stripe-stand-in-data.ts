/**
 * What the stand-in for Stripe holds of an account that sells something, and how it answers
 * for it: lists newest first, in pages, filtered by `created`, and one object by its id.
 * For the test data of a preview and for tests.
 *
 * Each buyer has a name and an address, as at Stripe. They must never show up in the Hub.
 */
import type { StripeParams } from '../billing/stripe-client.js';

type Obj = Record<string, any>;

export interface StandInData {
  balance_transactions: Obj[];
  subscriptions: Obj[];
  refunds: Obj[];
  disputes: Obj[];
  /** Of the balance. */
  currencies: string[];
}

export const emptyAccount = (currency = 'usd'): StandInData => ({
  ...{ balance_transactions: [], subscriptions: [], refunds: [], disputes: [] },
  currencies: [currency],
});

/** In no row, log, answer or message of the Hub. */
export const BUYER_TRACES = ['dana.buyer@example.com', 'Dana Buyer', '12 Harbour Road', '4242'];
const buyer = {
  billing_details: {
    name: 'Dana Buyer',
    email: 'dana.buyer@example.com',
    address: '12 Harbour Road',
  },
  payment_method_details: { card: { last4: '4242' } },
  description: 'Order of Dana Buyer',
};

const seconds = (at: number): number => Math.floor(at / 1000);

interface EntryOver {
  type?: string;
  fee?: number;
  tax?: number;
  source?: string;
  category?: string;
  currency?: string;
}
/** A balance transaction. `tax` is the part of the fee Stripe withheld for taxes. */
export const entry = (
  id: string,
  at: number,
  amount: number,
  { type = 'charge', ...over }: EntryOver = {},
): Obj => {
  const { fee = 0, tax = 0, source = `ch_${id}`, category = type, currency = 'usd' } = over;
  return {
    ...{ id: `txn_${id}`, object: 'balance_transaction', type, reporting_category: category },
    ...{ amount, fee: fee + tax, net: amount - fee - tax, currency, source },
    ...{ created: seconds(at), status: 'available', description: buyer.description },
    fee_details: [
      ...(fee ? [{ amount: fee, currency, type: 'stripe_fee', description: 'Stripe fees' }] : []),
      ...(tax ? [{ amount: tax, currency, type: 'withheld_tax', description: 'Sales tax' }] : []),
    ],
  };
};

export const refund = (id: string, at: number, amount: number, over: Obj = {}): Obj => ({
  ...{ id: `re_${id}`, object: 'refund', amount, currency: 'usd', status: 'succeeded' },
  ...{ charge: `ch_${id}`, reason: 'requested_by_customer', created: seconds(at) },
  ...buyer,
  ...over,
});

export const dispute = (id: string, at: number, amount: number, over: Obj = {}): Obj => ({
  ...{ id: `dp_${id}`, object: 'dispute', amount, currency: 'usd', status: 'needs_response' },
  ...{ charge: `ch_${id}`, reason: 'fraudulent', created: seconds(at) },
  evidence: { customer_email_address: 'dana.buyer@example.com', customer_name: 'Dana Buyer' },
  evidence_details: { due_by: seconds(at) + 7 * 86_400 },
  ...over,
});

interface Priced {
  price?: string;
  amount?: number;
  interval?: 'month' | 'year';
  priceOver?: Obj;
  currency?: string;
  periodStart?: number;
}
export const subscription = (
  id: string,
  at: number,
  {
    price,
    amount = 1000,
    interval = 'month',
    priceOver,
    currency = 'usd',
    periodStart,
  }: Priced = {},
  over: Obj = {},
): Obj => ({
  ...{ id: `sub_${id}`, object: 'subscription', customer: `cus_${id}`, status: 'active', currency },
  ...{ created: seconds(at), start_date: seconds(at), trial_start: null, trial_end: null },
  ...{ cancel_at: null, cancel_at_period_end: false, canceled_at: null, ended_at: null },
  ...{ pause_collection: null, discounts: [], latest_invoice: `in_${id}`, livemode: true },
  cancellation_details: { reason: null, comment: 'Dana Buyer says hello' },
  items: {
    has_more: false,
    data: [
      {
        ...{ id: `si_${id}`, quantity: 1, discounts: [] },
        current_period_start: seconds(periodStart ?? at),
        current_period_end: seconds(periodStart ?? at) + 30 * 86_400,
        price: {
          ...{ id: price ?? `price_${interval}ly`, currency, unit_amount: amount },
          ...{ unit_amount_decimal: String(amount), billing_scheme: 'per_unit' },
          ...{ tax_behavior: 'exclusive', transform_quantity: null },
          recurring: { interval, interval_count: 1, usage_type: 'licensed' },
          ...priceOver,
        },
      },
    ],
  },
  ...over,
});

/**
 * An account with a month of business, as the feature map lists it. `at` gives the time of
 * each thing from 0 (the begin of the period) to 1 (its end), and below 0 before it.
 *
 *   revenue  $185.00   six payments, and $13.00 of tax that is not in it
 *   refunds   $10.00   disputes  $10.00   fees  $28.90, of which $15.00 for the dispute
 *   net      $136.10
 *   monthly recurring revenue  $40.00: three at $10 a month and one at $120 a year
 *   4 paying customers, 5 new and 2 cancelled subscriptions, 2 trials ended, of which 1 went on
 */
export function shopAccount(at: (part: number) => number, currency = 'usd'): StandInData {
  const over = { currency };
  const trialOver = seconds(at(0.25));
  const sub = (id: string, part: number, priced: Priced = {}, more: Obj = {}) =>
    subscription(id, at(part), { ...priced, currency }, more);
  return {
    currencies: [currency],
    balance_transactions: [
      entry('a', at(0.05), 1100, { ...over, fee: 90, tax: 100 }),
      entry('b', at(0.2), 1000, { ...over, fee: 85 }),
      entry('c', at(0.3), 13_200, { ...over, fee: 900, tax: 1200 }),
      entry('d', at(0.4), 2500, { ...over, fee: 145 }),
      entry('e', at(0.5), 1000, { ...over, fee: 85 }),
      entry('f', at(0.55), 1000, { ...over, fee: 85 }),
      entry('e-back', at(0.7), -1000, { ...over, type: 'refund', source: 're_e' }),
      entry('f-dispute', at(0.8), -1000, {
        ...{ ...over, fee: 1500, type: 'adjustment', category: 'dispute', source: 'dp_f' },
      }),
      // The seller's own money on its way to the bank.
      entry('payout', at(0.9), -5000, { ...over, type: 'payout', source: 'po_1' }),
    ],
    refunds: [refund('e', at(0.7), 1000, over)],
    disputes: [dispute('f', at(0.8), 1000, over)],
    subscriptions: [
      sub('a', 0.05),
      sub('b', -0.3, { periodStart: at(0.2) }, { trial_end: seconds(at(0.2)) }),
      sub('c', 0.3, { interval: 'year', amount: 12_000 }),
      sub('e', 0.5),
      sub('f', 0.55, {}, { status: 'canceled', ended_at: seconds(at(0.85)) }),
      sub('g', 0.6, {}, { status: 'trialing', trial_end: seconds(at(1) + 9 * 86_400_000) }),
      sub('h', -0.3, {}, { status: 'canceled', trial_end: trialOver, ended_at: trialOver }),
    ],
  };
}

/**
 * An account with so many payments and disputes, one after the other up to `until`. The
 * buyers of the disputed ones are subscribed.
 */
export function disputedAccount(until: number, payments: number, disputes: number): StandInData {
  const HOUR = 3_600_000;
  const at = (n: number) => until - (payments - n) * 6 * HOUR;
  const disputed = Array.from({ length: disputes }, (_, i) => payments - 40 * (i + 1));
  const reasons = ['subscription_canceled', 'product_unacceptable', 'unrecognized'];
  return {
    ...emptyAccount(),
    balance_transactions: Array.from({ length: payments }, (_, n) =>
      entry(`p${n}`, at(n), 1000, { fee: 85 }),
    ),
    disputes: disputed.map((n, i) =>
      dispute(`p${n}`, at(n) + 72 * HOUR, 1000, {
        reason: reasons[i % reasons.length],
        evidence_details: { due_by: seconds(until + 6 * 24 * HOUR) },
      }),
    ),
    subscriptions: disputed.map((n) => subscription(`p${n}`, at(n))),
  };
}

const inRange = (o: Obj, created: Obj | undefined): boolean =>
  (created?.gte === undefined || o.created >= created.gte) &&
  (created?.lt === undefined || o.created < created.lt);

/** With the payment in place of its id, as Stripe does when asked to `expand` it. */
function withCharge(data: StandInData, o: Obj): Obj {
  const paid = data.balance_transactions.find((t) => t.source === o.charge);
  if (typeof o.charge !== 'string' || !paid) return o;
  const customer = o.charge.replace(/^ch_/, 'cus_');
  return {
    ...o,
    charge: { ...{ id: o.charge, object: 'charge', customer, created: paid.created }, ...buyer },
  };
}

/** What Stripe would answer to a GET of this path, or null for one it does not have. */
export function answerFrom(data: StandInData, path: string, params: StripeParams): unknown {
  const [, , what, id] = path.split('/') as [string, string, string, string?];
  if (what === 'balance') {
    return {
      object: 'balance',
      available: data.currencies.map((currency) => ({ amount: 0, currency })),
      pending: [],
    };
  }
  const all = data[what as 'refunds'] as Obj[] | undefined;
  if (!Array.isArray(all)) return null;
  const expand = (params.expand ?? []) as string[];
  const shown = (o: Obj): Obj =>
    expand.includes(id ? 'charge' : 'data.charge') ? withCharge(data, o) : o;
  if (id) {
    const one = all.find((o) => o.id === id);
    return one ? shown(one) : null;
  }
  const listed = all
    .filter((o) => inRange(o, params.created as Obj | undefined))
    .filter((o) => what !== 'subscriptions' || params.status === 'all' || o.status !== 'canceled')
    .sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  const start = params.starting_after
    ? listed.findIndex((o) => o.id === params.starting_after) + 1
    : 0;
  const limit = Number(params.limit ?? 10);
  return {
    ...{ object: 'list', data: listed.slice(start, start + limit).map(shown) },
    has_more: listed.length > start + limit,
  };
}
