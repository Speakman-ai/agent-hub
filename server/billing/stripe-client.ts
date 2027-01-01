/**
 * The only file that sends anything to Stripe. Keys come in with each call and go nowhere
 * else: Stripe repeats a masked key with its last characters in error messages, so its
 * words pass {@link withoutKeys} before anyone sees them.
 *
 * Tests and the test data of a preview put a stand-in in place of the network with
 * {@link setStripeTransport}.
 */
import { secondaryHubReason } from '../second-hub.js';

/** Every request names it, so that a newer version in the account changes nothing here. */
export const STRIPE_VERSION = '2026-12-16.endive';
const BASE = 'https://api.stripe.com';
const TIMEOUT_MS = 15_000;

export type StripeParams = { [name: string]: StripeValue | undefined };
type StripeValue = string | number | boolean | StripeValue[] | { [name: string]: StripeValue };

export interface StripeRequest {
  key: string;
  method: 'GET' | 'POST';
  /** Such as `/v1/prices`. */
  path: string;
  params: StripeParams;
  idempotencyKey?: string;
}

export interface StripeResponse {
  status: number;
  body: unknown;
}

/** Throws when Stripe cannot be reached. */
export type StripeTransport = (request: StripeRequest) => Promise<StripeResponse>;

const KEY_LIKE = /\b(?:sk|rk|pk)_(?:org_)?(?:live|test)_[^\s'"]*|\bwhsec_[^\s'"]*/g;
export const withoutKeys = (text: string): string => text.replace(KEY_LIKE, '[key]');

/** `a[b][0]=c`, as Stripe's v1 API reads it. */
export function encodeParams(params: StripeParams): string {
  const out = new URLSearchParams();
  const add = (name: string, value: StripeValue | undefined): void => {
    if (value === undefined) return;
    if (Array.isArray(value)) value.forEach((v, i) => add(`${name}[${i}]`, v));
    else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) add(`${name}[${k}]`, v);
    } else out.append(name, String(value));
  };
  for (const [name, value] of Object.entries(params)) add(name, value);
  return out.toString();
}

const overNetwork: StripeTransport = async ({ key, method, path, params, idempotencyKey }) => {
  const second = secondaryHubReason();
  // Its database can be a copy, and then the live Hub changes the same prices.
  if (second && method !== 'GET') {
    throw new Error(`Only the live Hub changes anything in Stripe, and ${second}.`);
  }
  const encoded = encodeParams(params);
  const res = await fetch(`${BASE}${path}${method === 'GET' && encoded ? `?${encoded}` : ''}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      'stripe-version': STRIPE_VERSION,
      ...(method === 'POST' && { 'content-type': 'application/x-www-form-urlencoded' }),
      ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
    },
    ...(method === 'POST' && { body: encoded }),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

let transport: StripeTransport = overNetwork;

/** Returns a function that puts the network back. */
export function setStripeTransport(standIn: StripeTransport): () => void {
  transport = standIn;
  return () => void (transport = overNetwork);
}

export const askStripe: StripeTransport = (request) => transport(request);

export function stripeErrorOf(body: unknown): { code: string | null; message: string } {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof error?.code === 'string' ? error.code : null,
    message: typeof error?.message === 'string' ? error.message : '',
  };
}

/** Stripe answered and refused. */
export class StripeRefusedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'StripeRefusedError';
  }
  /** 403 also stands for a blocked address, for one. */
  get permissionMissing(): boolean {
    return this.status === 403 && /permission/i.test(this.message);
  }
  /** The key may not do this, or is not accepted any more. */
  get keyProblem(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

/** No answer: it is not known whether a write was made. Repeat it with the same key. */
export class StripeUnreachableError extends Error {
  constructor() {
    super('Stripe could not be reached.');
    this.name = 'StripeUnreachableError';
  }
}

/** What the Hub key may read. */
const READABLE = [
  ...['products', 'prices', 'subscriptions', 'customers', 'charges', 'refunds'],
  ...['disputes', 'balance', 'balance_transactions'],
] as const;
export type StripeReadable = (typeof READABLE)[number];

export interface HubStripe {
  /** One object, or a list when `id` is null. */
  read: <T = unknown>(what: StripeReadable, id: string | null, params?: StripeParams) => Promise<T>;
  /**
   * Create a product or price, or change the one with `id`. The only writes there are:
   * the Hub never refunds, cancels or answers a dispute, whatever its key could do.
   */
  write: <T = unknown>(
    what: 'products' | 'prices',
    id: string | null,
    params: StripeParams,
    idempotencyKey: string,
  ) => Promise<T>;
}

/**
 * For `stripe-connection.ts` alone: everything else gets a client from `stripeFor`.
 * `hear` is told of each write that went through, and of each one refused because the key
 * has no Write on it.
 */
export function hubStripe(
  key: string,
  hear: (what: 'products' | 'prices', write: 'worked' | 'denied') => void = () => {},
): HubStripe {
  const pathOf = (what: string, id: string | null) =>
    `/v1/${what}${id === null ? '' : `/${encodeURIComponent(id)}`}`;
  async function call<T>(request: Omit<StripeRequest, 'key'>): Promise<T> {
    let res: StripeResponse;
    try {
      res = await askStripe({ ...request, key });
    } catch {
      throw new StripeUnreachableError();
    }
    if (res.status >= 200 && res.status < 300) return res.body as T;
    const { code, message } = stripeErrorOf(res.body);
    throw new StripeRefusedError(
      res.status,
      code,
      withoutKeys(message) || `Stripe answered ${res.status}.`,
    );
  }
  return {
    async read(what, id, params = {}) {
      if (!READABLE.includes(what)) throw new Error(`The Hub does not read ${what} in Stripe.`);
      return call({ method: 'GET', path: pathOf(what, id), params });
    },
    async write(what, id, params, idempotencyKey) {
      if (what !== 'products' && what !== 'prices') {
        throw new Error(`The Hub does not change ${what as string} in Stripe.`);
      }
      try {
        const made = await call({
          ...({ method: 'POST', path: pathOf(what, id), params, idempotencyKey } as const),
        });
        hear(what, 'worked');
        return made as never;
      } catch (err) {
        if (err instanceof StripeRefusedError && err.permissionMissing) hear(what, 'denied');
        throw err;
      }
    },
  };
}
