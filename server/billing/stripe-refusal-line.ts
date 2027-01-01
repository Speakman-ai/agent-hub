/**
 * The one line an app prints to its output when Stripe refuses to create a checkout or
 * portal session. An app cannot reach the Hub, so its output is how the Hub can learn that
 * nobody can pay, for example because Managed Payments was turned off or the app key lost a
 * permission.
 *
 * The whole line is fixed: the marker, the kind of session, and what Stripe answered as
 * HTTP status, error type and error code. Every value is a number or one word of Stripe's
 * own list, so it has no room for anything about a customer. Stripe leaves the code out of
 * some errors, and then it is `none` (https://docs.stripe.com/api/errors).
 */
export const STRIPE_REFUSAL_MARKER = 'AGENT_HUB_STRIPE_REFUSED';
export const STRIPE_REFUSED_SESSIONS = ['checkout', 'portal'] as const;

export interface StripeRefusal {
  session: (typeof STRIPE_REFUSED_SESSIONS)[number];
  /** The HTTP status of Stripe's answer. 403: the app key lacks a permission. */
  status: number;
  /** `error.type`. */
  type: string;
  /** `error.code`, or null when Stripe gave none. */
  code: string | null;
}

/** The format for people, with the places to fill in. */
export const STRIPE_REFUSAL_FORMAT = `${STRIPE_REFUSAL_MARKER} session=<checkout or portal> status=<HTTP status> type=<error type> code=<error code, or none>`;

/** One whole line of output. Anything before or after it makes it another line. */
export const STRIPE_REFUSAL_LINE = new RegExp(
  `^${STRIPE_REFUSAL_MARKER} session=(${STRIPE_REFUSED_SESSIONS.join('|')}) status=([45]\\d\\d) type=([a-z][a-z0-9_]{0,63}) code=([a-z][a-z0-9_]{0,63})$`,
);

export const stripeRefusalLine = ({ session, status, type, code }: StripeRefusal): string =>
  `${STRIPE_REFUSAL_MARKER} session=${session} status=${status} type=${type} code=${code ?? 'none'}`;
