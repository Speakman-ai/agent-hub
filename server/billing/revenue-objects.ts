/**
 * Stripe's answers as the rows of `revenue-schema.ts`. What an object means for the
 * figures is decided here and nowhere else; `docs/deployment/revenue.md` has the sources.
 *
 * Every reader throws on an answer it does not understand, because a field that is missing
 * must not turn into a zero.
 */

export class UnexpectedAnswer extends Error {
  constructor(what: string) {
    super(`Stripe answered something unexpected about ${what}.`);
    this.name = 'UnexpectedAnswer';
  }
}

type Obj = Record<string, any>;

const text = (o: Obj, field: string, what: string): string => {
  if (typeof o?.[field] !== 'string' || !o[field]) throw new UnexpectedAnswer(what);
  return o[field];
};
const whole = (o: Obj, field: string, what: string): number => {
  if (!Number.isSafeInteger(o?.[field])) throw new UnexpectedAnswer(what);
  return o[field];
};
const ms = (o: Obj, field: string, what: string): number => whole(o, field, what) * 1000;
const msOrNull = (o: Obj | null | undefined, field: string): number | null =>
  typeof o?.[field] === 'number' ? o[field] * 1000 : null;
/** An id, also where Stripe put the object in its place. */
const idOf = (value: unknown): string | null =>
  typeof value === 'string' ? value : ((value as Obj | null)?.id ?? null);

/**
 * What a balance transaction is for the seller:
 *   - `payment`: a sale, or one that was booked and then failed
 *   - `refund`, `dispute`: money that went back, or came back to the seller again
 *   - `fee`: a fee with an entry of its own
 *   - `tax`: collected tax that was set aside
 *   - `other`: an adjustment or other income and expenses
 *   - `moved`: the seller's own money going somewhere. Only its fee counts
 *   - `unknown`: a type this list does not have, so nobody can say what it is
 */
export type LedgerKind =
  | 'payment'
  | 'refund'
  | 'dispute'
  | 'fee'
  | 'tax'
  | 'other'
  | 'moved'
  | 'unknown';

const KINDS: Record<Exclude<LedgerKind, 'dispute' | 'unknown'>, readonly string[]> = {
  payment: ['charge', 'payment', 'payment_failure_refund', 'payment_reversal'],
  refund: ['refund', 'payment_refund', 'refund_failure'],
  fee: ['stripe_fee', 'stripe_fx_fee', 'tax_fee'],
  tax: ['tax_fund'],
  other: [
    ...['adjustment', 'contribution', 'climate_order_purchase', 'climate_order_refund'],
    ...['fee_credit_funding', 'application_fee', 'application_fee_refund', 'revenue_share'],
  ],
  moved: [
    ...['payout', 'payout_cancel', 'payout_failure', 'payout_minimum_balance_hold'],
    ...['payout_minimum_balance_release', 'transfer', 'transfer_cancel', 'transfer_failure'],
    ...['transfer_refund', 'topup', 'topup_reversal', 'reserve_hold', 'reserve_release'],
    ...['reserve_transaction', 'reserved_funds', 'payment_network_reserve_hold'],
    ...['payment_network_reserve_release', 'advance', 'advance_funding'],
    ...['anticipation_repayment', 'connect_collection_transfer', 'inbound_transfer'],
    ...['inbound_transfer_reversal', 'obligation_outbound', 'obligation_reversal_inbound'],
    ...['balance_transfer_inbound', 'balance_transfer_outbound', 'currency_conversion'],
  ],
};
const KIND_OF = new Map(
  Object.entries(KINDS).flatMap(([kind, types]) => types.map((t) => [t, kind as LedgerKind])),
);

export const isDisputeId = (id: string): boolean => /^(dp|du|pdp)_/.test(id);
export const isRefundId = (id: string): boolean => /^(re|pyr)_/.test(id);

export interface LedgerRow {
  id: string;
  kind: LedgerKind;
  type: string;
  sourceId: string | null;
  currency: string;
  amount: number;
  /** All that Stripe kept, `tax` included. */
  fee: number;
  tax: number;
  createdAt: number;
}

export function ledgerRow(o: Obj): LedgerRow {
  const what = 'a balance transaction';
  const type = text(o, 'type', what);
  const sourceId = idOf(o.source);
  let kind = KIND_OF.get(type) ?? 'unknown';
  if (type === 'adjustment') {
    // Stripe books disputes and some failed refunds as adjustments.
    const category = String(o.reporting_category ?? '');
    if (category.startsWith('dispute') || (sourceId && isDisputeId(sourceId))) kind = 'dispute';
    else if (category.startsWith('refund') || (sourceId && isRefundId(sourceId))) kind = 'refund';
  }
  if (!Array.isArray(o.fee_details)) throw new UnexpectedAnswer(what);
  const tax = (o.fee_details as Obj[])
    .filter((f) => f.type === 'withheld_tax')
    .reduce((sum, f) => sum + whole(f, 'amount', what), 0);
  return {
    ...{ id: text(o, 'id', what), kind, type, sourceId, tax },
    currency: text(o, 'currency', what),
    amount: whole(o, 'amount', what),
    fee: whole(o, 'fee', what),
    createdAt: ms(o, 'created', what),
  };
}

/** One price of a subscription. */
export interface SubscriptionItem {
  priceId: string;
  interval: 'day' | 'week' | 'month' | 'year';
  intervalCount: number;
  /** For one, in fractions of the smallest unit. Null when it is no fixed amount. */
  amount: number | null;
  quantity: number;
}

export interface SubscriptionRow {
  id: string;
  customerId: string;
  status: string;
  currency: string;
  createdAt: number;
  trialEnd: number | null;
  /** The period it is in, or was in last. */
  periodStart: number | null;
  endsAt: number | null;
  endedAt: number | null;
  cancelReason: string | null;
  /** False while collection is paused: no invoice of it is paid. */
  collecting: boolean;
  discounted: boolean;
  /** At least one of its prices says that it includes tax. */
  taxInclusive: boolean;
  latestInvoice: string | null;
  items: SubscriptionItem[];
  monthly: number | null;
}

const MONTHS: Record<SubscriptionItem['interval'], number> = {
  day: 12 / 365,
  week: (12 * 7) / 365,
  month: 1,
  year: 12,
};

export const monthlyOf = (item: SubscriptionItem): number | null =>
  item.amount === null
    ? null
    : (item.amount * item.quantity) / (MONTHS[item.interval] * item.intervalCount);

function itemOf(o: Obj): SubscriptionItem {
  const what = 'a subscription';
  const { price } = o;
  const recurring = price?.recurring;
  if (!recurring || !(recurring.interval in MONTHS)) throw new UnexpectedAnswer(what);
  const fixed =
    price.billing_scheme !== 'tiered' &&
    !price.transform_quantity &&
    recurring.usage_type !== 'metered';
  const amount = Number(price.unit_amount_decimal ?? price.unit_amount ?? NaN);
  if (fixed && !Number.isFinite(amount)) throw new UnexpectedAnswer(what);
  return {
    priceId: text(price, 'id', what),
    interval: recurring.interval,
    intervalCount: whole(recurring, 'interval_count', what),
    amount: fixed ? amount : null,
    quantity: o.quantity ?? 1,
  };
}

export function subscriptionRow(o: Obj): SubscriptionRow {
  const what = 'a subscription';
  const listed: Obj[] = o.items?.data;
  if (!Array.isArray(listed)) throw new UnexpectedAnswer(what);
  const items = listed.map(itemOf);
  const monthly = items.map(monthlyOf);
  const starts = listed.map((i) => msOrNull(i, 'current_period_start')).filter((at) => at !== null);
  const ends = listed.map((i) => msOrNull(i, 'current_period_end')).filter((at) => at !== null);
  const has = (list: unknown) => Array.isArray(list) && list.length > 0;
  const customerId = idOf(o.customer);
  if (!customerId) throw new UnexpectedAnswer(what);
  return {
    ...{ id: text(o, 'id', what), customerId, status: text(o, 'status', what), items },
    currency: text(o, 'currency', what),
    createdAt: ms(o, 'created', what),
    trialEnd: msOrNull(o, 'trial_end'),
    periodStart: starts.length ? Math.max(...starts) : msOrNull(o, 'current_period_start'),
    endsAt:
      msOrNull(o, 'cancel_at') ??
      (o.cancel_at_period_end === true && ends.length ? Math.max(...ends) : null),
    endedAt: msOrNull(o, 'ended_at'),
    cancelReason: o.cancellation_details?.reason ?? null,
    collecting: !o.pause_collection,
    discounted: has(o.discounts) || listed.some((i) => has(i.discounts)),
    taxInclusive: listed.some((i) => i.price.tax_behavior === 'inclusive'),
    latestInvoice: idOf(o.latest_invoice),
    // With more items than the answer holds, the sum of these would be too low.
    monthly:
      o.items.has_more || monthly.some((m) => m === null)
        ? null
        : monthly.reduce<number>((sum, m) => sum + m!, 0),
  };
}

interface BillingRecord {
  id: string;
  chargeId: string | null;
  amount: number;
  currency: string;
  status: string;
  /** One of Stripe's codes, such as `fraudulent`. */
  reason: string | null;
  createdAt: number;
  /** Of the payment, which is asked for with it. Null when Stripe did not say. */
  customerId: string | null;
  paidAt: number | null;
}
export type RefundRow = BillingRecord;
export interface DisputeRow extends BillingRecord {
  /** Until when evidence can be handed in. */
  dueBy: number | null;
}

const recordOf = (o: Obj, what: string): BillingRecord => ({
  id: text(o, 'id', what),
  chargeId: idOf(o.charge),
  amount: whole(o, 'amount', what),
  currency: text(o, 'currency', what),
  status: typeof o.status === 'string' ? o.status : 'unknown',
  reason: typeof o.reason === 'string' ? o.reason : null,
  createdAt: ms(o, 'created', what),
  customerId: idOf(o.charge?.customer),
  paidAt: msOrNull(typeof o.charge === 'object' ? o.charge : null, 'created'),
});
export const refundRow = (o: Obj): RefundRow => recordOf(o, 'a refund');
export const disputeRow = (o: Obj): DisputeRow => ({
  ...recordOf(o, 'a dispute'),
  dueBy: msOrNull(o.evidence_details, 'due_by'),
});

/** Statuses after which Stripe changes nothing without an entry in the ledger. */
export const SETTLED = {
  refunds: ['succeeded', 'failed', 'canceled'],
  disputes: ['won', 'lost', 'warning_closed', 'prevented'],
} as const;
