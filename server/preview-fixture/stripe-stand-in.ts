/**
 * A stand-in for Stripe, for the test data of a preview and for tests. A Hub key can read
 * and can write products and prices, which are kept in memory. A key says itself what it
 * can do:
 *
 *   rk_<live|test>_<hub|app>_<variant>_<account>
 *
 * Variants: `ok`; `payouts` and `transfers`, which have that permission too; `partial`,
 * which lacks Payment Disputes (hub) or Customer Portal (app); `gone`, which Stripe does
 * not accept any more; `unmanaged`, whose newest checkout was made without Managed
 * Payments; `readonly`, a hub key that has Read where it needs Write; `managed`, whose newest checkout used it; `silent`, which gets no answer;
 * `slow`, whose every write is answered after {@link SLOW_WRITE_MS}. Keys
 * with the same `<account>` belong to the same account.
 */
import type { StripeKeyName, StripeMode } from '../../shared/utils/billingConnection.js';
import type { StripeTransport } from '../billing/stripe-client.js';
import { answerFrom, emptyAccount, type StandInData } from './stripe-stand-in-data.js';

export type StandInVariant =
  | 'ok'
  | 'payouts'
  | 'transfers'
  | 'partial'
  | 'gone'
  | 'unmanaged'
  | 'readonly'
  | 'managed'
  | 'silent'
  | 'slow';

/** Time enough for a person to connect another account meanwhile. */
export const SLOW_WRITE_MS = 120_000;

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
const error = (status: number, message: string, code?: string) => ({
  status,
  body: { error: { type: 'invalid_request_error', message, ...(code && { code }) } },
});

type StandInObject = Record<string, unknown> & { id: string; active: boolean };
const objects = new Map<string, StandInObject>();
const answered = new Map<string, { params: string; body: StandInObject }>();
const subscribers = new Map<string, number>();
let made = 0;

/** Start with an empty account. */
export function emptyStripeStandIn(): void {
  for (const map of [objects, answered, subscribers, checkouts]) map.clear();
}
/** Of one kind, such as `/v1/prices`, in every account or in the one named. */
export const standInObjects = (path: string, account = ''): StandInObject[] =>
  [...objects]
    .filter(([at]) => at.startsWith(account) && at.includes(`${path}/`))
    .map(([, object]) => object);
/** So many people have a subscription to this price. */
export const standInSubscribers = (priceId: string, count: number): void =>
  void subscribers.set(priceId, count);

const WRITABLE = /^\/v1\/(products|prices)(?:\/([^/]+))?$/;

/** As Stripe does: the same idempotency key gives the same answer. */
function write(
  path: string,
  params: Record<string, unknown>,
  account: string,
  idempotencyKey = '',
) {
  const [, kind, id] = WRITABLE.exec(path)!;
  const replay = `${account}:${idempotencyKey}`;
  const before = idempotencyKey ? answered.get(replay) : undefined;
  const sent = JSON.stringify([path, params]);
  if (before) {
    return before.params === sent
      ? { status: 200, body: before.body }
      : error(400, 'Keys for idempotent requests can only be used with the same parameters.');
  }
  const at = (one: string) => `${account}:/v1/${kind}/${one}`;
  if (!id && typeof params.id === 'string' && objects.has(at(params.id))) {
    const body = { error: { code: 'resource_already_exists', message: 'Product already exists.' } };
    return { status: 400, body };
  }
  if (id && kind === 'prices' && ('unit_amount' in params || 'currency' in params)) {
    return error(400, 'Received unknown parameter: unit_amount');
  }
  const own =
    id ??
    (typeof params.id === 'string'
      ? params.id
      : `price_${account.replace('acct_', '')}${Date.now().toString(36)}${++made}`);
  // One from before the container was started again is taken as it comes.
  const object = { ...objects.get(at(own)), active: true, ...params, id: own };
  objects.set(at(own), object);
  if (idempotencyKey) answered.set(replay, { params: sent, body: object });
  return { status: 200, body: object };
}

const checkouts = new Map<string, Array<Record<string, unknown>>>();
/** Somebody started a live checkout in this account. */
export function standInCheckout(
  accountId: string,
  at: number,
  { managed = true, returnsTo = 'https://shop.example-apps.com', paymentLink = '' } = {},
): void {
  const session = {
    ...{ id: `cs_${++made}`, object: 'checkout.session', created: Math.floor(at / 1000) },
    ...{ managed_payments: { enabled: managed }, success_url: `${returnsTo}/billing/done` },
    payment_link: paymentLink || null,
  };
  checkouts.set(accountId, [session, ...(checkouts.get(accountId) ?? [])]);
}

const list = (data: unknown[]) => ({
  status: 200,
  body: { object: 'list', data, has_more: false },
});

const accounts = new Map<string, StandInData>();
/** What an account holds. Without this it is empty. */
export const setStandInAccount = (accountId: string, data: StandInData): void =>
  void accounts.set(accountId, data);

export const stripeStandIn: StripeTransport = async ({
  key,
  method,
  path,
  params,
  idempotencyKey,
}) => {
  const match = KEY.exec(key);
  const masked = `${key.slice(0, 8)}****${key.slice(-4)}`;
  if (!match) return error(401, `Invalid API Key provided: ${masked}`);
  const variant = match[3] as StandInVariant;
  if (variant === 'gone') return error(401, `Expired API Key provided: ${masked}`);
  if (variant === 'silent') throw new Error(`connect ETIMEDOUT for ${key}`);
  const name = match[2] as StripeKeyName;
  const account = standInAccount(match[1] === 'live' ? 'live' : 'sandbox', match[4]!);
  const writes = method === 'POST' && name === 'hub' && variant !== 'readonly';
  if (writes && WRITABLE.test(path)) {
    if (variant === 'slow') await new Promise((done) => setTimeout(done, SLOW_WRITE_MS));
    return write(path, params, account, idempotencyKey);
  }
  // Of one refund or dispute, what its list is called.
  const resource = path.replace(/^(\/v1\/(?:refunds|disputes))\/.+$/, '$1');
  const allowed =
    method === 'GET' &&
    (MORE[variant] === path ||
      (ALLOWED[name].includes(resource) && !(variant === 'partial' && LESS[name] === resource)));
  if (!allowed) {
    return error(
      403,
      `The provided key '${masked}' does not have the required permissions for this endpoint on account '${account}'.`,
      'more_permissions_required',
    );
  }
  if (path === '/v1/prices' && params.product) {
    return list(
      standInObjects(path, `${account}:`).filter((p) => p.product === params.product && p.active),
    );
  }
  if (path === '/v1/subscriptions' && params.price) {
    const count = subscribers.get(String(params.price)) ?? 0;
    return list(Array.from({ length: count }, (_, i) => ({ id: `sub_${i}` })));
  }
  const body = answerFrom(accounts.get(account) ?? emptyAccount(), path, params);
  if (body) return { status: 200, body };
  if (resource !== path) return error(404, 'No such object.');
  if (path !== '/v1/checkout/sessions') return list([]);
  const newest =
    variant === 'managed' || variant === 'unmanaged'
      ? [
          {
            ...{ id: 'cs_preview', object: 'checkout.session' },
            created: Math.ceil(Date.now() / 1000),
            managed_payments: { enabled: variant === 'managed' },
          },
        ]
      : [];
  const { gte = 0, lt = Infinity } = (params.created ?? {}) as { gte?: number; lt?: number };
  const all = [...newest, ...(checkouts.get(account) ?? [])]
    .filter((s) => Number(s.created) >= gte && Number(s.created) < lt)
    .sort((a, b) => Number(b.created) - Number(a.created));
  const start = params.starting_after
    ? all.findIndex((s) => s.id === params.starting_after) + 1
    : 0;
  const end = start + Number(params.limit ?? 10);
  const answer = list(all.slice(start, end));
  return { ...answer, body: { ...answer.body, has_more: all.length > end } };
};
