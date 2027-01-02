/** One answer with everything the Payments settings can show, for both clients' tests. */
import {
  STRIPE_WRITES,
  type BillingConnectionResponse,
  type StripeConnectionWire,
} from './billingConnection.js';

const AT = Date.UTC(2026, 11, 30, 9, 15);

export function stripeConnectionExample(
  over: Partial<StripeConnectionWire> = {},
): StripeConnectionWire {
  return {
    ...{ mode: 'live', accountId: 'acct_shop', accountFrom: 'stripe' },
    ...{ hubKeyLast4: 'hh11', appKeyLast4: 'aa22', hasWebhookSecret: false },
    ...{ state: 'working', problems: [], sharedWith: [], connectedAt: AT },
    lastCheck: { at: AT, result: 'working', detail: null },
    managedPayments: { expected: true, state: 'active', from: 'person', at: AT },
    ...{ refusals: [], appHasKey: null, unconfirmedWrites: [...STRIPE_WRITES] },
    ...over,
  };
}

export const billingConnectionExample = (): BillingConnectionResponse => ({
  live: stripeConnectionExample({
    sharedWith: ['Other shop'],
    appHasKey: false,
    refusals: [{ what: 'checkout', since: AT, lastAt: AT + 3_600_000 }],
  }),
  sandbox: stripeConnectionExample({
    ...{ mode: 'sandbox', accountId: 'acct_box', state: 'broken', hasWebhookSecret: true },
    problems: ['The App key does not have the permission "Customer Portal", which it needs.'],
    lastCheck: { at: AT, result: 'unknown', detail: 'Stripe could not be reached.' },
    unconfirmedWrites: STRIPE_WRITES.filter((w) => w.key === 'app'),
    managedPayments: { expected: true, state: 'off', from: 'stripe', at: AT },
  }),
  request: {
    ...{ mode: 'live', action: 'disconnect', askedBy: 'Dev', state: 'waiting' },
    ...{ detail: null, createdAt: AT },
  },
  webhookUrl: 'https://shop.example-apps.com/api/stripe/webhook',
  canChange: true,
});

/** What each client has to show of it, by test id. */
export const BILLING_CONNECTION_EXAMPLE_TEXTS: ReadonlyArray<[id: string, texts: string[]]> = [
  ['billing-state-live', ['Checkouts refused']],
  ['billing-state-sandbox', ['Key problem']],
  [
    'billing-writes-live',
    [
      'Not yet confirmed for writing',
      'Products, Prices (Hub key)',
      'Checkout Sessions, Customer Portal (App key)',
    ],
  ],
  [
    'billing-writes-sandbox',
    ['confirmed for writing: Checkout Sessions, Customer Portal (App key)'],
  ],
  [
    'billing-live',
    [
      'acct_shop',
      'hh11',
      'aa22',
      'Stripe refuses live checkouts and does not say why.',
      'Reported by the app, last at 2026-12-30 10:15 UTC, and not confirmed by Stripe.',
      'Not certain. Stripe has refused live checkouts since 2026-12-30 09:15 UTC',
      'It was active on 2026-12-30.',
      '2026-12-30 09:15 UTC: the keys work',
      'already used by Other shop',
      'The running app was not started with this App key',
      'No webhook signing secret is stored yet.',
    ],
  ],
  [
    'billing-sandbox',
    [
      'acct_box',
      'does not have the permission "Customer Portal"',
      'Not active. The newest checkout, seen on 2026-12-30',
      'no answer, so nothing changed. Stripe could not be reached.',
      'A webhook signing secret is stored.',
    ],
  ],
  ['billing-request', ['Dev asked to disconnect the live Stripe account. It waits for a person']],
];

/** The walkthrough of a project without an account. */
export const BILLING_WALKTHROUGH_TEXTS: readonly string[] = [
  'Managed Payments',
  'two restricted keys',
  'Products',
  'Charges and Refunds',
  'Payment Disputes',
  'Checkout Sessions',
  'Customer Portal',
  'https://shop.example-apps.com/api/stripe/webhook',
];
