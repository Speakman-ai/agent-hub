/**
 * Projects for the Payments settings. Stripe is a stand-in (`stripe-stand-in.ts`), so no
 * key here opens anything. The accounts of the first four are not connected, and each has
 * keys of its own ({@link PREVIEW_STRIPE_KEYS}), because one account in two projects asks
 * for a confirmation:
 *
 *   - `connect`, `refused`, `sandbox`, `masked`: nothing connected;
 *   - `asked`: connected, and an agent asked to disconnect it, which waits for the Owner;
 *   - `price-applied`, `price-asked`, `price-move`: connected, with one plan inside limits. Its
 *     product owner changed the price, asked for one above the highest, or asked to move the
 *     people who pay an earlier one;
 *   - `price-replaced`: its live account took the place of another, and the price changed once in
 *     each. Its product owner asked to move the people who pay the earlier one of the second;
 *   - `slow-live`, `slow-sandbox`: one plan inside limits, in a live account or only in a sandbox,
 *     where every further write is answered after two minutes ({@link PREVIEW_STRIPE_KEYS_MEANWHILE}
 *     connect another account in that time);
 *   - `price-read-only`: connected and without a plan, with a Hub key that cannot write;
 *   - `key-gone`, `managed-off`: connected, and two daily checks found the fault.
 */
import { currentPrice, listPlans } from '../billing/plan-catalog-store.js';
import { reconcilePlans } from '../billing/plan-reconcile.js';
import { changePlans, type PlanActor } from '../billing/price-change.js';
import { setStripeTransport } from '../billing/stripe-client.js';
import { createStripeConnectionWatch } from '../billing/stripe-connection-watch.js';
import {
  getStripeConnection,
  latestStripeRequest,
  saveStripeConnection,
} from '../billing/stripe-connection-store.js';
import { AGENT_HUB_SESSION_ID_HEADER } from '../kanban-caller-session.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import type { BroadcastFn, Project } from '../types.js';
import { getUserById } from '../users-store.js';
import { STRIPE_MODES } from '../../shared/utils/billingConnection.js';
import type { PlanCommand, PlanInput } from '../../shared/utils/billingPlans.js';
import {
  standInAccount,
  standInKey,
  standInSubscribers,
  stripeStandIn,
  type StandInVariant,
} from './stripe-stand-in.js';

export type SeedStripe =
  | 'connect'
  | 'refused'
  | 'sandbox'
  | 'masked'
  | 'asked'
  | 'price-applied'
  | 'price-asked'
  | 'price-move'
  | 'price-replaced'
  | 'price-read-only'
  | 'slow-live'
  | 'slow-sandbox'
  | 'key-gone'
  | 'managed-off';

const DAY = 24 * 60 * 60_000;

/** The account in the keys of each project, as the feature map names them. */
const accountFor = (projectId: string): string =>
  projectId
    .replace(/^self-running-payments-/, '')
    .replace(/-(.)/g, (_, letter: string) => letter.toUpperCase());

export const PREVIEW_STRIPE_KEYS = {
  connect: {
    hub: standInKey('live', 'hub', 'connect'),
    app: standInKey('live', 'app', 'connect'),
  },
  refused: {
    hub: standInKey('live', 'hub', 'refused'),
    app: standInKey('live', 'app', 'refused'),
    hubWithPayouts: standInKey('live', 'hub', 'refused', 'payouts'),
    hubWithTransfers: standInKey('live', 'hub', 'refused', 'transfers'),
    hubWithoutDisputes: standInKey('live', 'hub', 'refused', 'partial'),
    appWithoutPortal: standInKey('live', 'app', 'refused', 'partial'),
  },
  sandbox: {
    hub: standInKey('live', 'hub', 'sandbox'),
    app: standInKey('live', 'app', 'sandbox'),
    sandboxHub: standInKey('sandbox', 'hub', 'sandbox'),
    sandboxApp: standInKey('sandbox', 'app', 'sandbox'),
  },
  masked: {
    hub: standInKey('live', 'hub', 'masked'),
    app: standInKey('live', 'app', 'masked'),
  },
} as const;

/** Of a live account whose Hub key cannot write, for the two projects with a slow one. */
export const PREVIEW_STRIPE_KEYS_MEANWHILE = {
  'slow-live': {
    hub: standInKey('live', 'hub', 'other', 'readonly'),
    app: standInKey('live', 'app', 'other'),
  },
  'slow-sandbox': {
    hub: standInKey('live', 'hub', 'newlive', 'readonly'),
    app: standInKey('live', 'app', 'newlive'),
  },
} as const;

/** Before any project is made. */
export const startStripeStandIn = (): void => void setStripeTransport(stripeStandIn);

const APP_KEY: Partial<Record<SeedStripe, StandInVariant>> = {
  'key-gone': 'gone',
  'managed-off': 'unmanaged',
};

type Send = (
  method: 'DELETE',
  url: string,
  json?: unknown,
  headers?: Record<string, string>,
) => Promise<unknown>;

/** Adds what is missing. What QA disconnected stays so until the container is new. */
export async function seedStripe(
  project: Project,
  kind: SeedStripe,
  deps: { broadcast: BroadcastFn; send: Send },
  now = Date.now(),
): Promise<void> {
  const key = { orgId: getActiveOrgId(), projectId: project.id };
  if (kind in PREVIEW_STRIPE_KEYS || latestStripeRequest(key)) return;
  if (STRIPE_MODES.some((mode) => getStripeConnection(key, mode))) return;
  const account = accountFor(project.id);
  const fault = APP_KEY[kind];
  const since = fault ? now - 3 * DAY : now;
  const mode = kind === 'slow-sandbox' ? 'sandbox' : 'live';
  const connect = (to: string, hub: StandInVariant = 'ok') =>
    saveStripeConnection({
      ...{ ...key, mode, accountId: standInAccount(mode, to) },
      ...{ accountFrom: 'stripe', webhookSecret: null, connectedBy: project.autonomy!.ownerUserId },
      ...{ hubKey: standInKey(mode, 'hub', to, hub), appKey: standInKey(mode, 'app', to, fault) },
      ...{ managedExpected: true, managedState: 'active', managedFrom: 'person' },
      ...{ managedAt: since, now: since, nextCheckAt: since + DAY },
    });
  connect(account, kind === 'price-read-only' ? 'readonly' : 'ok');
  if (fault) {
    // Two rounds of the daily check, which find the same and tell it once.
    for (const at of [now - 2 * DAY, now - DAY + 60_000]) {
      await createStripeConnectionWatch({
        findProject,
        now: () => at,
        projectViewers: () => [],
        notify: (event) => handleBroadcastForNotifications(event, { broadcast: deps.broadcast }),
      }).tick();
    }
  }
  if (kind === 'price-applied' || kind === 'price-asked' || kind === 'price-move') {
    await seedPrices(project, kind);
  }
  if (kind === 'price-replaced') {
    await seedPrices(project, kind, () => connect(`${account}Second`));
  }
  if (kind === 'slow-live' || kind === 'slow-sandbox') {
    await seedPrices(project, kind);
    connect(account, 'slow');
  }
  if (kind === 'asked') {
    await deps.send('DELETE', `/api/projects/${project.id}/billing/connection/live`, undefined, {
      [AGENT_HUB_SESSION_ID_HEADER]: `${project.id}-payments`,
    });
  }
}

/** Twelve people subscribed to "Pro" at 20 USD before anything happened to its price. */
export const SEEDED_SUBSCRIBERS = 12;
/** And three at 24 USD in the account that took the place of that one. */
export const SEEDED_SUBSCRIBERS_SECOND = 3;
const PRO: PlanInput = {
  ...{ name: 'Pro', billing: 'month', price: 20, currency: 'usd', trialDays: 14 },
  ...{ taxCode: 'txcd_10103001', limits: { lowest: 15, highest: 30, step: 5, everyDays: 30 } },
};

async function seedPrices(
  project: Project,
  kind: Extract<SeedStripe, `price-${string}` | `slow-${string}`>,
  replaceAccount = () => {},
): Promise<void> {
  const key = { orgId: getActiveOrgId(), projectId: project.id };
  const change = async (kindOf: PlanActor['kind'], command: PlanCommand) => {
    const person = kindOf === 'person';
    const userId = person ? project.autonomy!.ownerUserId : null;
    const name = person
      ? ((userId && getUserById(userId)?.username) ?? 'a person')
      : `${project.name} Product owner`;
    const result = await changePlans({ project, actor: { kind: kindOf, name, userId }, command });
    if (!result.ok) throw new Error(`[preview-fixture] ${project.id}: ${result.message}`);
  };
  await change('person', { action: 'save', plan: PRO });
  const plan = listPlans(key)[0]!;
  if (kind === 'slow-live' || kind === 'slow-sandbox') return;
  const subscribe = (count: number) => {
    const { accountId } = getStripeConnection(key, 'live')!;
    standInSubscribers(currentPrice(plan.id, 'live', accountId)!.priceId, count);
  };
  subscribe(SEEDED_SUBSCRIBERS);
  const save = (price: number, reason: string): PlanCommand => ({
    ...{ action: 'save', planId: plan.id, plan: { price }, reason },
  });
  if (kind === 'price-applied') {
    await change(
      'product_owner',
      save(24, 'Most trials end in a subscription, and nobody asked for a discount.'),
    );
  } else if (kind === 'price-asked') {
    await change('product_owner', save(40, 'Comparable apps ask between 45 and 60 USD.'));
  } else {
    if (kind === 'price-replaced') {
      const often: PlanCommand = {
        ...{ action: 'save', planId: plan.id, plan: { limits: { everyDays: 0 } } },
      };
      await change('person', often);
      await change('person', save(24, 'The app does more than it did.'));
      replaceAccount();
      await reconcilePlans(project, key);
      subscribe(SEEDED_SUBSCRIBERS_SECOND);
      await change('person', save(28, 'The new account has customers in more countries.'));
    } else await change('person', save(25, 'The app does more than it did.'));
    await change('product_owner', {
      ...{ action: 'move_subscribers', planId: plan.id },
      reason: 'Two prices for the same plan confuse people who ask for help.',
    });
  }
}
