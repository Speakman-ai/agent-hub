/**
 * A stand-in for Stripe, for the test data of a preview and for tests. It answers read
 * requests only, and a key says itself what it can do:
 *
 *   rk_<live|test>_<hub|app>_<variant>_<account>
 *
 * Variants: `ok`; `payouts` and `transfers`, which have that permission too; `partial`,
 * which lacks Payment Disputes (hub) or Customer Portal (app); `gone`, which Stripe does
 * not accept any more; `unmanaged`, whose newest checkout was made without Managed
 * Payments; `managed`, whose newest checkout used it; `silent`, which gets no answer. Keys
 * with the same `<account>` belong to the same account.
 */
import type { StripeKeyName, StripeMode } from '../../shared/utils/billingConnection.js';
import type { StripeTransport } from '../billing/stripe-client.js';

export type StandInVariant =
  | 'ok'
  | 'payouts'
  | 'transfers'
  | 'partial'
  | 'gone'
  | 'unmanaged'
  | 'managed'
  | 'silent';

export const standInKey = (
  mode: StripeMode,
  name: StripeKeyName,
  account: string,
  variant: StandInVariant = 'ok',
): string => `rk_${mode === 'live' ? 'live' : 'test'}_${name}_${variant}_${account}`;

/** Of the sandbox with the same name it is another one, as at Stripe. */
export const standInAccount = (mode: StripeMode, account: string): string =>
  `acct_${mode}${account}`;

const ALLOWED: Record<StripeKeyName, readonly string[]> = {
  hub: [
    ...['/v1/products', '/v1/prices', '/v1/subscriptions', '/v1/customers', '/v1/refunds'],
    ...['/v1/charges', '/v1/disputes', '/v1/balance', '/v1/balance_transactions'],
  ],
  app: [
    ...['/v1/checkout/sessions', '/v1/billing_portal/configurations'],
    ...['/v1/subscriptions', '/v1/customers'],
    // Checkout Sessions includes Read on these.
    ...['/v1/products', '/v1/payment_intents'],
  ],
};
const MORE: Partial<Record<StandInVariant, string>> = {
  payouts: '/v1/payouts',
  transfers: '/v1/transfers',
};
const LESS: Record<StripeKeyName, string> = {
  hub: '/v1/disputes',
  app: '/v1/billing_portal/configurations',
};

const KEY = /^rk_(live|test)_(hub|app)_([a-z]+)_([a-zA-Z0-9]+)$/;
const error = (status: number, message: string) => ({
  status,
  body: { error: { type: 'invalid_request_error', message } },
});

export const stripeStandIn: StripeTransport = async ({ key, method, path }) => {
  const match = KEY.exec(key);
  const masked = `${key.slice(0, 8)}****${key.slice(-4)}`;
  if (!match) return error(401, `Invalid API Key provided: ${masked}`);
  const variant = match[3] as StandInVariant;
  if (variant === 'gone') return error(401, `Expired API Key provided: ${masked}`);
  if (variant === 'silent') throw new Error(`connect ETIMEDOUT for ${key}`);
  const name = match[2] as StripeKeyName;
  const allowed =
    method === 'GET' &&
    (MORE[variant] === path ||
      (ALLOWED[name].includes(path) && !(variant === 'partial' && LESS[name] === path)));
  if (!allowed) {
    const account = standInAccount(match[1] === 'live' ? 'live' : 'sandbox', match[4]!);
    return error(
      403,
      `The provided key '${masked}' does not have the required permissions for this endpoint on account '${account}'.`,
    );
  }
  const checkouts =
    path === '/v1/checkout/sessions' && (variant === 'managed' || variant === 'unmanaged')
      ? [
          {
            ...{ id: 'cs_preview', object: 'checkout.session' },
            created: Math.ceil(Date.now() / 1000),
            managed_payments: { enabled: variant === 'managed' },
          },
        ]
      : [];
  return { status: 200, body: { object: 'list', data: checkouts, has_more: false } };
};
