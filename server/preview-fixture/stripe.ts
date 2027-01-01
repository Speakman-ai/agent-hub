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
 *   - `price-read-only`: connected and without a plan, with a Hub key that cannot write;
 *   - `key-gone`, `managed-off`: connected, and two daily checks found the fault.
 */
import { currentPrice, listPlans } from '../billing/plan-catalog-store.js';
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
  | 'price-read-only'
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
  if (kind in PREVIEW_STRIPE_KEYS || latestStripeRequest(key) || getStripeConnection(key, 'live'))
    return;
  const account = accountFor(project.id);
  const fault = APP_KEY[kind];
  const since = fault ? now - 3 * DAY : now;
  saveStripeConnection({
    ...{ ...key, mode: 'live', accountId: standInAccount('live', account) },
    ...{ accountFrom: 'stripe', webhookSecret: null, connectedBy: project.autonomy!.ownerUserId },
    hubKey: standInKey('live', 'hub', account, kind === 'price-read-only' ? 'readonly' : 'ok'),
    appKey: standInKey('live', 'app', account, fault),
    ...{ managedExpected: true, managedState: 'active', managedFrom: 'person' },
    ...{ managedAt: since, now: since, nextCheckAt: since + DAY },
  });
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
  if (kind === 'asked') {
    await deps.send('DELETE', `/api/projects/${project.id}/billing/connection/live`, undefined, {
      [AGENT_HUB_SESSION_ID_HEADER]: `${project.id}-payments`,
    });
  }
}

/** Twelve people subscribed to "Pro" at 20 USD before anything happened to its price. */
export const SEEDED_SUBSCRIBERS = 12;
const PRO: PlanInput = {
  ...{ name: 'Pro', billing: 'month', price: 20, currency: 'usd', trialDays: 14 },
  ...{ taxCode: 'txcd_10103001', limits: { lowest: 15, highest: 30, step: 5, everyDays: 30 } },
};

async function seedPrices(
  project: Project,
  kind: 'price-applied' | 'price-asked' | 'price-move',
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
  const account = getStripeConnection(key, 'live')!.accountId;
  standInSubscribers(currentPrice(plan.id, 'live', account)!.priceId, SEEDED_SUBSCRIBERS);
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
    await change('person', save(25, 'The app does more than it did.'));
    await change('product_owner', {
      ...{ action: 'move_subscribers', planId: plan.id },
      reason: 'Two prices for the same plan confuse people who ask for help.',
    });
  }
}
