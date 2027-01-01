/** One answer with everything the Plans section can show, for both clients' tests. */
import type { BillingPlansResponse, PlanChangeWire, PlanWire } from './billingPlans.js';

const AT = '2026-12-30T09:15:00.000Z';

export function planExample(over: Partial<PlanWire> = {}): PlanWire {
  return {
    ...{ id: 'plan-1', key: 'team' },
    values: {
      ...{ name: 'Team', billing: 'month', amount: 2500, currency: 'usd', trialDays: 14 },
      ...{ taxCode: 'txcd_10103001', lowest: 1500, highest: 3000, step: 500, everyDays: 30 },
    },
    stripe: {
      live: { state: 'applied', priceId: 'price_live', detail: null },
      sandbox: { state: 'pending', priceId: null, detail: null },
    },
    inApp: { amount: 2000, currency: 'usd', billing: 'month' },
    earlier: [
      {
        ...{ priceId: 'price_old', amount: 2000, currency: 'usd' },
        ...{ billing: 'month', subscribers: 12 },
      },
    ],
    nextChangeAt: '2027-01-29T09:15:00.000Z',
    ...over,
  };
}

const change = (over: Partial<PlanChangeWire>): PlanChangeWire => ({
  ...{ id: 'c1', planId: 'plan-1', kind: 'price', state: 'applied' },
  text: '"Team": price 20 USD per month to 25 USD per month',
  ...{ reason: 'Nobody leaves over the price.', by: 'Product owner', allowedBy: null },
  ...{ detail: null, createdAt: AT, appliedAt: AT, liveAt: null, superseded: false },
  previousAccount: false,
  ...over,
});

export const billingPlansExample = (): BillingPlansResponse => ({
  plans: [
    planExample(),
    planExample({
      ...{ id: 'plan-2', key: 'hobby', inApp: null, earlier: [], nextChangeAt: null },
      values: {
        ...{ name: 'Hobby', billing: 'free', amount: 0, currency: 'usd', trialDays: 0 },
        ...{ taxCode: null, lowest: null, highest: null, step: null, everyDays: 30 },
      },
      stripe: {
        live: { state: 'none', priceId: null, detail: null },
        sandbox: { state: 'none', priceId: null, detail: null },
      },
    }),
  ],
  changes: [
    change({
      ...{ id: 'c2', state: 'waiting', appliedAt: null },
      text: '"Team": price 25 USD per month to 40 USD per month',
      reason: 'Rivals ask 45.',
    }),
    change({}),
  ],
  ...{ app: 'behind', mode: 'live', canChange: true },
});

/** What each client has to show of it, by test id. */
export const BILLING_PLANS_EXAMPLE_TEXTS: ReadonlyArray<[id: string, texts: string[]]> = [
  [
    'plan-plan-1',
    [
      'Team',
      '25 USD per month',
      '14 day free trial',
      'Software as a service (SaaS), business use',
      'Lowest 15 USD, highest 30 USD, largest change in one step 5 USD, at most one price change every 30 days',
      'Live: created in Stripe.',
      'Sandbox: not in Stripe yet.',
      'App: still sells it for 20 USD per month, until its next deploy.',
      '12 existing subscribers keep the earlier price of 20 USD per month.',
      'The price can change again from 2027-01-29 09:15 UTC.',
    ],
  ],
  ['plan-plan-2', ['Hobby', 'Free', 'App: not in the running version.']],
  ['plan-change-c2', ['Waits for a person', '40 USD per month', 'Reason: Rivals ask 45.']],
  ['plan-change-c1', ['Applied', 'By Product owner', 'Reason: Nobody leaves over the price.']],
];
