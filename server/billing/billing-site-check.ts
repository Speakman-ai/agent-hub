/**
 * The two looks at what the billing baseline asks of an app (`billing-baseline.ts`).
 *
 * {@link checkPricingPage} is for the live site, which holds live keys: a few ordinary GET
 * requests for the pricing page as a visitor who is not signed in, through the transport of
 * the security check. It never starts a checkout and never posts anything.
 *
 * {@link checkSandboxBilling} is for a pull request or QA environment, which holds sandbox
 * keys: the app starts a checkout for a new account, an event with a wrong signature must
 * change nothing, and a signed test event has to turn that account to paid. Agent Hub calls
 * the app only. The one thing made at Stripe is an open Checkout Session in the sandbox,
 * which nobody pays and which expires.
 *
 * As with the outreach check, each thing ends in one verdict, and "not seen" is not "not
 * there": no answer, a 5xx or a page too long to read decide nothing.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { LiveSiteTransport } from '../security-audit/live-site/transport.js';
import type { SiteVerdict } from '../site-check-results.js';
import {
  OK,
  asksToSignIn,
  attribute,
  failing,
  isCut,
  isHtml,
  isOk,
  isRedirect,
  missing,
  noAnswer,
  plainText,
  siteVisitor,
  tooLong,
  undecided,
  withoutCode,
} from '../site-visit.js';
import { STRIPE_WEBHOOK_PATH } from '../../shared/utils/billingConnection.js';
import type { AppPlan } from '../../shared/utils/billingPlans.js';
import {
  BILLING_CHECK_EVENT,
  BILLING_CHECK_PATH,
  PLAN_ATTRIBUTE,
  PRICING_PATH,
} from './billing-baseline.js';
import {
  BILLING_CHECKS,
  type BillingItemId,
  type LiveResult,
  type SandboxCheckCode,
  type SandboxResult,
} from './billing-check-store.js';
import { isSubscriptionTestPlan, sandboxEvent, sandboxSubscription } from './billing-test-event.js';

/** One page with the redirects that are followed. */
export const PRICING_MAX_REQUESTS = 4;

/** Where the app is not finished yet, what is missing there files no card. */
const unlessBuilt = (built: boolean, verdict: SiteVerdict): SiteVerdict =>
  built || verdict.is !== 'fault' ? verdict : { ...verdict, notClaimed: true };

// The live site

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decoded = (text: string): string =>
  text
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => fromCode(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_, dec: string) => fromCode(Number(dec)))
    .replace(/&(amp|lt|gt|quot|apos);/gi, (_, name: string) => ENTITIES[name.toLowerCase()]!);
const fromCode = (code: number): string => (code <= 0x10ffff ? String.fromCodePoint(code) : '');
const normal = (text: string): string =>
  decoded(text).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** As words of their own, so that "Pro" is not found in "Product". */
function hasWords(text: string, words: string): boolean {
  const isWord = (at: string | undefined) => at !== undefined && /[\p{L}\p{N}]/u.test(at);
  for (let i = text.indexOf(words); i !== -1; i = text.indexOf(words, i + 1)) {
    const before = [...text.slice(Math.max(0, i - 2), i)].at(-1);
    const after = [...text.slice(i + words.length, i + words.length + 2)][0];
    if (!isWord(before) && !isWord(after)) return true;
  }
  return false;
}

/** The plans the page does not show. Where it marks its plans, only the marks count. */
export function plansNotListed(
  html: string,
  plans: readonly Pick<AppPlan, 'key' | 'name'>[],
): Array<Pick<AppPlan, 'key' | 'name'>> {
  const page = withoutCode(html);
  const marked = new Set(
    (page.match(/<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi) ?? []).flatMap((tag) => {
      const key = attribute(tag, PLAN_ATTRIBUTE);
      return key === null ? [] : [decoded(key).trim()];
    }),
  );
  const text = normal(plainText(page.replace(/<head\b[\s\S]*?<\/head\s*>/i, '')));
  return plans.filter(({ key, name }) =>
    marked.size > 0 ? !marked.has(key) : !hasWords(text, normal(name)),
  );
}

export interface LiveBillingTarget {
  /** `https://<host>` where visitors end up. */
  origin: string;
  /** The plans the running version was given. */
  plans: readonly Pick<AppPlan, 'key' | 'name'>[];
  built: ReadonlySet<BillingItemId>;
}

/** Throws only what the transport says of the version: `SiteVersionChanged`. */
export async function checkPricingPage(
  { origin, plans, built }: LiveBillingTarget,
  deps: { transport: Pick<LiveSiteTransport, 'get'>; pauseMs?: number },
): Promise<LiveResult> {
  const all = (verdict: SiteVerdict): LiveResult => ({
    'pricing-missing': verdict,
    'pricing-needs-sign-in': verdict,
    'pricing-without-plans': verdict,
  });
  const visit = siteVisitor({ origin, ...deps, maxRequests: PRICING_MAX_REQUESTS });
  const page = await visit(PRICING_PATH);
  if (page.none) return all(page.none);
  const { url, answer } = page;
  const unread = undecided('there is no pricing page to read.');
  const signIn = asksToSignIn(url.pathname, answer);
  if (signIn) {
    return {
      'pricing-missing': OK,
      'pricing-needs-sign-in': failing(
        `The pricing page (${PRICING_PATH}) does not answer without sign-in.`,
      ),
      'pricing-without-plans': unread,
    };
  }
  if (!isOk(answer) || !isHtml(answer)) {
    if (isOk(answer) && !answer.headers['content-type']) {
      return all(undecided('the pricing page does not say what kind of file it is.'));
    }
    const what = isRedirect(answer)
      ? 'leads to another site'
      : isOk(answer)
        ? 'answers with something that is no web page'
        : `answers ${answer.status}`;
    return {
      'pricing-missing': unlessBuilt(
        built.has('pricing_page'),
        missing(`There is no pricing page: ${origin}${PRICING_PATH} ${what}.`),
      ),
      'pricing-needs-sign-in': OK,
      'pricing-without-plans': unread,
    };
  }
  const gone = plansNotListed(answer.body, plans);
  const names = gone.map((p) => `"${p.name}"`).join(', ');
  return {
    'pricing-missing': OK,
    'pricing-needs-sign-in': signIn === null ? undecided(tooLong('the pricing page')) : OK,
    'pricing-without-plans':
      gone.length === 0
        ? OK
        : isCut(answer)
          ? undecided(tooLong('the pricing page'))
          : failing(
              `The pricing page (${PRICING_PATH}) does not list ${gone.length === 1 ? 'the plan' : 'the plans'} ${names}.`,
            ),
  };
}

// A test environment

/** `Stripe-Signature` as Stripe makes it (https://docs.stripe.com/webhooks). */
export const signEvent = (secret: string, body: string, at = Date.now()): string => {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
};

export interface SandboxAnswer {
  status: number;
  /** The start of the body. */
  body: string;
  /** There was more of it. */
  cut?: true;
}
/** Posts a signed body to a path of the app. Throws when it does not answer. */
export type SandboxPost = (path: string, body: string, signature: string) => Promise<SandboxAnswer>;

const STATUS_TRIES = 6;
const STATUS_PAUSE_MS = 2_000;
const CHECKOUT_HOST = 'checkout.stripe.com';

const busy = (status: number): boolean =>
  status >= 500 || status === 408 || status === 425 || status === 429;
const notThere = (status: number): boolean => status === 404 || status === 405 || status === 410;

function parsed(answer: SandboxAnswer): Record<string, unknown> | null {
  try {
    const value = JSON.parse(answer.body) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
/** A word of Stripe's own lists, or nothing: the app may answer anything. */
const word = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;

/**
 * Throws only what `post` says of the environment: `SiteVersionChanged`. `built`: the app
 * has to have all of it, so what is wrong files a card.
 */
export async function checkSandboxBilling(
  target: {
    /** What the environment verifies events with. */
    secret: string;
    /** The first subscription plan with a price in the current sandbox account. */
    plan: AppPlan | null;
    built: boolean;
  },
  deps: {
    post: SandboxPost;
    /** What `post` throws when the environment is another one or gone. */
    isGone: (err: unknown) => boolean;
    pauseMs?: number;
    now?: () => number;
  },
): Promise<SandboxResult> {
  const { secret, plan, built } = target;
  const now = deps.now ?? Date.now;
  const result = Object.fromEntries(
    Object.keys(BILLING_CHECKS.sandbox).map((code) => [
      code,
      undecided('the check did not get that far.'),
    ]),
  ) as SandboxResult;
  const decide = (verdict: SiteVerdict, ...codes: SandboxCheckCode[]): void => {
    for (const code of codes) result[code] = unlessBuilt(built, verdict);
  };
  if (!isSubscriptionTestPlan(plan)) {
    decide(
      undecided(
        'the current sandbox catalog has no complete subscription plan with a price and product, so no test event can be constructed.',
      ),
      ...(Object.keys(result) as SandboxCheckCode[]),
    );
    return result;
  }
  decide(
    undecided(
      'paid access has not been seen to unlock; either the webhook storage or the paywall read may be responsible.',
    ),
    'paywall-not-seen-open',
  );
  const post = async (
    path: string,
    event: object,
    key = secret,
  ): Promise<SandboxAnswer | { none: SiteVerdict }> => {
    const body = JSON.stringify(event);
    try {
      const answer = await deps.post(path, body, signEvent(key, body, now()));
      return busy(answer.status)
        ? { none: noAnswer(`${path} answered ${answer.status}.`) }
        : answer;
    } catch (err) {
      if (deps.isGone(err)) throw err;
      return { none: noAnswer(`${path} did not answer.`) };
    }
  };
  const eventOf = (type: string, object: object) =>
    sandboxEvent(type, object, Math.floor(now() / 1000));
  const ask = async (object: object) => {
    const answer = await post(BILLING_CHECK_PATH, eventOf(BILLING_CHECK_EVENT, object));
    // Half an answer does not parse, which says nothing of the whole one.
    return !('none' in answer) && answer.cut && answer.status === 200
      ? { none: undecided(`the answer of ${BILLING_CHECK_PATH} is too long to read to its end.`) }
      : answer;
  };

  // Checkout

  const started = await ask({ step: 'checkout' });
  if ('none' in started) {
    decide(started.none, ...(Object.keys(result) as SandboxCheckCode[]));
    return result;
  }
  const answer = started.status === 200 ? parsed(started) : null;
  if (!answer) {
    const { status } = started;
    decide(
      status === 400 || status === 401 || status === 403
        ? // It may have been started before the sandbox got other keys.
          undecided(`${BILLING_CHECK_PATH} did not accept the signature of the check (${status}).`)
        : notThere(status) || /^\s*</.test(started.body)
          ? missing(`The app has no ${BILLING_CHECK_PATH}, so no checkout could be started.`)
          : failing(
              `${BILLING_CHECK_PATH} answered ${status} with something else than a started checkout.`,
            ),
      'checkout-not-started',
    );
    return result;
  }
  const { url, refused, paid } = answer;
  const accountId =
    typeof answer.accountId === 'number' ? String(answer.accountId) : answer.accountId;
  if (url === null && refused && typeof refused === 'object') {
    const { type, code } = refused as Record<string, unknown>;
    decide(
      failing(
        `Stripe refused to start a checkout in the sandbox: ${word(type) ?? 'no error type'}, ${word(code) ?? 'no error code'}.`,
      ),
      'checkout-not-started',
    );
  } else if (url === null) {
    decide(
      undecided('the app knows no plan to start a checkout for, and may be older than the plans.'),
      'checkout-not-started',
    );
  } else if (typeof url !== 'string' || !URL.canParse(url)) {
    decide(failing('Starting a checkout gave no address to go to.'), 'checkout-not-started');
  } else {
    decide(OK, 'checkout-not-started');
    const { protocol, hostname, pathname } = new URL(url);
    if (/\bcs_live_/.test(pathname)) {
      decide(
        failing('The app started a checkout of the live Stripe account in a test environment.'),
        'checkout-not-hosted',
      );
      return result;
    }
    decide(
      protocol === 'https:' && hostname === CHECKOUT_HOST
        ? OK
        : failing(
            `Starting a checkout leads to ${hostname || 'no host'} and not to Stripe's page.`,
          ),
      'checkout-not-hosted',
    );
  }
  if (typeof accountId !== 'string' || !accountId || typeof paid !== 'boolean') {
    decide(
      failing(`${BILLING_CHECK_PATH} does not say which account it made and whether it is paid.`),
      'paywall-silent',
    );
    return result;
  }
  decide(paid ? failing('A new account counts as paid before anybody paid.') : OK, 'paywall-open');
  if (paid) return result;

  // The webhook

  /** Null: it does not say, which is decided already. */
  const isPaid = async (): Promise<boolean | null> => {
    const status = await ask({ step: 'status', accountId });
    if ('none' in status) {
      decide(status.none, 'paywall-silent');
      return null;
    }
    const value = status.status === 200 ? parsed(status)?.paid : undefined;
    if (typeof value === 'boolean') {
      decide(OK, 'paywall-silent');
      return value;
    }
    decide(
      failing(
        `The step "status" of ${BILLING_CHECK_PATH} does not say whether an account is paid.`,
      ),
      'paywall-silent',
    );
    return null;
  };
  const subscription = sandboxSubscription(plan, accountId, Math.floor(now() / 1000));
  const event = () => eventOf('customer.subscription.created', subscription);

  const forged = await post(
    STRIPE_WEBHOOK_PATH,
    event(),
    `whsec_${randomBytes(32).toString('hex')}`,
  );
  if ('none' in forged) {
    decide(forged.none, 'webhook-missing', 'webhook-unverified', 'event-does-not-unlock');
    return result;
  }
  if (notThere(forged.status)) {
    decide(missing(`The app has no webhook at ${STRIPE_WEBHOOK_PATH}.`), 'webhook-missing');
    return result;
  }
  decide(OK, 'webhook-missing');
  // Whatever it answered: an app can store the event first and refuse it afterwards. The
  // signed event says something only for an account that is not paid yet.
  await pause(deps.pauseMs ?? STATUS_PAUSE_MS);
  const opened = await isPaid();
  if (opened === null) return result;
  decide(
    opened
      ? failing('An event with a wrong signature turned an account to paid, so anybody can.')
      : forged.status !== 400
        ? failing(
            `The webhook answered ${forged.status} to an event with a wrong signature instead of refusing it with 400. Paid access stayed locked, which alone does not demonstrate signature verification.`,
          )
        : OK,
    'webhook-unverified',
  );
  if (opened) return result;

  const signed = await post(STRIPE_WEBHOOK_PATH, event());
  if ('none' in signed) {
    decide(signed.none, 'event-does-not-unlock');
    return result;
  }
  if (signed.status >= 300) {
    decide(
      failing(
        `The webhook answered ${signed.status} to a correctly signed test subscription event, so paid access was not demonstrated. The webhook storage and the paywall read both need checking.`,
      ),
      'event-does-not-unlock',
      'paywall-not-seen-open',
    );
    return result;
  }
  // It may answer first and store afterwards.
  for (let i = 0; i < STATUS_TRIES; i++) {
    if (i > 0) await pause(deps.pauseMs ?? STATUS_PAUSE_MS);
    const opened = await isPaid();
    if (opened === null) return result;
    if (opened) {
      decide(OK, 'event-does-not-unlock', 'paywall-not-seen-open');
      return result;
    }
  }
  decide(
    failing(
      'A signed test subscription event did not turn the account to paid. Paid access stayed locked. The check cannot distinguish a webhook storage failure from a paywall read failure; neither behavior was demonstrated.',
    ),
    'event-does-not-unlock',
    'paywall-not-seen-open',
  );
  return result;
}
