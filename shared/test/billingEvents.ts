/** A `GET /billing-events` answer and the words both clients have to show for it. */
import type { BillingEventsWire } from '../utils/billingEvents.js';

export const BILLING_EVENTS: BillingEventsWire = {
  ...{ projectId: 'p1', connected: true, sharedAccount: false, problem: null, canChange: true },
  ...{ readUntil: '2026-12-28T10:00:00.000Z', total: 103 },
  events: [
    {
      ...{ id: 'in_c', kind: 'failed_renewal', at: '2026-12-28T10:00:00.000Z', amount: null },
      ...{ currency: null, status: 'open', reason: null, dueBy: null, paidAt: null },
      ...{
        currentPlans: ['Team'],
        endedPlans: [],
        link: 'https://dashboard.stripe.com/acct_1/subscriptions/sub_c',
      },
    },
    {
      ...{ id: 'dp_b', kind: 'dispute', at: '2026-12-26T10:00:00.000Z', amount: 2500 },
      ...{ currency: 'usd', status: 'needs_response', reason: 'product_unacceptable' },
      ...{
        dueBy: '2027-01-02T10:00:00.000Z',
        paidAt: '2026-12-23T10:00:00.000Z',
        currentPlans: ['Pro'],
      },
      endedPlans: ['Basic'],
      link: 'https://dashboard.stripe.com/acct_1/payments/ch_b',
    },
    {
      ...{ id: 're_a', kind: 'refund', at: '2026-12-25T10:00:00.000Z', amount: 1000 },
      ...{ currency: 'eur', status: 'succeeded', reason: 'requested_by_customer', dueBy: null },
      ...{
        paidAt: null,
        currentPlans: [],
        endedPlans: [],
        link: 'https://dashboard.stripe.com/acct_1/payments/ch_a',
      },
    },
  ],
  rates: [
    {
      ...{ kind: 'dispute_rate', level: 0.75, percent: 1.25, problem: null },
      ...{ payments: 240, count: 3, above: true },
    },
    {
      ...{ kind: 'refund_rate', level: 10, percent: null, payments: 3, count: 1, above: false },
      problem: 'There were 3 payments in the last 90 days.',
    },
  ],
};

/** Per event, in order. */
export const BILLING_EVENTS_SHOWN_TEXT: string[][] = [
  ['Failed renewal', '2026-12-28 10:00 UTC. Not paid yet.', 'Current plan: Team.'],
  [
    ...[
      'Dispute, $25.00',
      '2026-12-26 10:00 UTC. Open.',
      'Evidence is due by 2027-01-02 10:00 UTC.',
    ],
    ...['Reason: product unacceptable.', 'Paid on 2026-12-23.'],
    ...['Current plan: Pro.', 'Plan of the ended subscription: Basic.'],
    'The plan when paying is not known.',
  ],
  ['Refund, 10.00 EUR', 'Paid back.', 'Reason: requested by customer.'],
];

/** Words somewhere in a section, by its test id. */
export const BILLING_EVENTS_SECTIONS: Record<string, string[]> = {
  'billing-events': [
    '100 earlier ones are not shown.',
    'Agents cannot refund, answer a dispute or write to a buyer.',
    'Agent Hub cannot read these escalations and does not track them.',
  ],
  'billing-rates': [
    '1.25%',
    '3 disputes in 240 payments. Above the level of 0.75%.',
    'Not known',
    'There were 3 payments in the last 90 days.',
  ],
};
