import { describe, expect, it } from 'vitest';
import { BILLING_BASELINE, SUBSCRIPTION_STORED_FIELDS } from './billing-baseline.js';
import { STRIPE_VERSION } from './stripe-client.js';
import {
  isSubscriptionTestPlan,
  sandboxEvent,
  sandboxSubscription,
  type SubscriptionTestPlan,
} from './billing-test-event.js';

const plan: SubscriptionTestPlan = {
  key: 'team',
  name: 'Team',
  billing: 'year',
  amount: 18000,
  currency: 'eur',
  trialDays: 14,
  priceId: 'price_sandbox_year',
  productId: 'prod_sandbox_team',
};
const seconds = Date.parse('2024-02-29T12:30:00Z') / 1000;

describe('the sandbox subscription event', () => {
  it('has every subscription field the webhook rule requires the app to read', () => {
    const subscription = sandboxSubscription(plan, 'account_1', seconds);
    const rule = BILLING_BASELINE.find((item) => item.id === 'stripe_webhook')!.text;
    for (const path of Object.values(SUBSCRIPTION_STORED_FIELDS)) {
      expect(rule).toContain(`\`${path}\``);
      expect(subscription).toHaveProperty(path);
      const value = path
        .split('.')
        .reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], subscription);
      expect(value, path).not.toBeUndefined();
    }
    expect(subscription).toMatchObject({
      object: 'subscription',
      id: expect.stringMatching(/^sub_/),
      customer: expect.stringMatching(/^cus_/),
      status: 'active',
      livemode: false,
      currency: 'eur',
      metadata: { account_id: 'account_1' },
      items: {
        object: 'list',
        has_more: false,
        total_count: 1,
        data: [
          {
            object: 'subscription_item',
            subscription: subscription.id,
            quantity: 1,
            current_period_start: seconds,
            current_period_end: Date.parse('2025-02-28T12:30:00Z') / 1000,
            price: {
              id: plan.priceId,
              product: plan.productId,
              unit_amount: 18000,
              unit_amount_decimal: '18000',
              currency: 'eur',
              livemode: false,
              recurring: { interval: 'year', interval_count: 1 },
            },
          },
        ],
      },
    });
    expect(subscription).not.toHaveProperty('current_period_end');
    expect(sandboxEvent('customer.subscription.created', subscription, seconds)).toMatchObject({
      id: expect.stringMatching(/^evt_/),
      object: 'event',
      api_version: STRIPE_VERSION,
      type: 'customer.subscription.created',
      livemode: false,
      created: seconds,
      request: { id: null, idempotency_key: null },
      data: { object: subscription },
    });
  });

  it('uses the monthly period and clamps its last day as well', () => {
    const start = Date.parse('2027-01-31T01:02:03Z') / 1000;
    const sub = sandboxSubscription({ ...plan, billing: 'month' }, 'a', start);
    expect(sub.items.data[0]!.current_period_end).toBe(Date.parse('2027-02-28T01:02:03Z') / 1000);
  });

  it('requires a complete subscription plan rather than inventing missing catalog fields', () => {
    expect(isSubscriptionTestPlan(plan)).toBe(true);
    for (const bad of [
      null,
      { ...plan, productId: null },
      { ...plan, priceId: null },
      { ...plan, billing: 'once' as const },
      { ...plan, amount: NaN },
    ]) {
      expect(isSubscriptionTestPlan(bad)).toBe(false);
    }
  });
});
