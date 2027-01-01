/**
 * Makes one Stripe account match a plan of the catalog.
 *
 * A price cannot be changed at Stripe: another amount is another price, and a subscription
 * keeps the price it began with (https://docs.stripe.com/products-prices/manage-prices).
 * That is what makes a new price apply to new subscribers only.
 *
 * Every write is safe to repeat. A product has an ID made from the plan, so there is never
 * a second one. A price carries the change it was made for, and one that may have been made
 * already is looked for in Stripe before it is written again. Stripe keeps idempotency keys
 * for a day only, and keeps a server error under them too, so the key alone is not enough.
 *
 * What is remembered about a write, its idempotency key included, belongs to one account in
 * one mode ({@link inAccount}): the same change is made again in an account that takes the
 * place of another, and what the first one did says nothing about the second.
 */
import type { StripeMode } from '../../shared/utils/billingConnection.js';
import type { PlanValues } from '../../shared/utils/billingPlans.js';
import { StripeRefusedError, StripeUnreachableError, type HubStripe } from './stripe-client.js';
import {
  forgetPriceWrite,
  getPriceWrite,
  getRef,
  patchRef,
  savePriceWrite,
  type PlanPrice,
} from './plan-catalog-store.js';

export interface PlanAccount {
  mode: StripeMode;
  accountId: string;
  stripe: HubStripe;
}

interface StripePrice {
  id: string;
  active?: boolean;
  unit_amount?: number | null;
  currency?: string;
  metadata?: Record<string, string>;
}
interface StripeList<T> {
  data: T[];
  has_more?: boolean;
}

/** What a write is called in this account, and in no other. */
const inAccount = (at: PlanAccount, name: string): string => `${at.mode}:${at.accountId}:${name}`;

export const productIdOf = (planId: string): string => `agenthub_${planId.replaceAll('-', '')}`;
const METADATA_WRITE = 'agent_hub_write';
const productOf = (v: PlanValues): string => JSON.stringify([v.name, v.taxCode]);

/**
 * Stripe did not say whether it did it: no answer, a server error, or the same request
 * still under way. Everything else it refused is not done.
 */
export const isUnknownOutcome = (err: unknown): boolean =>
  err instanceof StripeUnreachableError ||
  (err instanceof StripeRefusedError && (err.status >= 500 || [409, 429].includes(err.status)));

export async function ensureProduct(
  at: PlanAccount,
  planId: string,
  values: PlanValues,
  tag: string,
): Promise<string> {
  const id = productIdOf(planId);
  const wanted = productOf(values);
  const ref = getRef(planId, at.mode, at.accountId);
  if (ref.productId && ref.productHas === wanted) return id;
  const params = {
    ...{ name: values.name, tax_code: values.taxCode!, active: true },
    metadata: { agent_hub_plan: planId },
  };
  let writes = ref.productWrites;
  const write = (to: string | null, what: string) => {
    // A number of its own for each, stored first. The name can go from B to C and back to B,
    // and Stripe would answer the second B with what it stored for the first. Repeating a
    // write of a product does no harm, so nothing is lost by it.
    writes += 1;
    // Until Stripe confirms it, what the product has is not known.
    patchRef(planId, at.mode, at.accountId, { productHas: null, productWrites: writes });
    return at.stripe.write(
      ...(['products', to, to ? params : { id, ...params }] as const),
      inAccount(at, `${tag}:${what}:${writes}`),
    );
  };
  if (ref.productId) await write(id, 'product-update');
  else {
    try {
      await write(null, 'product');
    } catch (err) {
      if (!(err instanceof StripeRefusedError && err.code === 'resource_already_exists')) throw err;
      await write(id, 'product-update');
    }
  }
  patchRef(planId, at.mode, at.accountId, { productId: id, productHas: wanted });
  return id;
}

/** The price this tag was already used for, if Stripe has one that can be sold. */
async function findMade(at: PlanAccount, product: string, tag: string): Promise<string | null> {
  for (let after: string | undefined, page = 0; page < 20; page++) {
    const list = await at.stripe.read<StripeList<StripePrice>>('prices', null, {
      ...{ product, active: true, limit: 100 },
      ...(after && { starting_after: after }),
    });
    const made = list.data.find((p) => p.metadata?.[METADATA_WRITE] === tag);
    if (made) return made.id;
    after = list.data.at(-1)?.id;
    if (!list.has_more || !after) return null;
  }
  throw new StripeUnreachableError();
}

/** The ID of a price with these terms, made for `tag` once however often this is called. */
export async function ensurePrice(
  at: PlanAccount,
  planId: string,
  values: PlanValues,
  tag: string,
): Promise<string> {
  const product = productIdOf(planId);
  const asked = inAccount(at, tag);
  const before = getPriceWrite(asked);
  // A row with the tag alone does not say which account was asked, so it can be this one.
  if (before || getPriceWrite(tag)) {
    const made = await findMade(at, product, tag);
    if (made) return made;
  }
  const round = before?.round ?? 0;
  // Stored first, so that a Hub that stops here looks before it writes again.
  savePriceWrite(asked, planId, round, Date.now());
  const recurring = values.billing === 'month' || values.billing === 'year';
  try {
    const made = await at.stripe.write<StripePrice>(
      'prices',
      null,
      {
        ...{ product, currency: values.currency, unit_amount: values.amount },
        ...(recurring && { recurring: { interval: values.billing } }),
        metadata: { agent_hub_plan: planId, [METADATA_WRITE]: tag },
      },
      `${asked}:price:${round}`,
    );
    if (!made?.id) throw new StripeUnreachableError();
    return made.id;
  } catch (err) {
    if (!isUnknownOutcome(err)) forgetPriceWrite(asked);
    // Stripe would repeat a stored server error for this key. The next try looks first.
    else if (err instanceof StripeRefusedError && err.status >= 500) {
      savePriceWrite(asked, planId, round + 1, Date.now());
    }
    throw err;
  }
}

/** People with a subscription to this price that has not ended. */
export async function countSubscribers(at: PlanAccount, priceId: string): Promise<number> {
  let count = 0;
  for (let after: string | undefined, page = 0; page < 200; page++) {
    const list = await at.stripe.read<StripeList<{ id: string }>>('subscriptions', null, {
      ...{ price: priceId, limit: 100 },
      ...(after && { starting_after: after }),
    });
    count += list.data.length;
    after = list.data.at(-1)?.id;
    if (!list.has_more || !after) return count;
  }
  throw new StripeUnreachableError();
}

/** No longer for sale. Subscriptions to it go on. */
export const retirePrice = (at: PlanAccount, price: PlanPrice, now: number): Promise<unknown> =>
  at.stripe.write(
    ...(['prices', price.priceId, { active: false }] as const),
    inAccount(at, `retire:${price.priceId}:${hour(now)}`),
  );
export const retireProduct = (at: PlanAccount, planId: string, now: number): Promise<unknown> =>
  at.stripe.write(
    ...(['products', productIdOf(planId), { active: false }] as const),
    inAccount(at, `retire:${productIdOf(planId)}:${hour(now)}`),
  );
const hour = (now: number): number => Math.floor(now / 3_600_000);
