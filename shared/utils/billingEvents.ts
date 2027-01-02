/**
 * Refunds, disputes and failed renewals of the app of a self-running project, as
 * `GET /api/projects/:projectId/billing-events` gives them and as web, mobile, the report
 * and the notices word them. Nothing here names a buyer.
 */
import { moneyText } from './projectRevenue.js';

export const BILLING_EVENT_KINDS = ['refund', 'dispute', 'failed_renewal'] as const;
export type BillingEventKind = (typeof BILLING_EVENT_KINDS)[number];

export interface BillingEvent {
  /** Stripe's id of the refund or dispute, or of the invoice that was not paid. */
  id: string;
  kind: BillingEventKind;
  /** ISO time: when Stripe made it, or when the Hub first saw a renewal as unpaid. */
  at: string;
  /** In the smallest unit. Null for a renewal, whose invoice the Hub key cannot read. */
  amount: number | null;
  currency: string | null;
  /** Stripe's status, or `open`, `recovered` or `ended` for a renewal. */
  status: string;
  /** One of Stripe's codes. */
  reason: string | null;
  /** ISO time until which evidence can be added to a dispute. */
  dueBy: string | null;
  /** ISO time of the payment it is about. Null when Stripe did not say. */
  paidAt: string | null;
  /**
   * What the subscriptions it can be about are on now, as last read. Nothing stored says
   * what they were on when the buyer paid, so these must never be shown as that.
   */
  currentPlans: string[];
  /** The same of subscriptions that ended: what they were on last. */
  endedPlans: string[];
  /** Where a person looks at it in the Stripe Dashboard. */
  link: string;
}

export const BILLING_RATE_KINDS = ['dispute_rate', 'refund_rate'] as const;
export type BillingRateKind = (typeof BILLING_RATE_KINDS)[number];

export interface BillingRate {
  kind: BillingRateKind;
  /** In percent. Above it the owner is told and a card is filed. */
  level: number;
  /** In percent of the payments. Null while there is none, never zero for that. */
  percent: number | null;
  /** Why there is none, in a sentence. */
  problem: string | null;
  /** In the window. Null when Stripe was not read for it. */
  payments: number | null;
  count: number | null;
  above: boolean;
}

export interface BillingEventsWire {
  projectId: string;
  /** False: no live Stripe account, and everything below is empty. */
  connected: boolean;
  sharedAccount: boolean;
  readUntil: string | null;
  /** Why what is listed may be out of date or missing. */
  problem: string | null;
  /** Newest first, at most {@link BILLING_EVENTS_SHOWN}. */
  events: BillingEvent[];
  total: number;
  rates: BillingRate[];
  canChange: boolean;
}

export const BILLING_EVENTS_SHOWN = 100;

/** A rate counts what happened in so many days before now. */
export const RATE_WINDOW_DAYS = 90;
/** With fewer payments in the window there is no rate: one dispute would decide it. */
export const RATE_MIN_PAYMENTS: Record<BillingRateKind, number> = {
  dispute_rate: 200,
  refund_rate: 50,
};
/** In percent. `docs/deployment/billing-events.md` says where they come from. */
export const DEFAULT_RATE_LEVELS: Record<BillingRateKind, number> = {
  dispute_rate: 0.75,
  refund_rate: 10,
};
export const RATE_LEVEL_RANGE = { min: 0.1, max: 100 } as const;

export const RATE_LABELS: Record<BillingRateKind, string> = {
  dispute_rate: 'Dispute rate',
  refund_rate: 'Refund rate',
};

export const BILLING_EVENTS_COPY = {
  title: 'Billing events',
  hint: 'Refunds, disputes and failed renewals, newest first. Times are UTC.',
  none: 'Stripe has no refund, dispute or failed renewal for this account.',
  failed: 'The billing events could not be loaded.',
  retry: 'Try again',
  who: 'Stripe and you decide about these. Agents cannot refund, answer a dispute or write to a buyer.',
  open: 'Open in Stripe',
  rates: 'Dispute and refund rate',
  ratesHint: `Share of the payments of the last ${RATE_WINDOW_DAYS} days. Above its level you are told once, and the product owner plans the repair before new features.`,
  save: 'Save levels',
  shared:
    'Another project uses the same Stripe account. Stripe does not tell them apart, so these are of both.',
  /** Also on the Payments page. */
  escalations:
    "When a buyer's question needs your answer, Stripe sends it to your support email address and shows it in the Stripe Dashboard. Agent Hub cannot read these escalations and does not track them. Answer within 48 hours, or Stripe may refund the buyer without you.",
} as const;

/** "Current plan: Pro" and "Plan of the ended subscription: Basic", those there are. */
export const billingEventPlans = (e: Pick<BillingEvent, 'currentPlans' | 'endedPlans'>): string[] =>
  [
    { label: 'Current plan', plans: e.currentPlans },
    { label: 'Plan of the ended subscription', plans: e.endedPlans },
  ]
    .filter(({ plans }) => plans.length > 0)
    .map(({ label, plans }) => `${label}: ${plans.join(', ')}`);

const words = (code: string): string => code.replace(/_/g, ' ');

const EVENT_NAMES: Record<BillingEventKind, string> = {
  refund: 'Refund',
  dispute: 'Dispute',
  failed_renewal: 'Failed renewal',
};

/** Stripe asks for evidence, so the deadline still means something. */
export const disputeIsOpen = (status: string): boolean => /needs_response$/.test(status);
/** A question of the bank that took no money back. */
export const isInquiry = (status: string): boolean => status.startsWith('warning_');

/** "Dispute, $10.00" */
export function billingEventTitle(e: BillingEvent): string {
  const name =
    e.kind === 'dispute' && isInquiry(e.status) ? 'Dispute inquiry' : EVENT_NAMES[e.kind];
  return e.amount === null || e.currency === null
    ? name
    : `${name}, ${moneyText(e.amount, e.currency)}`;
}

const STATUS: Record<BillingEventKind, Record<string, string>> = {
  refund: {
    succeeded: 'Paid back',
    pending: 'On its way to the buyer',
    requires_action: 'Waits for the buyer',
    failed: 'Failed, so the money came back',
    canceled: 'Cancelled',
  },
  dispute: {
    needs_response: 'Open',
    under_review: 'Evidence is in, the bank decides',
    won: 'Won, the money came back',
    lost: 'Lost, the buyer keeps the money',
    prevented: 'Prevented before it became a dispute',
    warning_needs_response: 'The bank asks about the payment',
    warning_under_review: 'Answered, the bank looks at it',
    warning_closed: 'Closed without a dispute',
    appeal_needs_response: 'Open again after an appeal',
    appeal_under_review: 'Appeal under review',
  },
  failed_renewal: {
    open: 'Not paid yet. Stripe may try again',
    recovered: 'The subscription is active again',
    ended: 'The subscription ended',
  },
};
export const billingEventStatus = (e: Pick<BillingEvent, 'kind' | 'status'>): string =>
  STATUS[e.kind][e.status] ?? words(e.status);

/** "2027-01-08 10:00 UTC" */
export const utcText = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What is known about it, one part per line, in the order both clients show. */
export function billingEventLines(e: BillingEvent): string[] {
  const plans = billingEventPlans(e);
  return [
    `${utcText(e.at)}. ${billingEventStatus(e)}.`,
    ...(e.dueBy ? [`Evidence is due by ${utcText(e.dueBy)}.`] : []),
    ...(e.reason ? [`Reason: ${words(e.reason)}.`] : []),
    ...(e.paidAt ? [`Paid on ${e.paidAt.slice(0, 10)}.`] : []),
    ...plans.map((plan) => `${plan}.`),
    ...(plans.length > 0 && e.kind !== 'failed_renewal'
      ? ['The plan when paying is not known.']
      : []),
  ];
}

/** "1.25%" */
export const percentText = (percent: number): string => `${Number(percent.toFixed(2)).toString()}%`;

const COUNTED: Record<BillingRateKind, [one: string, more: string]> = {
  dispute_rate: ['dispute', 'disputes'],
  refund_rate: ['refunded payment', 'refunded payments'],
};
/** "3 disputes in 240 payments" */
export const rateCountText = ({ kind, count, payments }: BillingRate): string =>
  `${count} ${COUNTED[kind][count === 1 ? 0 : 1]} in ${payments} ${payments === 1 ? 'payment' : 'payments'}`;

export const rateValue = (r: BillingRate): string =>
  r.percent === null ? 'Not known' : percentText(r.percent);

export const rateHint = (r: BillingRate): string =>
  r.percent === null
    ? r.problem!
    : `${rateCountText(r)}. ${r.above ? 'Above' : 'Not above'} the level of ${percentText(r.level)}.`;

/** What was typed, or why it cannot be a level. */
export function parseRateLevel(text: string): { value: number } | { error: string } {
  const value = Number(text.trim().replace(/%$/, '').replace(',', '.'));
  const { min, max } = RATE_LEVEL_RANGE;
  return text.trim() && Number.isFinite(value) && value >= min && value <= max
    ? { value }
    : { error: `A level is a percentage from ${min} to ${max}.` };
}
