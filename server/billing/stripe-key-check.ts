/**
 * What a restricted key may do, as far as Stripe lets anyone find out.
 *
 * No request makes a key describe itself, so each permission is tried with a GET that asks
 * for one object at most. A 403 that speaks of permissions proves that Read is missing, an
 * answer proves that it is there. Write includes Read, so a forbidden permission that
 * cannot read cannot write either, which is how "cannot move money out" is shown.
 *
 * The reverse is out of reach: where a key has to read, nothing harmless tells Write from
 * Read. That is the case for refunds on the Hub key (they share a permission with charges)
 * and for the levels the keys need, so the person confirms those ({@link ConnectStripeInput}).
 *
 * Nothing here ever sends anything but a GET.
 */
import {
  STRIPE_KEY_LABELS,
  STRIPE_KEY_NAMES,
  type StripeKeyName,
  type StripeMode,
} from '../../shared/utils/billingConnection.js';
import {
  askStripe,
  stripeErrorOf,
  type StripeParams,
  type StripeResponse,
} from './stripe-client.js';

interface Probe {
  /** As the Stripe Dashboard calls it. */
  permission: string;
  path: string;
  /** The endpoint takes no `limit`. */
  single?: true;
  /** What the endpoint does not answer without: the ID of something that does not exist. */
  params?: StripeParams;
  /**
   * Belongs to a product most accounts do not have. {@link PRODUCT_UNAVAILABLE} then says
   * that the account cannot do it at all.
   */
  optional?: true;
}

const NEEDED: Record<StripeKeyName, readonly Probe[]> = {
  hub: [
    { permission: 'Products', path: '/v1/products' },
    { permission: 'Prices', path: '/v1/prices' },
    { permission: 'Subscriptions', path: '/v1/subscriptions' },
    { permission: 'Customers', path: '/v1/customers' },
    { permission: 'Charges and Refunds', path: '/v1/refunds' },
    { permission: 'Payment Disputes', path: '/v1/disputes' },
    { permission: 'Balance', path: '/v1/balance', single: true },
  ],
  app: [
    { permission: 'Checkout Sessions', path: '/v1/checkout/sessions' },
    { permission: 'Customer Portal', path: '/v1/billing_portal/configurations' },
    { permission: 'Subscriptions', path: '/v1/subscriptions' },
    { permission: 'Customers', path: '/v1/customers' },
  ],
};

/**
 * Treasury gives each kind of transfer a permission of its own, apart from the one for its
 * financial accounts. Their lists need an account. This one does not exist, so a key with
 * the permission is told that it is missing, and one without is denied. Any other error
 * counts as no answer.
 */
const treasury = (permission: string, kind: string): Probe => ({
  ...{ permission: `Treasury ${permission}`, path: `/v1/treasury/${kind}`, optional: true },
  params: { financial_account: 'fa_agenthubpermissioncheck' },
});

/**
 * Each permission of "money movement", "card issuing" and "account control", which Stripe
 * lists as elevated risk, that can move money or what it moves to and has something to
 * read, and credit notes and application fees, which can refund. Every one is asked about
 * by itself: at Stripe none of them includes another.
 */
const MOVES_MONEY: readonly Probe[] = [
  { permission: 'Payouts', path: '/v1/payouts' },
  { permission: 'Transfers', path: '/v1/transfers' },
  { permission: 'Top-ups', path: '/v1/topups', optional: true },
  { permission: 'Balance Transfers', path: '/v1/balance_transfers', optional: true },
  { permission: 'Balance Settings', path: '/v1/balance_settings', single: true, optional: true },
  { permission: 'Payout Methods', path: '/v2/money_management/payout_methods', optional: true },
  {
    permission: 'Outbound Payments',
    path: '/v2/money_management/outbound_payments',
    optional: true,
  },
  {
    permission: 'Outbound Transfers',
    path: '/v2/money_management/outbound_transfers',
    optional: true,
  },
  { permission: 'Payout Intents', path: '/v2/money_management/payout_intents', optional: true },
  {
    permission: 'Financial Accounts',
    path: '/v2/money_management/financial_accounts',
    optional: true,
  },
  {
    permission: 'Inbound Transfers',
    path: '/v2/money_management/inbound_transfers',
    optional: true,
  },
  { permission: 'Received Debits', path: '/v2/money_management/received_debits', optional: true },
  {
    permission: 'Financial Addresses',
    path: '/v2/money_management/financial_addresses',
    optional: true,
  },
  {
    permission: 'Treasury Financial Accounts',
    path: '/v1/treasury/financial_accounts',
    optional: true,
  },
  treasury('Outbound Payments', 'outbound_payments'),
  treasury('Outbound Transfers', 'outbound_transfers'),
  treasury('Inbound Transfers', 'inbound_transfers'),
  treasury('Credit Reversals', 'credit_reversals'),
  treasury('Debit Reversals', 'debit_reversals'),
  { permission: 'Issuing Cards', path: '/v1/issuing/cards', optional: true },
  {
    permission: 'Issuing Funding Obligations',
    path: '/v1/issuing/funding_obligations',
    optional: true,
  },
  {
    permission: 'Issuing Credit Repayments',
    path: '/v1/issuing/credit_repayments',
    optional: true,
  },
  { permission: 'Application Fees', path: '/v1/application_fees', optional: true },
  { permission: 'Accounts', path: '/v1/accounts', optional: true },
  { permission: 'Credit Notes', path: '/v1/credit_notes' },
  { permission: 'Webhook Endpoints', path: '/v1/webhook_endpoints' },
];

const FORBIDDEN: Record<StripeKeyName, readonly Probe[]> = {
  hub: MOVES_MONEY,
  app: [
    ...MOVES_MONEY,
    // Without Read there is no Write, so this proves that the app cannot refund.
    { permission: 'Charges and Refunds', path: '/v1/refunds' },
    { permission: 'Payment Disputes', path: '/v1/disputes' },
    { permission: 'Balance', path: '/v1/balance', single: true },
    // Not Products: at Stripe, Checkout Sessions includes Read on them, so every app key
    // that can start a checkout answers that question with yes.
    { permission: 'Prices', path: '/v1/prices' },
  ],
};

export type KeyProblem =
  | { key: StripeKeyName; what: 'refused' }
  | { key: StripeKeyName; what: 'missing' | 'forbidden'; permission: string }
  /** Stripe refused a write the Hub made. No read request can show that it was put right. */
  | { key: StripeKeyName; what: 'read_only'; permission: string };

export interface KeyCheck {
  /** `unknown`: Stripe gave no answer to go by. Nothing is known to be wrong. */
  result: 'working' | 'broken' | 'unknown';
  problems: KeyProblem[];
  /** Why there is no answer, or none to some of the questions. */
  detail: string | null;
  /** The permissions of each key that Stripe answered yes or no to. */
  answered: Record<StripeKeyName, string[]>;
  /** The account Stripe said each key belongs to. */
  accounts: Record<StripeKeyName, string | null>;
  /** The newest checkout, which says whether Managed Payments was used for it. */
  newestCheckout: { managed: boolean; at: number } | null;
}

/** Stripe's keys by what they start with. */
const KEY = /^(sk_org|sk|rk|pk)_(live|test)_[A-Za-z0-9_]{6,}$/;

/** Why a pasted key cannot be used in this place, without asking Stripe. */
export function wrongKey(name: StripeKeyName, mode: StripeMode, key: string): string | null {
  const label = STRIPE_KEY_LABELS[name];
  const match = KEY.exec(key);
  if (!match) return `The ${label} is not a Stripe API key. It has to start with rk_.`;
  const [, kind, where] = match;
  if (kind === 'pk') {
    return `The ${label} is a publishable key. Paste a restricted key, which starts with rk_.`;
  }
  if (kind !== 'rk') {
    return `The ${label} is a secret key that is not restricted, so it could do anything in the account. Paste a restricted key, which starts with rk_.`;
  }
  if (mode === 'live' && where === 'test') {
    return `The ${label} is a sandbox key. The live account needs a live key, which starts with rk_live_.`;
  }
  if (mode === 'sandbox' && where === 'live') {
    return `The ${label} is a live key. The sandbox needs a key made in the sandbox, which starts with rk_test_.`;
  }
  return null;
}

type Outcome = 'allowed' | 'denied' | 'refused' | 'unavailable' | 'silent';

/**
 * "Your account is missing the active capabilities required to access this endpoint", in
 * Stripe's list of error codes. Any other 400 or 404 can also be a fault of the request or
 * a path Stripe changed, so it tells nothing about the key.
 */
const PRODUCT_UNAVAILABLE = 'capability_not_active';

function outcomeOf({ status, body }: StripeResponse): Outcome {
  if (status >= 200 && status < 300) return 'allowed';
  if (status === 401) return 'refused';
  if (status === 403) {
    // Stripe also answers 403 for an address its access policy blocks, for one.
    return /permission/i.test(stripeErrorOf(body).message) ? 'denied' : 'silent';
  }
  return stripeErrorOf(body).code === PRODUCT_UNAVAILABLE ? 'unavailable' : 'silent';
}

const accountIn = (body: unknown): string | null =>
  /\bon account\W{0,3}(acct_[A-Za-z0-9]+)/.exec(stripeErrorOf(body).message)?.[1] ?? null;

function newestCheckoutIn(body: unknown): KeyCheck['newestCheckout'] {
  const session = (body as { data?: Array<Record<string, any>> } | null)?.data?.[0];
  const managed = session?.managed_payments?.enabled;
  return typeof managed === 'boolean' && typeof session?.created === 'number'
    ? { managed, at: session.created * 1000 }
    : null;
}

interface OneKey {
  problems: KeyProblem[];
  silent: string | null;
  answered: string[];
  account: string | null;
  newestCheckout: KeyCheck['newestCheckout'];
}

async function checkKey(name: StripeKeyName, key: string): Promise<OneKey> {
  const found: OneKey = {
    ...{ problems: [], silent: null, answered: [] },
    ...{ account: null, newestCheckout: null },
  };
  const probes = [
    ...NEEDED[name].map((p) => ({ ...p, needed: true })),
    ...FORBIDDEN[name].map((p) => ({ ...p, needed: false })),
  ];
  for (const { permission, path, single, params: more, optional, needed } of probes) {
    let res: StripeResponse;
    try {
      const params = { ...(single ? {} : { limit: 1 }), ...more };
      res = await askStripe({ key, method: 'GET', path, params });
    } catch {
      found.silent = 'Stripe could not be reached.';
      // The others would wait for their timeout as well.
      break;
    }
    found.account ??= accountIn(res.body);
    const looked = more && stripeErrorOf(res.body).code === 'resource_missing';
    const outcome = looked ? 'allowed' : outcomeOf(res);
    if (outcome === 'refused') {
      found.problems.push({ key: name, what: 'refused' });
      break;
    }
    if (outcome === 'allowed' || outcome === 'denied') found.answered.push(permission);
    if (outcome === 'silent' || (outcome === 'unavailable' && !optional)) {
      found.silent ??= `Stripe answered ${res.status} when asked about ${permission}.${
        needed ? '' : ` Make sure that the ${STRIPE_KEY_LABELS[name]} has None there.`
      }`;
    } else if (needed && outcome === 'denied') {
      found.problems.push({ key: name, what: 'missing', permission });
    } else if (!needed && outcome === 'allowed') {
      found.problems.push({ key: name, what: 'forbidden', permission });
    }
    if (path === '/v1/checkout/sessions' && outcome === 'allowed') {
      found.newestCheckout = newestCheckoutIn(res.body);
    }
  }
  return found;
}

/** Try both keys. Never throws, and what it returns holds no part of a key. */
export async function checkKeys(keys: Record<StripeKeyName, string>): Promise<KeyCheck> {
  const [hub, app] = await Promise.all(STRIPE_KEY_NAMES.map((name) => checkKey(name, keys[name])));
  const problems = [...hub!.problems, ...app!.problems];
  const silent = hub!.silent ?? app!.silent;
  return {
    // What was seen stands, also when another question got no answer.
    result: problems.length ? 'broken' : silent ? 'unknown' : 'working',
    problems,
    detail: silent,
    answered: { hub: hub!.answered, app: app!.answered },
    accounts: { hub: hub!.account, app: app!.account },
    newestCheckout: app!.newestCheckout,
  };
}

/**
 * What is wrong after a check, given what was wrong before. A fault ends only when Stripe
 * answered the question it came from: one that got no answer this time still stands.
 */
export function problemsAfter(before: readonly KeyProblem[], check: KeyCheck): KeyProblem[] {
  const id = (p: KeyProblem) => JSON.stringify([p.key, p.what, 'permission' in p && p.permission]);
  const found = new Set(check.problems.map(id));
  const stands = (p: KeyProblem): boolean => {
    if (found.has(id(p))) return false;
    const answered = check.answered[p.key];
    if (p.what === 'refused') return answered.length === 0;
    return p.what === 'read_only' || !answered.includes(p.permission);
  };
  return [...check.problems, ...before.filter(stands)];
}

export function problemText({ key, ...p }: KeyProblem): string {
  const label = STRIPE_KEY_LABELS[key];
  switch (p.what) {
    case 'refused':
      return `Stripe does not accept the ${label}. It was deleted, has expired or was not copied in full.`;
    case 'missing':
      return `The ${label} does not have the permission "${p.permission}", which it needs.`;
    case 'read_only':
      return `Stripe refused a change, because the ${label} does not have Write on "${p.permission}". Set it in Stripe and enter the keys again.`;
    case 'forbidden':
      return `The ${label} has the permission "${p.permission}", which it must not have.`;
  }
}
