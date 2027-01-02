/**
 * What the app of a self-running project needs to charge people, once a person connected a
 * Stripe account: a pricing page, Stripe's checkout, the customer portal, the webhook and a
 * paywall. This file is the whole list. An entry here becomes
 *
 *   - a requirement of the launch plan (`launch-plan-items.ts`), which a ticket has to
 *     deliver;
 *   - a row of the setup status (`setup-status/billing-baseline.ts`), which the product
 *     owner has to plan while it is missing;
 *   - a line of the operations report.
 *
 * Without an account none of them applies: the app is free, and the plan says so.
 *
 * Each text says what the checks look for (`billing-site-check.ts`). The rules follow
 * Stripe's docs as read on 2027-01-01; the pages are listed in
 * `docs/deployment/billing-baseline.md`.
 */
import type Database from 'better-sqlite3';
import { getDb, getStmts } from '../db.js';
import { isColumnCancelled, isColumnDone } from '../kanban-blockers.js';
import { registerLaunchPlanItem, type LaunchPlanContext } from '../launch-plan-items.js';
import { getActiveOrgId } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import { sqlMs } from '../security-live-version.js';
import type { KanbanEpicRow } from '../types.js';
import { BILLING_PLANS_ENV } from '../../shared/utils/billingPlans.js';
import {
  STRIPE_WEBHOOK_EVENTS,
  STRIPE_WEBHOOK_PATH,
} from '../../shared/utils/billingConnection.js';
import {
  BILLING_ITEM_IDS,
  checkKindOf,
  observedBillingFaults,
  readBillingCheck,
  type BillingCheckKind,
  type BillingItemId,
} from './billing-check-store.js';
import { accountOf, leadingMode } from './plan-catalog.js';
import {
  STRIPE_MANAGED_PAYMENTS,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
} from './stripe-app-env.js';
import { STRIPE_VERSION } from './stripe-client.js';
import { STRIPE_REFUSAL_FORMAT, stripeRefusalLine } from './stripe-refusal-line.js';

/** Where the checks find what they cannot guess. */
export const PRICING_PATH = '/pricing';
/** On the element of each plan of the pricing page, with the plan's `key`. */
export const PLAN_ATTRIBUTE = 'data-plan';
/** Only in a test environment. */
export const BILLING_CHECK_PATH = '/api/billing/check';
export const BILLING_CHECK_EVENT = 'agent_hub.billing_check';
/** What a subscription carries so that the webhook knows whose it is. */
export const ACCOUNT_METADATA = 'account_id';

/** Subscription fields the app stores or uses to associate the record with its account. */
export const SUBSCRIPTION_STORED_FIELDS = {
  account: `metadata.${ACCOUNT_METADATA}`,
  customer: 'customer',
  subscription: 'id',
  status: 'status',
  price: 'items.data.0.price.id',
  product: 'items.data.0.price.product',
  periodStart: 'items.data.0.current_period_start',
  periodEnd: 'items.data.0.current_period_end',
  cancelAt: 'cancel_at',
  cancelAtPeriodEnd: 'cancel_at_period_end',
  endedAt: 'ended_at',
} as const;

export interface BillingItem {
  id: BillingItemId;
  title: string;
  /** What to build and what a check looks for. Markdown. */
  text: string;
  /** What an app that has it must not lose. */
  keep: string;
}

const list = (...lines: string[]): string => lines.join('\n');

const refusalRule = (session: 'checkout' | 'portal'): string =>
  `- When Stripe answers the request with an error (HTTP 4xx), the user is told that it did not work and to try later, and the server prints one line to its standard output, with nothing before or after it, also not by a logger: \`${STRIPE_REFUSAL_FORMAT}\`. Here the session is \`${session}\`. The type and code are \`error.type\` and \`error.code\` of Stripe's answer as they are, for example \`${stripeRefusalLine({ session, status: 400, type: 'invalid_request_error', code: null })}\`. The line holds no customer data: no name, mail address, id or message. Agent Hub reads it to tell the owner. A test covers it.`;

export const BILLING_BASELINE: readonly BillingItem[] = [
  {
    id: 'pricing_page',
    title: 'Pricing page from the plan catalog',
    text: list(
      `A page at \`${PRICING_PATH}\` that shows every plan the app sells to a visitor who is not signed in. The landing page links to it.`,
      '',
      `- The plans come from the variable \`${BILLING_PLANS_ENV}\`, one line of JSON that Agent Hub sets: \`{"mode":"live","plans":[{"key":"team","name":"Team","billing":"month","amount":2000,"currency":"usd","trialDays":14,"productId":"prod_1","priceId":"price_1"}]}\`. \`mode\` is \`live\` or \`sandbox\`. \`billing\` is \`free\`, \`month\`, \`year\` or \`once\`. \`amount\` is in the smallest unit of the currency, and some currencies, such as \`jpy\`, have no decimals.`,
      '- It is read when the app starts, never during the build. No name, price or plan is written into the code: the owner and Agent Hub change them without a code change.',
      `- The server sends the page as HTML with each plan's name, price, billing period and trial. The element of a plan has \`${PLAN_ATTRIBUTE}="<key of the plan>"\`. A plan without a \`priceId\` is shown too, without a button to buy it. An empty list or variable means that the app is free, and the page says so.`,
      '- A free plan or a trial exists, so that sign-up never requires a card. Sign-up makes an account at once and never leads through a checkout. An account without a paid plan has the free level of the app. What that includes, and what a paid plan adds, is on the page.',
      `- The compose file passes the variables on, under \`environment\` of the service: \`${BILLING_PLANS_ENV}: \${${BILLING_PLANS_ENV}:-}\`, \`${STRIPE_SECRET_KEY}: \${${STRIPE_SECRET_KEY}:-}\`, \`${STRIPE_WEBHOOK_SECRET}: \${${STRIPE_WEBHOOK_SECRET}:-}\`, \`${STRIPE_MANAGED_PAYMENTS}: \${${STRIPE_MANAGED_PAYMENTS}:-off}\`. They are not listed under \`secrets:\` of deploy.yaml.`,
      '- Agent Hub checks after each production deploy: the page answers 200 without sign-in and has every plan. It starts no checkout there.',
    ),
    keep: `\`${PRICING_PATH}\` shows every plan of \`${BILLING_PLANS_ENV}\` without sign-in, each in an element with \`${PLAN_ATTRIBUTE}\`, and no price is written into the code. Sign-up never requires a card.`,
  },
  {
    id: 'stripe_checkout',
    title: "Stripe's hosted Checkout",
    text: list(
      "A signed-in user picks a paid plan on the pricing page. The server creates a Stripe Checkout Session and redirects to its `url`, the whole string with what follows `#`. The checkout page is Stripe's own, at `checkout.stripe.com`: no card form in the app, no embedded checkout, no Stripe Elements, and no checkout on a domain of the app. Stripe Managed Payments does not support those, and the app never sees or stores card data.",
      '',
      `- \`POST https://api.stripe.com/v1/checkout/sessions\` with \`${STRIPE_SECRET_KEY}\` and the header \`Stripe-Version: ${STRIPE_VERSION}\`. It is a restricted key for starting Checkout and portal sessions and reading subscriptions and customers. The app never creates or changes products or prices and never refunds.`,
      `- **Managed Payments is turned on for each session**: \`managed_payments[enabled]=true\` whenever \`${STRIPE_MANAGED_PAYMENTS}\` is \`on\`. Leave the parameter out only when it is \`off\`, which happens in test environments.`,
      '- `mode` is `subscription` for a plan billed by `month` or `year`, and `payment` for `once`. `line_items[0][price]` is the `priceId` of the plan and `line_items[0][quantity]` is 1. `success_url` is a page of the app with `?session_id={CHECKOUT_SESSION_ID}`, `cancel_url` the pricing page.',
      `- So that the webhook knows who paid: \`client_reference_id\` and \`metadata[${ACCOUNT_METADATA}]\` are the id of the account, and for a subscription also \`subscription_data[metadata][${ACCOUNT_METADATA}]\`. \`customer\` is the stored Stripe customer of the account, or \`customer_email\` its address when there is none. \`subscription_data[trial_period_days]\` is \`trialDays\` when that is above 0.`,
      '- Managed Payments takes these over, so do not send them: `automatic_tax`, `tax_id_collection`, `payment_method_types`, `payment_method_configuration`, `adaptive_pricing`, `invoice_creation`, `subscription_data[invoice_settings]`, `subscription_data[default_tax_rates]`, `customer_update[name]`, `customer_update[address]`, `custom_text[submit]`, shipping and anything of Connect.',
      '- **Subscriptions start only through Checkout.** The app never creates one over the API. An account that has a running subscription gets the customer portal instead of a second checkout.',
      '- Coming back from Checkout proves nothing by itself. The page at `success_url` has the server read that session from Stripe, makes sure its `client_reference_id` is the signed-in account, and hands the subscription or purchase to the same function the webhook uses (see the webhook). Stripe sends no events to test environments, so there this is how a real test purchase unlocks the app.',
      refusalRule('checkout'),
      `- For Agent Hub's check in test environments: \`POST ${BILLING_CHECK_PATH}\`. It exists only when \`mode\` of \`${BILLING_PLANS_ENV}\` is \`sandbox\` and answers 404 in production. It needs no sign-in or CSRF token and is signed like a webhook of Stripe: verify the header \`Stripe-Signature\` over the raw body with \`${STRIPE_WEBHOOK_SECRET}\` and answer 400 when it is wrong. The body is \`{"id":"evt_...","object":"event","type":"${BILLING_CHECK_EVENT}","data":{"object":{"step":"checkout"}}}\`. For the step \`checkout\` it makes a new free account as sign-up does, starts a checkout of the first \`month\` or \`year\` plan that has a \`priceId\` for it, with the same function as the button, and answers 200 with \`{"accountId":"...","url":"...","paid":false}\`. When Stripe refuses the session, \`url\` is null and \`refused\` is \`{"type":"...","code":"..."}\`. The step \`status\` is part of the paywall.`,
      '- Agent Hub checks in pull request and QA environments, with sandbox keys: that step answers with a page of Stripe. It never starts a checkout in production.',
    ),
    keep: `Paid plans are bought only on Stripe's hosted Checkout, with Managed Payments turned on for each session. Nothing else starts a subscription, and the app has no card form. A refused session prints the line \`${STRIPE_REFUSAL_FORMAT}\`. \`${BILLING_CHECK_PATH}\` stays, and answers only in test environments.`,
  },
  {
    id: 'customer_portal',
    title: 'Customer portal for cancel and plan change',
    text: list(
      'An account that has or had a subscription gets a link such as "Manage your plan". The server creates a session of Stripe\'s customer portal and redirects to its `url`. People cancel, change the plan, change the card and see invoices there, and the app has no pages of its own for that.',
      '',
      `- \`POST https://api.stripe.com/v1/billing_portal/sessions\` with \`customer\` and \`return_url\`, the key and the version header as for Checkout. \`customer\` is the one stored for the signed-in account and never comes from the request. A session ends after a few minutes, so it is made on the click and not kept.`,
      '- The portal follows the settings the owner saved in the Stripe Dashboard, in the sandbox apart from the live account. The app sends no `configuration`. Cancelling is on by default there. Changing the plan is off until the owner lists the plans, so the app says "Manage your plan" and promises no more.',
      '- A cancelled subscription usually runs to the end of the paid time. Until then its status stays `active` and `cancel_at` or `cancel_at_period_end` is set. The app shows the date and keeps the paid features on until the subscription really ended.',
      '- When the user comes back to `return_url`, the server reads the subscription from Stripe with the function the webhook uses. In a test environment, which gets no events, that is how a change arrives.',
      refusalRule('portal'),
      '- Agent Hub cannot check this by itself, because the portal opens only for somebody who has paid. Tests in the repository cover it with a stand-in for Stripe.',
    ),
    keep: "People cancel and change their plan in Stripe's customer portal, which an account with a subscription can open. The app never changes a subscription itself.",
  },
  {
    id: 'stripe_webhook',
    title: 'Webhook that keeps who has paid',
    text: list(
      `\`POST ${STRIPE_WEBHOOK_PATH}\` takes Stripe's events and keeps the subscription status of each account. **The webhook is the source of truth for who has paid**, not the redirect back from Checkout and nothing a browser says.`,
      '',
      `- It needs no sign-in and no CSRF token. It verifies the header \`Stripe-Signature\` over the raw, unchanged body with \`${STRIPE_WEBHOOK_SECRET}\`, best with \`webhooks.constructEvent\` of Stripe's library: HMAC SHA-256 over \`<t>.<body>\`, only the scheme \`v1\`, any one of several \`v1\` values, compared in constant time, at most 5 minutes old. Without a valid signature, or while the variable is empty, it answers 400 and changes nothing.`,
      `- The events: ${STRIPE_WEBHOOK_EVENTS.map((e) => `\`${e}\``).join(', ')}. Any other gets a 200 and nothing else.`,
      '- **Events come twice, late and out of order, and Stripe says not to order them by `created`.** So an event only says which subscription to look at. One function reads that subscription from Stripe (`GET /v1/subscriptions/<id>`) and stores what it says now. It does so for one subscription at a time: before it asks Stripe it takes a lock on the id of the subscription, such as an advisory lock of Postgres, and it lets go after the write. Doing it again stores the same, so nothing is counted or sent twice.',
      '- It answers 2xx quickly, and 500 when Stripe or the database could not be reached, because then Stripe sends the event again for up to three days.',
      `- Only where \`mode\` is \`sandbox\` and Stripe answers 404 \`resource_missing\` for the subscription, it stores the object of the event, whose signature was verified. That is how the test event of Agent Hub works. In production such an event changes nothing.`,
      `- Stored per account: the Stripe customer, the subscription, its status, its price and product, and when it ends. The account is \`metadata.${ACCOUNT_METADATA}\` of the subscription. One that names no account is logged by its id and answered with 200. For a plan billed \`once\`, \`checkout.session.completed\` with \`payment_status\` \`paid\` or \`no_payment_required\` stores the purchase by the id of the session, with its account, price and product, for the paywall to read. The event does not hold the price: the app reads the session from Stripe with \`expand[]=line_items\`. While it is still \`unpaid\`, the app reads the session again when the user opens the page of their plan.`,
      `- Subscription fields for that record: ${Object.values(SUBSCRIPTION_STORED_FIELDS)
        .map((path) => `\`${path}\``)
        .join(
          ', ',
        )}. The \`0\` names the first subscription item. Billing periods belong to the item in the configured Stripe API version.`,
      '- The migration only adds the table. The version before keeps working with it, as the rule for migrations asks.',
      '- No card data is stored, and keys, signatures and whole events are never logged.',
      '- Agent Hub checks in pull request and QA environments: an event with a wrong signature changes nothing, and a correctly signed test event `customer.subscription.created` turns an account to paid within a few seconds.',
    ),
    keep: `\`${STRIPE_WEBHOOK_PATH}\` verifies Stripe's signature and alone decides who has paid, with the subscription as Stripe has it now. It can take every event twice and in any order.`,
  },
  {
    id: 'paywall',
    title: 'Paywall that reads the stored status',
    text: list(
      'At least one feature needs a paid plan, and the pricing page says which. One function on the server says what an account may use, from what the webhook stored: the subscription status and the one-time purchases.',
      '',
      '- The server asks that function in every request of a paid feature and refuses without a plan, for example with 402 and a link to the pricing page. Hiding a button is only on top of that. No request waits for Stripe.',
      '- An account is paid by a subscription that is `trialing`, `active` or `past_due`, since Stripe is still trying to collect then. One that is `incomplete`, `incomplete_expired`, `unpaid`, `canceled` or `paused` does not count.',
      '- **It is paid by a stored purchase of a plan billed `once` as well, without any subscription.** That purchase opens the features of its plan and does not end by itself, also when a subscription of the same account ends. A checkout whose payment is still `unpaid` opens nothing. An account with both has what either plan gives. A plan that is bought already is not offered for sale to that account again.',
      `- Which plan it is follows from the stored price of the subscription or purchase in \`${BILLING_PLANS_ENV}\`. A price that is not in the list is an earlier one of the same plan, which is found by its \`productId\`. Somebody who pays an old price keeps the plan.`,
      '- With neither, the account keeps the free level or its trial. It is never locked out of its own data and never has to give a card to go on.',
      `- The step \`status\` of \`POST ${BILLING_CHECK_PATH}\` (see Checkout; its object is \`{"step":"status","accountId":"..."}\`) answers 200 with \`{"accountId":"...","paid":true}\` or \`false\`, from this same function.`,
      '- Agent Hub checks in pull request and QA environments: a new account is not paid, and it is once its test event arrived. A test in the repository covers that the paid feature is refused before and answers after, and is refused again after `canceled`. Where the list can have a plan billed `once`, tests cover that too: an account without a subscription gets the feature after its paid purchase, not while the payment is `unpaid`, and keeps it when a subscription ends.',
    ),
    keep: 'Paid features are refused on the server without a paid plan, by what the webhook stored: a running subscription, or a paid one-time purchase, which needs no subscription. An account without either keeps the free level.',
  },
];

export const billingTitle = (id: BillingItemId): string =>
  BILLING_BASELINE.find((i) => i.id === id)!.title;

export const isBillingItem = (id: string): id is BillingItemId =>
  (BILLING_ITEM_IDS as readonly string[]).includes(id);

/** Whether the app is to charge at all: a person connected an account, live or sandbox. */
export const billingWanted = (key: ProjectKey): boolean => leadingMode(key) !== null;

// How an item stands

/** A ticket is done a moment before or after the deploy of its own merge is recorded. */
const MERGE_SLACK_MS = 60_000;
const marksItem = (id: BillingItemId): RegExp => new RegExp(`(?:launch|setup):${id}(?![a-z0-9_])`);

interface ItemTickets {
  /** When the first ticket that brings it was done, or null. */
  doneAt: number | null;
  /** One waits or is worked on. */
  open: boolean;
}

/** The tickets of the board that name each item. Cancelled ones do not count. */
function ticketsOf(db: Database.Database, projectId: string): Record<BillingItemId, ItemTickets> {
  const cards = db
    .prepare(
      `SELECT c.description, c.completed_at, c.updated_at, k.name AS column_name
         FROM kanban_cards c
         JOIN kanban_boards b ON b.id = c.board_id
         JOIN kanban_columns k ON k.id = c.column_id
        WHERE b.project_id = ?
          AND (c.description LIKE '%launch:%' OR c.description LIKE '%setup:%')`,
    )
    .all(projectId) as Array<{
    description: string;
    completed_at: string | null;
    updated_at: string;
    column_name: string;
  }>;
  const of = (id: BillingItemId): ItemTickets => {
    const own = cards.filter(
      (c) => marksItem(id).test(c.description) && !isColumnCancelled(c.column_name),
    );
    const done = own
      .filter((c) => isColumnDone(c.column_name))
      .map((c) => sqlMs(c.completed_at ?? c.updated_at));
    return {
      doneAt: done.length > 0 ? Math.min(...done) : null,
      open: own.length > done.length,
    };
  };
  return Object.fromEntries(BILLING_ITEM_IDS.map((id) => [id, of(id)])) as Record<
    BillingItemId,
    ItemTickets
  >;
}

/**
 * The items a version made at `at` has to have, because their tickets were merged by then.
 * What a check misses of the others is not wrong, only not there yet.
 */
export function builtBy(db: Database.Database, projectId: string, at: number): Set<BillingItemId> {
  const tickets = ticketsOf(db, projectId);
  return new Set(
    BILLING_ITEM_IDS.filter((id) => {
      const { doneAt } = tickets[id];
      return doneAt !== null && doneAt <= at + MERGE_SLACK_MS;
    }),
  );
}

/** How an item stands. Only `ready` was seen by a check, and `unknown` says neither. */
export interface BillingStanding {
  id: BillingItemId;
  title: string;
  state: 'ready' | 'missing' | 'failing' | 'unknown' | 'not_needed';
  reason: string;
  /** An epic has to bring or repair it. */
  toBring: boolean;
}

const FREE =
  'No Stripe account is connected, so the app is free and charges nobody. That is fine as it is.';
/** Looks in a row that leave an item undecided before its row asks for a person. */
const UNDECIDED_LOOKS = 3;
const WHERE: Record<BillingCheckKind, string> = {
  live: 'on the live site',
  sandbox: 'in a test environment',
};

const READY_EVIDENCE: Partial<Record<BillingItemId, string>> = {
  pricing_page: 'read a public HTML pricing page listing every catalog plan',
  stripe_checkout:
    'received a hosted sandbox checkout address from the app. This does not check the refusal log line or a completed payment',
  stripe_webhook:
    'saw the wrong signature refused with 400 and no paid access, then a signed subscription event accepted and paid access unlock',
  paywall:
    'saw a new account locked, still locked after the wrong signature, and unlocked after the signed subscription event',
};

/** Every item, from the last checks and the tickets. Of a self-running project only. */
export function billingStanding(db: Database.Database, key: ProjectKey): BillingStanding[] {
  const wanted = billingWanted(key);
  const tickets = wanted ? ticketsOf(db, key.projectId) : null;
  return BILLING_BASELINE.map(({ id, title }): BillingStanding => {
    const as = (state: BillingStanding['state'], reason: string, toBring = false) => ({
      ...{ id, title, state, reason, toBring },
    });
    if (!tickets) return as('not_needed', FREE);
    const { doneAt, open } = tickets[id];
    const kind = checkKindOf(id);
    const check = kind && readBillingCheck(db, key.projectId, kind);
    const unknown = check?.unknown[id];
    const faults = check ? observedBillingFaults(check).filter((f) => f.item === id) : [];
    if (faults.length > 0) {
      const state = faults.some((f) => f.state === 'failing' && !f.notClaimed)
        ? 'failing'
        : 'missing';
      const also = unknown ? [`The last check could not look at all of it: ${unknown.reason}`] : [];
      return as(state, [...new Set(faults.map((f) => f.text)), ...also].join(' '), true);
    }
    if (kind && check && !unknown) {
      return as('ready', `The last check ${WHERE[kind]} (${check.version}) ${READY_EVIDENCE[id]}.`);
    }
    const unresolved = check?.faults.some((f) => f.item === id) ?? false;
    if (unknown && (doneAt !== null || unresolved)) {
      const looks = unknown.deploys ?? 0;
      return as(
        'unknown',
        `The last check could not tell: ${unknown.reason}${looks >= UNDECIDED_LOOKS ? ` That was so the last ${looks} times, so somebody has to look at it by hand.` : ''}`,
        unresolved,
      );
    }
    if (doneAt === null) {
      return open
        ? as('missing', 'A ticket for it is on the board and not done yet.')
        : as('missing', 'A Stripe account is connected, and no epic has brought this yet.', true);
    }
    if (!kind) {
      return as(
        'unknown',
        'Its ticket is done. Agent Hub cannot see whether it works, because the portal opens only for somebody who has paid. Try it once by hand.',
      );
    }
    return as(
      'unknown',
      kind === 'sandbox' && accountOf(key, 'sandbox') === null
        ? 'Its ticket is done. Checkouts are tried in test environments only, and no Stripe sandbox is connected.'
        : `Its ticket is done. Not seen yet ${WHERE[kind]}.`,
    );
  });
}

/** How the last look of one kind ended. */
export interface BillingCheckStanding {
  state: 'ready' | 'missing' | 'unknown' | 'not_needed';
  reason: string;
}

const WHEN: Record<BillingCheckKind, string> = {
  live: 'It looks at the pricing page after each production deploy that proved healthy.',
  sandbox:
    'It starts a checkout and sends a signed test event in the newest pull request or QA environment.',
};

export function billingCheckStanding(
  db: Database.Database,
  key: ProjectKey,
  kind: BillingCheckKind,
): BillingCheckStanding {
  if (!billingWanted(key)) return { state: 'not_needed', reason: FREE };
  if (kind === 'sandbox' && accountOf(key, 'sandbox') === null) {
    return { state: 'not_needed', reason: 'No Stripe sandbox is connected, so there is no test.' };
  }
  const check = readBillingCheck(db, key.projectId, kind);
  if (!check) return { state: 'unknown', reason: `It has not run yet. ${WHEN[kind]}` };
  const ran = `Last run ${new Date(check.checkedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${check.version}:`;
  const open = Object.values(check.unknown).flatMap((u) => (u ? [u.reason] : []));
  const faults = observedBillingFaults(check);
  if (faults.length > 0) {
    const texts = [...new Set(faults.map((f) => f.text))].join(' ');
    return { state: 'missing', reason: `${ran} not passed. ${texts}` };
  }
  if (open.length > 0) {
    return {
      state: 'unknown',
      reason: `${ran} it could not tell. ${[...new Set(open)].join(' ')}`,
    };
  }
  return { state: 'ready', reason: `${ran} passed.` };
}

// In a plan

const keyOf = ({ project }: LaunchPlanContext): ProjectKey => ({
  orgId: getActiveOrgId(),
  projectId: project.id,
});

BILLING_BASELINE.forEach((item, i) =>
  registerLaunchPlanItem({
    ...{ id: item.id, kind: 'requirement', title: item.title, order: 200 + i * 10 },
    applies: (ctx) => billingWanted(keyOf(ctx)),
    text: () => item.text,
    keep: (ctx) => {
      const now = billingStanding(getDb(), keyOf(ctx)).find((s) => s.id === item.id)!;
      return now.toBring
        ? `The app lacks this. ${now.reason} What it has to be:\n\n${item.text}`
        : item.keep;
    },
  }),
);

registerLaunchPlanItem({
  id: 'payments',
  kind: 'rule',
  title: 'Payments',
  order: 62,
  applies: (ctx) => billingWanted(keyOf(ctx)),
  text: () =>
    `The owner connected a Stripe account, with Stripe as the seller (Managed Payments). It is the one exception to **Secrets and accounts**: Agent Hub gives the app \`${STRIPE_SECRET_KEY}\`, \`${STRIPE_WEBHOOK_SECRET}\`, \`${STRIPE_MANAGED_PAYMENTS}\` and \`${BILLING_PLANS_ENV}\`, in production for the live account and in test environments for the sandbox. Without a key the app starts and works, and offers nothing to buy. Subscriptions start only through Stripe's hosted Checkout, and the webhook is the source of truth for who has paid. No agent looks for the keys, prints them or calls Stripe from a test.`,
});

registerLaunchPlanItem({
  id: 'no_payments',
  kind: 'rule',
  title: 'Payments',
  order: 62,
  applies: (ctx) => !billingWanted(keyOf(ctx)),
  text: () =>
    'No Stripe account is connected to this project, so the app is free. Plan no ticket for a pricing page, a checkout, a customer portal, a payment webhook or a paywall, and nothing that asks for a card. Agent Hub writes the reason into the description of the first epic. Once a person connects an account, the next epic brings these.',
});

const NO_BILLING = '**Billing is left out**';

/** Say in the epic why it has no billing. Once, and only while that is so. */
export function noteNoBilling(key: ProjectKey, epicId: string): void {
  if (billingWanted(key)) return;
  const { description } = getStmts().getKanbanEpic.get(epicId) as KanbanEpicRow;
  if (description?.includes(NO_BILLING)) return;
  const note = `${NO_BILLING}\n\nNo Stripe account is connected to this project, so the app launches free: no ticket brings a pricing page, a checkout, a customer portal, a payment webhook or a paywall. Once a person connects an account in Project settings, Payments, the next epic brings them.`;
  getDb()
    .prepare('UPDATE kanban_epics SET description = ? WHERE id = ?')
    .run([description?.trimEnd(), note].filter(Boolean).join('\n\n'), epicId);
}

const SETTINGS_OF_STRIPE = new RegExp(
  `\\b(?:${[STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_MANAGED_PAYMENTS].join('|')})\\b`,
);

/** Why these tickets may not be built: they bring billing and no account is connected. */
export function unwantedBilling(
  key: ProjectKey,
  cards: ReadonlyArray<{ title: string; description: string | null }>,
): string | null {
  if (billingWanted(key)) return null;
  const found = cards.filter(
    ({ description }) =>
      SETTINGS_OF_STRIPE.test(description ?? '') ||
      BILLING_ITEM_IDS.some((id) => marksItem(id).test(description ?? '')),
  );
  return found.length > 0
    ? `No Stripe account is connected, so there is nothing to charge with. Take these tickets out: ${found.map((c) => `"${c.title}"`).join(', ')}.`
    : null;
}
