/**
 * What the Hub makes of the line an app prints when Stripe refuses it a session
 * (`stripe-refusal-line.ts`). An app cannot reach the Hub, so its output is the only way
 * the Hub hears that nobody can pay.
 *
 * The line is a claim. Agents wrote the app, and a visitor may get it to print things. So:
 *
 *   - it counts only as a whole line, in exactly that format, of the instance visitors get
 *     now, started with the live app key that is connected now;
 *   - nothing of it is shown, stored or sent. It is looked up in {@link classifyRefusal},
 *     and what comes out are the Hub's own words;
 *   - before one counts, `noteStripeRefusal` looks at Stripe with one read request. What
 *     Stripe shows wins over what the app says, and only Stripe can end a fault;
 *   - at worst a false one is a notice for the owner, once a day at most for each of the
 *     three kinds, and a wrong label on the Payments page until the next checkout (for the
 *     customer portal, until the keys are entered again). It changes no setting, key,
 *     price, deploy or pause, and files no card.
 *
 * Output of pull request and QA environments does not come here, so a sandbox cannot say
 * anything about the live account.
 */
import { getCurrentInstanceId } from '../preview/production-environment-store.js';
import type { ProductionInstance } from '../preview/production-environment-store.js';
import type { Project } from '../types.js';
import type { StripeRefused } from '../../shared/utils/billingConnection.js';
import { appKeySince } from './stripe-app-env.js';
import { getStripeConnection } from './stripe-connection-store.js';
import { noteStripeRefusal } from './stripe-connection.js';
import {
  STRIPE_REFUSAL_LINE,
  STRIPE_REFUSAL_MARKER,
  type StripeRefusal,
} from './stripe-refusal-line.js';

/** `other`: known, and about something else. `unknown`: nobody can say what it is about. */
export type RefusalMeaning = StripeRefused | 'other' | 'unknown';

/**
 * Stripe's code for a key without the permission a request needs. The status table says 403
 * "The API key doesn't have permissions to perform the request", and that the message may
 * name the permission. The code is not in Stripe's list; it is seen in reports of users.
 * The line has no message, so the permission follows from the kind of session
 * (https://docs.stripe.com/keys/permissions-reference).
 */
const PERMISSION_MISSING = 'more_permissions_required';

/** Codes of https://docs.stripe.com/error-codes that a session can be refused with. */
const ABOUT_SOMETHING_ELSE: ReadonlySet<string> = new Set([
  // What the app asked for.
  ...['resource_missing', 'parameter_missing', 'parameter_unknown', 'parameters_exclusive'],
  ...['parameter_invalid_empty', 'parameter_invalid_integer', 'parameter_invalid_string_blank'],
  ...['parameter_invalid_string_empty', 'url_invalid', 'email_invalid', 'invalid_characters'],
  ...['amount_too_small', 'amount_too_large', 'product_inactive', 'coupon_expired'],
  ...['promotion_code_customer_missing_first_time', 'promotion_code_customer_not_first_time'],
  ...['customer_max_subscriptions', 'customer_tax_location_invalid', 'tax_id_invalid'],
  ...['livemode_mismatch', 'payment_method_unactivated', 'stripe_tax_inactive'],
  ...['idempotency_key_in_use', 'tls_version_unsupported'],
  // The account or the key as a whole. The daily check finds a key that is not accepted.
  ...['account_invalid', 'capability_not_active', 'country_unsupported', 'testmode_charges_only'],
  ...['api_key_expired', 'platform_api_key_expired', 'secret_key_required'],
  // For a moment.
  ...['rate_limit', 'lock_timeout'],
]);

/**
 * The one table. The first row that fits counts. Stripe's docs were read on 2027-01-01.
 *
 * | Status     | Type                    | Code                        | Means                 |
 * | ---------- | ----------------------- | --------------------------- | --------------------- |
 * | 403        | `invalid_request_error` | `more_permissions_required` | the app key lacks Write on Checkout Sessions or Customer Portal |
 * | 401        | any                     | any                         | other: the key is not accepted, which the daily check finds |
 * | 409, 424, 429, 5xx | any             | any                         | other: passes by itself |
 * | any        | `api_error`, `card_error`, `idempotency_error` | any  | other                 |
 * | any        | any                     | {@link ABOUT_SOMETHING_ELSE} | other                |
 * | 400        | `invalid_request_error` | none, for a checkout        | checkouts are refused, and why is not known |
 * | any        | any                     | any                         | unknown               |
 *
 * There is no row for "Managed Payments is not active". Stripe documents no status, type or
 * code for it, and what users report of Managed Payments are 400s without a code, the same
 * as for a parameter it does not take. So that row says that checkouts are refused, and
 * leaves the cause open.
 */
export function classifyRefusal({ session, status, type, code }: StripeRefusal): RefusalMeaning {
  const ofRequest = type === 'invalid_request_error';
  if (status === 403 && ofRequest && code === PERMISSION_MISSING) return `${session}_permission`;
  if ([401, 409, 424, 429].includes(status) || status >= 500) return 'other';
  if (['api_error', 'card_error', 'idempotency_error'].includes(type)) return 'other';
  if (code !== null && ABOUT_SOMETHING_ELSE.has(code)) return 'other';
  if (session === 'checkout' && status === 400 && ofRequest && code === null) return 'checkout';
  return 'unknown';
}

/** The longest line the format allows is shorter. */
const MAX_LENGTH = 256;

/** Null for anything but the exact line. */
export function parseRefusalLine(text: string): StripeRefusal | null {
  if (!text.startsWith(STRIPE_REFUSAL_MARKER) || text.length > MAX_LENGTH) return null;
  const match = STRIPE_REFUSAL_LINE.exec(text);
  if (!match) return null;
  const [, session, status, type, code] = match as unknown as string[];
  return {
    session: session as StripeRefusal['session'],
    ...{ status: Number(status), type: type!, code: code === 'none' ? null : code! },
  };
}

const MEANS_SOMETHING = (m: RefusalMeaning): m is StripeRefused => m !== 'other' && m !== 'unknown';

const underWay = new Set<Promise<void>>();
/** Once everything heard so far is dealt with. For tests and the test data of a preview. */
export async function stripeRefusalsSettled(): Promise<void> {
  while (underWay.size) await Promise.all(underWay);
}

/**
 * New lines of a production app, as they were stored: masked, each once. Returns at once
 * and never throws, because the lines must be kept whatever becomes of this.
 */
export function hearStripeRefusals(
  project: Project,
  instance: ProductionInstance,
  lines: ReadonlyArray<{ at: string; text: string }>,
  now: number,
): void {
  try {
    if (!project.autonomy) return;
    const c = getStripeConnection(instance, 'live');
    if (!c) return;
    const newest = new Map<StripeRefused, number>();
    for (const { at, text } of lines) {
      const refusal = parseRefusalLine(text);
      const what = refusal && classifyRefusal(refusal);
      // A host's clock may be ahead. Nothing was refused later than now.
      if (what && MEANS_SOMETHING(what)) {
        newest.set(what, Math.min(Date.parse(`${at.slice(0, 23)}Z`), now));
      }
    }
    if (!newest.size) return;
    if (getCurrentInstanceId(instance.orgId, instance.projectId) !== instance.id) return;
    const since = appKeySince(instance);
    const heardAt = Date.now();
    const clock = () => now + Date.now() - heardAt;
    for (const [what, at] of newest) {
      // From before these keys, it is about others.
      if (since === null || !(at > Math.max(since, c.connectedAt))) continue;
      const work = noteStripeRefusal(c, what, at, clock).finally(() => underWay.delete(work));
      underWay.add(work);
    }
  } catch (err) {
    console.error(`[stripe] a refusal reported by ${instance.projectId} was not read:`, err);
  }
}
