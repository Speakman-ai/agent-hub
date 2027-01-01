/**
 * Projects for the Payments settings. Stripe is a stand-in (`stripe-stand-in.ts`), so no
 * key here opens anything. The accounts of the first four are not connected, and each has
 * keys of its own ({@link PREVIEW_STRIPE_KEYS}), because one account in two projects asks
 * for a confirmation:
 *
 *   - `connect`, `refused`, `sandbox`, `masked`: nothing connected;
 *   - `asked`: connected, and an agent asked to disconnect it, which waits for the Owner;
 *   - `key-gone`, `managed-off`: connected, and two daily checks found the fault.
 */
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
import {
  standInAccount,
  standInKey,
  stripeStandIn,
  type StandInVariant,
} from './stripe-stand-in.js';

export type SeedStripe =
  | 'connect'
  | 'refused'
  | 'sandbox'
  | 'masked'
  | 'asked'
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
    hubKey: standInKey('live', 'hub', account),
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
  if (kind === 'asked') {
    await deps.send('DELETE', `/api/projects/${project.id}/billing/connection/live`, undefined, {
      [AGENT_HUB_SESSION_ID_HEADER]: `${project.id}-payments`,
    });
  }
}
