/** Sandbox subscription snapshot. Sources and the limits of the fallback are in billing-baseline.md. */
import { randomBytes } from 'node:crypto';
import type { AppPlan } from '../../shared/utils/billingPlans.js';
import { STRIPE_VERSION } from './stripe-client.js';

export type SubscriptionTestPlan = AppPlan & {
  billing: 'month' | 'year';
  priceId: string;
  productId: string;
};

export const isSubscriptionTestPlan = (plan: AppPlan | null): plan is SubscriptionTestPlan =>
  !!plan &&
  (plan.billing === 'month' || plan.billing === 'year') &&
  !!plan.priceId &&
  !!plan.productId &&
  Number.isSafeInteger(plan.amount) &&
  plan.amount >= 0 &&
  !!plan.currency;

export const sandboxEvent = (type: string, object: object, seconds: number) => ({
  id: `evt_agenthub${randomBytes(8).toString('hex')}`,
  object: 'event',
  api_version: STRIPE_VERSION,
  created: seconds,
  livemode: false,
  pending_webhooks: 1,
  request: { id: null, idempotency_key: null },
  type,
  data: { object },
});

export function sandboxSubscription(
  plan: SubscriptionTestPlan,
  accountId: string,
  seconds: number,
) {
  const suffix = randomBytes(8).toString('hex');
  const id = `sub_agenthub${suffix}`;
  const end = new Date(seconds * 1000);
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + (plan.billing === 'year' ? 12 : 1));
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  const price = {
    id: plan.priceId,
    object: 'price',
    active: true,
    created: seconds,
    livemode: false,
    currency: plan.currency,
    product: plan.productId,
    type: 'recurring',
    billing_scheme: 'per_unit',
    unit_amount: plan.amount,
    unit_amount_decimal: String(plan.amount),
    recurring: {
      interval: plan.billing,
      interval_count: 1,
      usage_type: 'licensed',
      trial_period_days: null,
    },
    metadata: {},
    nickname: null,
    lookup_key: null,
    tax_behavior: 'unspecified',
    custom_unit_amount: null,
    tiers_mode: null,
    transform_quantity: null,
  };
  return {
    id,
    object: 'subscription',
    customer: `cus_agenthub${suffix}`,
    status: 'active',
    livemode: false,
    currency: plan.currency,
    created: seconds,
    start_date: seconds,
    billing_cycle_anchor: seconds,
    collection_method: 'charge_automatically',
    cancel_at: null,
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    trial_start: null,
    trial_end: null,
    metadata: { account_id: accountId },
    items: {
      object: 'list',
      has_more: false,
      total_count: 1,
      url: `/v1/subscription_items?subscription=${id}`,
      data: [
        {
          id: `si_agenthub${suffix}`,
          object: 'subscription_item',
          created: seconds,
          subscription: id,
          quantity: 1,
          current_period_start: seconds,
          current_period_end: Math.floor(end.getTime() / 1000),
          metadata: {},
          tax_rates: [],
          price,
        },
      ],
    },
  };
}
