/**
 * The Stripe account of a self-running project: which permissions its two keys need, what
 * `GET /api/projects/:projectId/billing/connection` answers, and the words web, mobile and
 * the server use for it.
 */

export const STRIPE_MODES = ['live', 'sandbox'] as const;
export type StripeMode = (typeof STRIPE_MODES)[number];

export const STRIPE_KEY_NAMES = ['hub', 'app'] as const;
export type StripeKeyName = (typeof STRIPE_KEY_NAMES)[number];

export const STRIPE_KEY_LABELS: Record<StripeKeyName, string> = {
  hub: 'Hub key',
  app: 'App key',
};
export const STRIPE_MODE_LABELS: Record<StripeMode, string> = {
  live: 'Live account',
  sandbox: 'Sandbox',
};

/** What a person ticks for one key in the Stripe Dashboard. Everything else stays None. */
export interface StripePermissionRow {
  permission: string;
  level: 'Read' | 'Write';
  why: string;
}

export const STRIPE_KEY_PERMISSIONS: Record<StripeKeyName, readonly StripePermissionRow[]> = {
  hub: [
    { permission: 'Products', level: 'Write', why: 'creates the plans' },
    { permission: 'Prices', level: 'Write', why: 'creates and changes their prices' },
    { permission: 'Subscriptions', level: 'Read', why: 'counts subscribers' },
    { permission: 'Customers', level: 'Read', why: 'counts customers' },
    {
      permission: 'Charges and Refunds',
      level: 'Read',
      why: 'reads payments and refunds. Write could refund',
    },
    { permission: 'Payment Disputes', level: 'Read', why: 'reports disputes' },
    { permission: 'Balance', level: 'Read', why: 'reads revenue after fees' },
  ],
  app: [
    { permission: 'Checkout Sessions', level: 'Write', why: 'starts a checkout' },
    { permission: 'Customer Portal', level: 'Write', why: 'opens the portal of a subscriber' },
    { permission: 'Subscriptions', level: 'Read', why: 'knows who has paid' },
    { permission: 'Customers', level: 'Read', why: 'finds the subscriber' },
  ],
};

/** What each key has to write. Names are unique across both keys. */
export const STRIPE_WRITES: ReadonlyArray<{ key: StripeKeyName; permission: string }> =
  STRIPE_KEY_NAMES.flatMap((key) =>
    STRIPE_KEY_PERMISSIONS[key]
      .filter((p) => p.level === 'Write')
      .map(({ permission }) => ({ key, permission })),
  );

/** Where the app listens for Stripe's webhooks, below its public address. */
export const STRIPE_WEBHOOK_PATH = '/api/stripe/webhook';
export const STRIPE_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
] as const;

/** `unknown`: nobody confirmed it and Stripe showed nothing that says so. */
export type ManagedPaymentsState = 'active' | 'off' | 'unknown';

/**
 * What an app can report that Stripe refuses it. `checkout`: checkouts, without a reason.
 * The others: the app key has no Write on that permission.
 */
export const STRIPE_REFUSED = ['checkout', 'checkout_permission', 'portal_permission'] as const;
export type StripeRefused = (typeof STRIPE_REFUSED)[number];

/** Reported by the app and not confirmed by Stripe. What Stripe confirms is a problem. */
export interface StripeRefusalWire {
  what: StripeRefused;
  since: number;
  /** When the app last reported it. */
  lastAt: number;
}

export interface StripeConnectionWire {
  mode: StripeMode;
  accountId: string;
  /** Who said which account it is: Stripe, or the person, because Stripe did not say. */
  accountFrom: 'stripe' | 'person';
  hubKeyLast4: string;
  appKeyLast4: string;
  /** Whether a signing secret for webhooks is stored. */
  hasWebhookSecret: boolean;
  /** The last check that gave an answer. */
  state: 'working' | 'broken';
  /** What is wrong, for people. Empty while it works. */
  problems: string[];
  /** The last try, which may have given no answer. */
  lastCheck: { at: number; result: 'working' | 'broken' | 'unknown'; detail: string | null };
  managedPayments: {
    /** False for a sandbox that is meant to use ordinary Checkout. */
    expected: boolean;
    state: ManagedPaymentsState;
    /** What it rests on. Null while unknown. */
    from: 'stripe' | 'person' | null;
    at: number | null;
  };
  /** What the running app reports that Stripe refuses it. Empty for a sandbox. */
  refusals: StripeRefusalWire[];
  /**
   * Whether the running app was started with this app key. Only then is it known whether
   * Stripe refuses it. Null for a sandbox and while no app runs.
   */
  appHasKey: boolean | null;
  /**
   * Permissions no write has gone through with since these keys were entered. The checks
   * only read, so until then it is the word of the person that the key has Write.
   */
  unconfirmedWrites: Array<{ key: StripeKeyName; permission: string }>;
  connectedAt: number;
  /** Names of other projects that use the same account. */
  sharedWith: string[];
}

export interface BillingConnectionResponse {
  live: StripeConnectionWire | null;
  sandbox: StripeConnectionWire | null;
  /** The last change an agent asked for. */
  request: {
    mode: StripeMode;
    action: 'connect' | 'replace' | 'disconnect';
    askedBy: string;
    state: 'waiting' | 'allowed' | 'done' | 'denied' | 'failed';
    detail: string | null;
    createdAt: number;
  } | null;
  /** Where Stripe sends webhooks, or null while the app has no public address. */
  webhookUrl: string | null;
  canChange: boolean;
}

export interface ConnectStripeInput {
  hubKey: string;
  appKey: string;
  /** The person set the levels as listed, which Stripe does not let a key say. */
  levelsConfirmed: boolean;
  /** The person saw Managed Payments as active in the Dashboard. Needed for the live account. */
  managedPayments: boolean;
  webhookSecret?: string;
  /** Only when Stripe did not say which account the keys belong to. */
  accountId?: string;
  /** The `id` of every project the account may be shared with. */
  confirmSharedWith?: string[];
}

/** Body of a refused connect. `sharedWith` comes with `stripe_account_shared`. */
export interface ConnectRefusal {
  error: string;
  code: string;
  sharedWith?: Array<{ id: string; name: string }>;
}

export const STRIPE_ACCOUNT_SHARED = 'stripe_account_shared';
export const STRIPE_ACCOUNT_UNKNOWN = 'stripe_account_unknown';

export const BILLING_CONNECTION_POLL_MS = 60_000;

export const BILLING_COPY = {
  title: 'Payments',
  intro:
    'Connect one Stripe account so the app can charge people. Without one it launches free. You open the account and create the keys; agents never see them.',
  loading: 'Loading payments...',
  loadFailed: 'The payment settings could not be loaded.',
  retry: 'Try again',
  readOnly: 'Only an Admin or Owner can connect, replace or disconnect an account.',
  notConnected: 'Not connected',
  connected: 'Connected',
  broken: 'Key problem',
  managedOff: 'Managed Payments off',
  refused: 'Checkouts refused',
  appWithoutKey:
    'The running app was not started with this App key, or Agent Hub cannot tell. Until the app is deployed or started again, you are not told here when Stripe refuses a checkout or the customer portal.',
  managedPayments: 'Managed Payments',
  lastCheck: 'Last check',
  liveHint: 'Only the production app gets the live app key, and only when its host starts it.',
  sandboxHint:
    'Pull request and QA environments share this sandbox and get its app key. They never get a live key.',
  connect: 'Connect',
  replace: 'Replace keys',
  replaceHint:
    'Agent Hub uses the new Hub key at once. An app that is running keeps its old app key until its next deploy or restart, so delete the old key in Stripe only after that.',
  disconnect: 'Disconnect',
  check: 'Check now',
  cancel: 'Cancel',
  submit: 'Check and save',
  working: 'Checking the keys with Stripe...',
  hubKey: 'Hub key (starts with rk_)',
  appKey: 'App key (starts with rk_)',
  webhookSecret: 'Webhook signing secret (optional, starts with whsec_)',
  accountId: 'Account ID (starts with acct_)',
  accountIdHint: 'Stripe did not say which account the keys belong to. Copy its ID from Stripe.',
  levels:
    'I set exactly the levels listed for both keys. Charges and Refunds is Read on the Hub key. Stripe does not let Agent Hub see whether a permission is Read or Write.',
  managedLive:
    'Managed Payments is active on this account. I see it under Settings, Managed Payments.',
  managedSandbox:
    'Managed Payments is active in this sandbox. Leave it off and test environments use ordinary Stripe Checkout.',
  shareConfirm: 'Use the account for both',
  saveWebhook: 'Save signing secret',
  webhookStored: 'A webhook signing secret is stored.',
  webhookMissing: 'No webhook signing secret is stored yet.',
  permissions: 'Everything not listed stays None.',
} as const;

/** What the person does in Stripe, one line per step, for one mode. */
export function connectSteps(mode: StripeMode, webhookUrl: string | null): string[] {
  const first =
    mode === 'live'
      ? [
          'Open your Stripe account and finish its identity checks. Use one account for this project only.',
          'In the Stripe Dashboard open Settings, Managed Payments, accept the terms and turn it on.',
        ]
      : [
          'In the Stripe Dashboard open the account picker, choose Switch to sandbox, then Create sandbox. An account has at most five, and one is enough for this project. An API key cannot create it, so this step is yours.',
          'In the sandbox open Settings, Managed Payments and turn it on there too. It is separate from the live account.',
        ];
  const webhook =
    mode === 'live'
      ? [
          webhookUrl
            ? `Under Workbench, Webhooks, create an event destination for your account with the Snapshot payload, these events and the endpoint ${webhookUrl}: ${STRIPE_WEBHOOK_EVENTS.join(', ')}. Press Reveal secret and paste it below.`
            : 'Once the app has a web address, come back to add its webhook. The address is shown here then.',
        ]
      : [
          'Test environments have a new address each time, so they need no webhook. The signing secret can stay empty.',
        ];
  return [
    ...first,
    'Under Developers, API keys, create two restricted keys, each for your own integration, with custom permissions as listed below. Do not pick a template or full access.',
    ...webhook,
  ];
}

const at = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

const REFUSAL_TEXTS: Record<StripeRefused, string> = {
  checkout:
    'Stripe refuses live checkouts and does not say why. See whether Managed Payments is active in the Stripe Dashboard. If it is, the app asks for something Stripe does not take.',
  checkout_permission:
    'The App key does not have Write on "Checkout Sessions", so nobody can pay. Set it in the Stripe Dashboard.',
  portal_permission:
    'The App key does not have Write on "Customer Portal", so subscribers cannot open it. Set it in the Stripe Dashboard and enter the keys again here.',
};

/** What the app reports, in full sentences. */
export const refusalNote = ({ what, lastAt }: StripeRefusalWire): string =>
  `${REFUSAL_TEXTS[what]} Reported by the app, last at ${at(lastAt)} UTC, and not confirmed by Stripe.`;

export function managedPaymentsNote(
  { expected, state, from, at: when }: StripeConnectionWire['managedPayments'],
  refusals: readonly StripeRefusalWire[] = [],
): string {
  const refused = refusals.find((r) => r.what === 'checkout');
  if (refused && state !== 'off') {
    const before =
      state === 'active' && when !== null ? ` It was active on ${at(when).slice(0, 10)}.` : '';
    return `Not certain. Stripe has refused live checkouts since ${at(refused.since)} UTC, which can mean that it is not active.${before}`;
  }
  const day = when === null ? '' : ` ${at(when).slice(0, 10)}`;
  if (state === 'active') {
    return from === 'stripe'
      ? `Active. Used by a checkout on${day}.`
      : `Active. You confirmed it on${day}; Stripe does not report it to API keys.`;
  }
  if (state === 'off') {
    return expected
      ? `Not active. The newest checkout, seen on${day}, was made without it.`
      : 'Not active. Checkouts here are ordinary Stripe Checkout.';
  }
  return 'Not known. Stripe does not report it to API keys.';
}

/** The badge of one mode. A sandbox may do without Managed Payments on purpose. */
export function connectionBadge(c: StripeConnectionWire | null): {
  label: string;
  tone: 'none' | 'ok' | 'error';
} {
  if (!c) return { label: BILLING_COPY.notConnected, tone: 'none' };
  if (c.state === 'broken') return { label: BILLING_COPY.broken, tone: 'error' };
  const { state, expected } = c.managedPayments;
  if (c.refusals.some((r) => r.what !== 'checkout')) {
    return { label: BILLING_COPY.broken, tone: 'error' };
  }
  if (state === 'off' && expected) return { label: BILLING_COPY.managedOff, tone: 'error' };
  return c.refusals.length
    ? { label: BILLING_COPY.refused, tone: 'error' }
    : { label: BILLING_COPY.connected, tone: 'ok' };
}

/** Shown as long as a write of either key is only the word of the person. */
export function unconfirmedWritesNote(c: StripeConnectionWire): string | null {
  const parts = STRIPE_KEY_NAMES.flatMap((key) => {
    const names = c.unconfirmedWrites.filter((w) => w.key === key).map((w) => w.permission);
    return names.length ? [`${names.join(', ')} (${STRIPE_KEY_LABELS[key]})`] : [];
  });
  return parts.length
    ? `Not yet confirmed for writing: ${parts.join(' and ')}. Agent Hub cannot see whether a permission is Write until it is first used.`
    : null;
}

export function lastCheckNote({ at: when, result, detail }: StripeConnectionWire['lastCheck']) {
  const what = {
    working: 'the keys work and have the permissions Agent Hub can see',
    broken: 'something is wrong',
    unknown: 'no answer, so nothing changed',
  }[result];
  return `${at(when)} UTC: ${what}.${result === 'unknown' && detail ? ` ${detail}` : ''}`;
}

export function billingRequestNote(request: BillingConnectionResponse['request']): string | null {
  if (!request || request.state === 'done') return null;
  const { action, mode, askedBy, state, detail } = request;
  const what = `${askedBy} asked to ${action} the ${mode === 'live' ? 'live Stripe account' : 'Stripe sandbox'}.`;
  if (state === 'waiting') return `${what} It waits for a person to allow it.`;
  return `${what} ${detail ?? ''}`.trim();
}

export function disconnectConfirm(mode: StripeMode) {
  return {
    title: mode === 'live' ? 'Disconnect the live account?' : 'Disconnect the sandbox?',
    message:
      mode === 'live'
        ? 'Agent Hub deletes both keys. The running app keeps its key until its next deploy or restart and cannot start checkouts after that. Subscriptions go on in Stripe until you cancel them there.'
        : 'Agent Hub deletes both keys. New test environments cannot start checkouts.',
    action: 'Disconnect',
  };
}

export function sharedAccountWarning(names: readonly string[]): string {
  return `This Stripe account is already used by ${names.join(', ')}. A key cannot be limited to one product, so the app key of each project can read the customers and subscriptions of the other.`;
}
