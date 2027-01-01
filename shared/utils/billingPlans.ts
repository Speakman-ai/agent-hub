/**
 * Plans and prices of a self-running project's app: what `GET` and `PUT
 * /api/projects/:projectId/billing/plans` send, the rules the server enforces, and the
 * words web, mobile, the evidence log and the report use for them.
 *
 * Prices are whole numbers in the smallest unit of their currency inside the Hub and in
 * what the app gets, as at Stripe. In the API they are written as people do: 20 or 9.99.
 */
import type { StripeMode } from './billingConnection.js';

export const PLAN_BILLINGS = ['free', 'month', 'year', 'once'] as const;
export type PlanBilling = (typeof PLAN_BILLINGS)[number];
/** Known by name only to say why they are refused. */
export const REFUSED_BILLINGS = ['usage', 'invoice'] as const;
export type RefusedBilling = (typeof REFUSED_BILLINGS)[number];

export const PLAN_BILLING_LABELS: Record<PlanBilling | RefusedBilling, string> = {
  free: 'Free',
  month: 'Every month',
  year: 'Every year',
  once: 'Once',
  usage: 'By usage',
  invoice: 'By invoice',
};

export const BILLING_REFUSALS: Record<RefusedBilling, string> = {
  usage:
    'Usage-based prices are not possible: Stripe Managed Payments does not support them. Use a flat monthly or yearly price, or a one-time purchase.',
  invoice:
    'Invoices are not possible: Stripe Managed Payments does not support one-off invoices. Use a flat monthly or yearly price, or a one-time purchase.',
};

/**
 * Tax codes for software that Managed Payments takes
 * (https://docs.stripe.com/payments/managed-payments/eligibility, read 2027-01-01).
 */
export const PLAN_TAX_CODES = {
  txcd_10103001: 'Software as a service (SaaS), business use',
  txcd_10103000: 'Software as a service (SaaS), personal use',
  txcd_10103101: 'SaaS with an electronic download, business use',
  txcd_10103100: 'SaaS with an electronic download, personal use',
  txcd_10105002: 'AI as a service, cloud based, business use',
  txcd_10105001: 'AI as a service, cloud based, personal use',
  txcd_10105004: 'AI as a service, cloud based and downloaded, business use',
  txcd_10105003: 'AI as a service, cloud based and downloaded, personal use',
  txcd_10202003: 'Downloadable software, business use',
  txcd_10202000: 'Downloadable software, personal use',
  txcd_10202001: 'Downloadable software, not for recreation, personal use',
  txcd_10102000: 'Platform as a service (PaaS), business use',
  txcd_10102001: 'Platform as a service (PaaS), personal use',
  txcd_10101000: 'Infrastructure as a service (IaaS), business use',
  txcd_10010001: 'Infrastructure as a service (IaaS), personal use',
} as const;
export type PlanTaxCode = keyof typeof PLAN_TAX_CODES;
export const PLAN_TAX_CODE_IDS = Object.keys(PLAN_TAX_CODES) as [PlanTaxCode, ...PlanTaxCode[]];
export const DEFAULT_TAX_CODE: PlanTaxCode = 'txcd_10103001';

/**
 * Digits after the point, and the smallest charge Stripe takes in the smallest unit
 * (https://docs.stripe.com/currencies, read 2027-01-01).
 */
export const PLAN_CURRENCIES = {
  usd: { digits: 2, least: 50 },
  eur: { digits: 2, least: 50 },
  gbp: { digits: 2, least: 30 },
  aud: { digits: 2, least: 50 },
  cad: { digits: 2, least: 50 },
  chf: { digits: 2, least: 50 },
  czk: { digits: 2, least: 1500 },
  dkk: { digits: 2, least: 250 },
  hkd: { digits: 2, least: 400 },
  jpy: { digits: 0, least: 50 },
  nok: { digits: 2, least: 300 },
  nzd: { digits: 2, least: 50 },
  pln: { digits: 2, least: 200 },
  sek: { digits: 2, least: 300 },
  sgd: { digits: 2, least: 50 },
} as const;
export type PlanCurrency = keyof typeof PLAN_CURRENCIES;
export const PLAN_CURRENCY_IDS = Object.keys(PLAN_CURRENCIES) as [PlanCurrency, ...PlanCurrency[]];
/** The most digits every card takes. */
const MOST = 99_999_999;

/** Stripe's longest trial. */
export const MAX_TRIAL_DAYS = 730;
export const DEFAULT_CHANGE_EVERY_DAYS = 30;
export const PLAN_NAME_MAX = 80;
export const PLAN_REASON_MAX = 1000;

/** What the owner allows. Null: no limit for a person, and no change by an agent alone. */
export interface PlanLimits {
  lowest: number | null;
  highest: number | null;
  /** The largest change in one step. */
  step: number | null;
  /** Days between two price changes. */
  everyDays: number;
}

/** Everything a person decides about a plan. Amounts in the smallest unit. */
export interface PlanValues extends PlanLimits {
  name: string;
  billing: PlanBilling;
  amount: number;
  currency: PlanCurrency;
  trialDays: number;
  /** Null for a free plan, which is not in Stripe. */
  taxCode: PlanTaxCode | null;
}

export const PLAN_CHANGE_KINDS = [
  'create',
  'price',
  'details',
  'limits',
  'archive',
  'move_subscribers',
] as const;
export type PlanChangeKind = (typeof PLAN_CHANGE_KINDS)[number];

export const PLAN_CHANGE_STATES = [
  'waiting',
  'pending',
  'allowed',
  'applied',
  'denied',
  'failed',
  'withdrawn',
] as const;
export type PlanChangeState = (typeof PLAN_CHANGE_STATES)[number];

// Money

/** In the smallest unit, or null for what this currency cannot hold. */
export function toAmount(price: number, currency: PlanCurrency): number | null {
  const exact = price * 10 ** PLAN_CURRENCIES[currency].digits;
  const amount = Math.round(exact);
  return Number.isFinite(exact) && Math.abs(exact - amount) < 1e-6 && amount >= 0 && amount <= MOST
    ? amount
    : null;
}
export const fromAmount = (amount: number, currency: PlanCurrency): number =>
  amount / 10 ** PLAN_CURRENCIES[currency].digits;

/** "20 USD", "9.90 USD". */
export function priceText(amount: number, currency: PlanCurrency): string {
  const value = fromAmount(amount, currency);
  const text = Number.isInteger(value)
    ? String(value)
    : value.toFixed(PLAN_CURRENCIES[currency].digits);
  return `${text} ${currency.toUpperCase()}`;
}

const PER: Record<PlanBilling, string> = {
  free: '',
  month: ' per month',
  year: ' per year',
  once: ' once',
};
type Priced = Pick<PlanValues, 'amount' | 'currency' | 'billing'>;
export const planPriceText = ({ amount, currency, billing }: Priced): string =>
  billing === 'free' ? 'Free' : `${priceText(amount, currency)}${PER[billing]}`;

export const trialText = (days: number): string =>
  days === 0 ? 'No free trial' : `${days} day free trial`;

const days = (n: number): string => (n === 1 ? '1 day' : `${n} days`);

export function limitsText(v: PlanLimits & Pick<PlanValues, 'currency'>): string {
  const money = (n: number | null) => (n === null ? 'not set' : priceText(n, v.currency));
  return `Lowest ${money(v.lowest)}, highest ${money(v.highest)}, largest change in one step ${money(v.step)}, ${
    v.everyDays === 0
      ? 'changes at any time'
      : `at most one price change every ${days(v.everyDays)}`
  }`;
}

// Rules

/** Why these values cannot be a plan, or null. */
export function planProblem(v: PlanValues): string | null {
  if (!v.name.trim()) return 'The plan needs a name.';
  if (v.billing === 'free') {
    if (v.amount !== 0) return 'A free plan has no price.';
    return v.trialDays === 0 ? null : 'A free plan has no trial.';
  }
  if (!v.taxCode) return 'A paid plan needs a tax code.';
  const least = PLAN_CURRENCIES[v.currency].least;
  if (v.amount < least) {
    return `The price is too low: Stripe takes at least ${priceText(least, v.currency)}. For nothing at all, make it a free plan.`;
  }
  if (v.billing === 'once' && v.trialDays > 0) return 'A one-time purchase has no free trial.';
  if (v.lowest !== null && v.highest !== null && v.lowest > v.highest) {
    return 'The lowest price is above the highest.';
  }
  return null;
}

/**
 * Which of the owner's limits a new price breaks, in words. `before` is null for a new
 * plan. Limits are those of `after`, which only a person can have changed.
 */
export function limitProblems(
  before: (Priced & { priceChangedAt: number | null }) | null,
  after: PlanValues,
  now: number,
): string[] {
  const { amount, currency, lowest, highest, step, everyDays } = after;
  const text = (n: number) => priceText(n, currency);
  const problems: string[] = [];
  if (lowest !== null && amount < lowest) {
    problems.push(`${text(amount)} is below the lowest price of ${text(lowest)}.`);
  }
  if (highest !== null && amount > highest) {
    problems.push(`${text(amount)} is above the highest price of ${text(highest)}.`);
  }
  if (!before || !samePriceTerms(before, after)) {
    // Another currency or billing period has no step to compare.
    if (!before || before.priceChangedAt === null) return problems;
  } else if (step !== null && Math.abs(amount - before.amount) > step) {
    problems.push(
      `The change of ${text(Math.abs(amount - before.amount))} is larger than the largest step of ${text(step)}.`,
    );
  }
  const from = nextPriceChangeAt(before.priceChangedAt, everyDays);
  if (from !== null && from > now) {
    problems.push(
      `The price changed less than ${days(everyDays)} ago. The next change is possible from ${utcTime(from)}.`,
    );
  }
  return problems;
}

const samePriceTerms = (a: Priced, b: Priced): boolean =>
  a.currency === b.currency && a.billing === b.billing;

export const nextPriceChangeAt = (changedAt: number | null, everyDays: number): number | null =>
  changedAt === null || everyDays === 0 ? null : changedAt + everyDays * 86_400_000;

/** An agent changes prices alone only between limits a person has set. */
export const limitsAreSet = (v: PlanLimits): boolean =>
  v.lowest !== null && v.highest !== null && v.step !== null;

const utcTime = (at: number): string =>
  `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// The API

/** Prices as people write them. */
export interface PlanInput {
  name?: string;
  billing?: PlanBilling | RefusedBilling;
  price?: number;
  currency?: PlanCurrency;
  trialDays?: number;
  taxCode?: PlanTaxCode;
  limits?: {
    lowest?: number | null;
    highest?: number | null;
    step?: number | null;
    everyDays?: number;
  };
}

export type PlanCommand =
  | { action: 'save'; planId?: string; plan: PlanInput; reason?: string }
  | { action: 'archive'; planId: string; reason?: string }
  | { action: 'move_subscribers'; planId: string; reason?: string }
  /** Take back a change that is not applied yet. */
  | { action: 'withdraw'; changeId: string };

/** `off`: that account is not connected. `none`: a free plan, which needs none. */
export type PlanStripeState = 'applied' | 'pending' | 'problem' | 'off' | 'none';

export interface PlanWire {
  id: string;
  /** What the app's code knows it by. It never changes. */
  key: string;
  values: PlanValues;
  stripe: Record<
    StripeMode,
    { state: PlanStripeState; priceId: string | null; detail: string | null }
  >;
  /** What the running app shows and sells. Null while it does not have the plan. */
  inApp: Pick<PlanValues, 'amount' | 'currency' | 'billing'> | null;
  /** Earlier live prices people may still pay. `subscribers` is null while not counted. */
  earlier: Array<Priced & { priceId: string; subscribers: number | null }>;
  /** ISO time before which the price may not change again. */
  nextChangeAt: string | null;
}

export interface PlanChangeWire {
  id: string;
  planId: string;
  kind: PlanChangeKind;
  state: PlanChangeState;
  /** What changes, in words. */
  text: string;
  reason: string | null;
  by: string;
  allowedBy: string | null;
  /** Why it waits, failed or was denied. */
  detail: string | null;
  createdAt: string;
  appliedAt: string | null;
  /** When the running app first had it. */
  liveAt: string | null;
  /** A later change reached the app in its place. */
  superseded: boolean;
  /** Of a Stripe account the project no longer has. */
  previousAccount: boolean;
}

/**
 * `none`: no app is live. `unread`: it takes no plans from the Hub. `behind`: it gets the
 * newest ones with its next deploy.
 */
export type PlanAppState = 'none' | 'unread' | 'behind' | 'current';

export interface BillingPlansResponse {
  plans: PlanWire[];
  /** Newest first. */
  changes: PlanChangeWire[];
  app: PlanAppState;
  /** Where a change has to go through before it counts. Null while nothing is connected. */
  mode: StripeMode | null;
  canChange: boolean;
}

// What the app gets

export const BILLING_PLANS_ENV = 'BILLING_PLANS';

export interface AppPlan {
  key: string;
  name: string;
  billing: PlanBilling;
  /** In the smallest unit of `currency`. */
  amount: number;
  currency: PlanCurrency;
  trialDays: number;
  productId: string | null;
  /** Null: show the plan and offer no checkout. */
  priceId: string | null;
}
export interface AppPlans {
  mode: StripeMode;
  plans: AppPlan[];
}

// Words

const quoted = (name: string): string => `"${name}"`;

/** What a change does, for the page, the evidence log, the report and a request. */
export function planChangeText(
  kind: PlanChangeKind,
  before: PlanValues | null,
  after: PlanValues,
): string {
  const name = quoted((before ?? after).name);
  switch (kind) {
    case 'create':
      return `New plan ${name}: ${planPriceText(after)}, ${trialText(after.trialDays).toLowerCase()}`;
    case 'archive':
      return `Take ${name} (${planPriceText(after)}) off sale`;
    case 'move_subscribers':
      return `Move existing subscribers of ${name} to ${planPriceText(after)}`;
    default:
      return `${name}: ${planDifferences(before!, after).join('; ')}`;
  }
}

export function planDifferences(before: PlanValues, after: PlanValues): string[] {
  const out: string[] = [];
  const add = (label: string, from: string, to: string) => {
    if (from !== to) out.push(`${label} ${from} to ${to}`);
  };
  add('price', planPriceText(before), planPriceText(after));
  add('name', quoted(before.name), quoted(after.name));
  add('trial', days(before.trialDays), days(after.trialDays));
  const tax = (v: PlanValues) => (v.taxCode ? PLAN_TAX_CODES[v.taxCode] : 'none');
  add('tax code', tax(before), tax(after));
  const limits = [limitsText(before), limitsText(after)] as const;
  if (limits[0] !== limits[1]) out.push(`limits now: ${limits[1]}`);
  return out;
}

export const PLAN_CHANGE_STATE_LABELS: Record<PlanChangeState, string> = {
  waiting: 'Waits for a person',
  pending: 'Pending in Stripe',
  allowed: 'Allowed, to be done in Stripe',
  applied: 'Applied',
  denied: 'Denied',
  failed: 'Not applied',
  withdrawn: 'Withdrawn',
};

export const PLANS_COPY = {
  title: 'Plans',
  intro:
    'What the app sells. Agent Hub creates each plan in Stripe, and the app gets the list with its next deploy. Stripe adds sales tax on top unless your Stripe tax settings say otherwise.',
  loading: 'Loading plans...',
  loadFailed: 'The plans could not be loaded.',
  retry: 'Try again',
  none: 'There is no plan yet.',
  noAccount: 'Connect a Stripe account to add a paid plan. A free plan needs none.',
  sandboxOnly:
    'Only the sandbox is connected, so plans exist in test environments only. Agent Hub creates them in the live account once you connect it.',
  newSubscribers:
    'A new price applies to new subscribers. People who already subscribed keep the price they have.',
  add: 'Add plan',
  edit: 'Change',
  archive: 'Take off sale',
  archiveTitle: 'Take this plan off sale?',
  archiveText:
    'New customers can no longer choose it once the app is deployed again. People who already subscribed keep it and go on paying. It cannot be put back; you would add a new plan.',
  save: 'Save',
  saving: 'Saving...',
  cancel: 'Cancel',
  withdraw: 'Withdraw',
  name: 'Name',
  billing: 'Charged',
  price: 'Price',
  currency: 'Currency',
  trialDays: 'Free trial in days',
  taxCode: 'Tax code',
  reason: 'Reason (optional)',
  limits: 'Limits for price changes',
  limitsHint:
    'The product owner changes the price by itself only inside these limits, and only once the lowest price, the highest price and the largest step are set. Anything else it asks you. Your own changes have to keep to them as well, so change a limit here first when you want to go past it.',
  lowest: 'Lowest price',
  highest: 'Highest price',
  step: 'Largest change in one step',
  everyDays: 'Days between two price changes',
  changes: 'Changes',
  notANumber: 'Enter prices as numbers, such as 20 or 9.99, and days as whole numbers.',
} as const;

export const STRIPE_STATE_TEXT: Record<PlanStripeState, string> = {
  applied: 'created in Stripe',
  pending: 'not in Stripe yet',
  problem: 'not in Stripe',
  off: 'not connected',
  none: 'needs no price in Stripe',
};

const MODES: Record<StripeMode, string> = { live: 'Live', sandbox: 'Sandbox' };
export const planStripeText = (plan: PlanWire, mode: StripeMode): string => {
  const { state, detail } = plan.stripe[mode];
  return `${MODES[mode]}: ${STRIPE_STATE_TEXT[state]}.${detail ? ` ${detail}` : ''}`;
};

/** Whether the running app sells the plan as it stands here. */
export function planInAppText(plan: PlanWire, app: PlanAppState): string {
  if (app === 'none') return 'App: no version of the app is live yet.';
  if (app === 'unread') {
    return `App: the running version does not read ${BILLING_PLANS_ENV}, so it does not know this plan.`;
  }
  if (!plan.inApp) return 'App: not in the running version. It comes with the next deploy.';
  const now = planPriceText(plan.values);
  const shown = planPriceText(plan.inApp);
  if (shown !== now) return `App: still sells it for ${shown}, until its next deploy.`;
  return app === 'current'
    ? `App: live at ${shown}.`
    : `App: live at ${shown}. Other changes come with the next deploy.`;
}

export const earlierPriceText = (e: PlanWire['earlier'][number]): string =>
  e.subscribers === null
    ? `Existing subscribers at ${planPriceText(e)} keep that price. They are not counted yet.`
    : `${e.subscribers} existing ${e.subscribers === 1 ? 'subscriber keeps' : 'subscribers keep'} the earlier price of ${planPriceText(e)}.`;

export const PREVIOUS_ACCOUNT_NOTE = 'In a Stripe account that is no longer connected.';

export const changeNote = (c: PlanChangeWire): string =>
  [
    `By ${c.by}${c.allowedBy ? `, allowed by ${c.allowedBy}` : ''}, ${utcTime(Date.parse(c.createdAt))}.`,
    c.reason && `Reason: ${c.reason}`,
    c.detail,
    c.previousAccount && PREVIOUS_ACCOUNT_NOTE,
    c.superseded && 'Never live in the app: a later change took its place.',
    c.liveAt && `In the app since ${utcTime(Date.parse(c.liveAt))}.`,
  ]
    .filter(Boolean)
    .join(' ');

export const isOpenChange = (state: PlanChangeState): boolean =>
  state === 'waiting' || state === 'pending' || state === 'allowed';

// The form, the same on both clients

export interface PlanForm {
  name: string;
  billing: PlanBilling | RefusedBilling;
  price: string;
  currency: PlanCurrency;
  trialDays: string;
  taxCode: PlanTaxCode;
  lowest: string;
  highest: string;
  step: string;
  everyDays: string;
  reason: string;
}

export function planForm(values: PlanValues | null): PlanForm {
  const money = (n: number | null | undefined) =>
    values && n !== null && n !== undefined ? String(fromAmount(n, values.currency)) : '';
  return {
    name: values?.name ?? '',
    billing: values?.billing ?? 'month',
    price: values?.billing === 'free' ? '' : money(values?.amount),
    currency: values?.currency ?? 'usd',
    trialDays: String(values?.trialDays ?? 0),
    taxCode: values?.taxCode ?? DEFAULT_TAX_CODE,
    ...{ lowest: money(values?.lowest), highest: money(values?.highest) },
    step: money(values?.step),
    everyDays: String(values?.everyDays ?? DEFAULT_CHANGE_EVERY_DAYS),
    reason: '',
  };
}

/** What the form sends, or null when a field holds no number. */
export function planInputOf(form: PlanForm): PlanInput | null {
  const number = (text: string): number | null | undefined => {
    const t = text.trim().replace(',', '.');
    if (!t) return null;
    return /^\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
  };
  const common = { name: form.name.trim(), billing: form.billing };
  if (form.billing === 'free') return common;
  const price = number(form.price);
  const trialDays = number(form.trialDays) ?? 0;
  const everyDays = number(form.everyDays) ?? 0;
  const limits = {
    lowest: number(form.lowest),
    highest: number(form.highest),
    step: number(form.step),
    everyDays,
  };
  const wrong =
    Object.values(limits).includes(undefined) ||
    ![trialDays, everyDays].every(Number.isInteger) ||
    [form.trialDays, form.everyDays].some((t) => number(t) === undefined);
  // The server says why by usage and by invoice are refused, whatever the price.
  const refused = form.billing === 'usage' || form.billing === 'invoice';
  if (!refused && (wrong || typeof price !== 'number')) return null;
  return {
    ...common,
    ...(typeof price === 'number' && { price }),
    ...{ currency: form.currency, trialDays, taxCode: form.taxCode },
    ...(!wrong && { limits }),
  };
}

export const nextChangeText = (plan: PlanWire): string | null =>
  plan.nextChangeAt && `The price can change again from ${utcTime(Date.parse(plan.nextChangeAt))}.`;

/** What a plan shows, line by line. */
export function planLines(plan: PlanWire, app: PlanAppState): string[] {
  const { values: v } = plan;
  const free = v.billing === 'free';
  return [
    ...(free ? [] : [`${trialText(v.trialDays)}. Tax code: ${PLAN_TAX_CODES[v.taxCode!]}.`]),
    ...(free ? [] : [`${limitsText(v)}.`, planStripeText(plan, 'live')]),
    ...(free || plan.stripe.sandbox.state === 'off' ? [] : [planStripeText(plan, 'sandbox')]),
    planInAppText(plan, app),
    ...plan.earlier.map(earlierPriceText),
    ...(nextChangeText(plan) ? [nextChangeText(plan)!] : []),
  ];
}

/** Fields of the form for what is typed, in order. */
export const PLAN_FORM_FIELDS = [
  { field: 'price', label: PLANS_COPY.price, limit: false },
  { field: 'trialDays', label: PLANS_COPY.trialDays, limit: false },
  { field: 'lowest', label: PLANS_COPY.lowest, limit: true },
  { field: 'highest', label: PLANS_COPY.highest, limit: true },
  { field: 'step', label: PLANS_COPY.step, limit: true },
  { field: 'everyDays', label: PLANS_COPY.everyDays, limit: true },
] as const satisfies ReadonlyArray<{ field: keyof PlanForm; label: string; limit: boolean }>;

/** Which ways to charge the form offers: what a plan is cannot be changed later. */
export function billingChoices(plan: PlanWire | null): Array<PlanBilling | RefusedBilling> {
  if (!plan) return [...PLAN_BILLINGS, ...REFUSED_BILLINGS];
  const { billing } = plan.values;
  return billing === 'month' || billing === 'year' ? ['month', 'year'] : [billing];
}
