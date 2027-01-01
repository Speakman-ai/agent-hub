import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { setStripeTransport } from '../billing/stripe-client.js';
import { readBillingPlans } from '../billing/plan-catalog.js';
import { checkKeys } from '../billing/stripe-key-check.js';
import { readBillingConnection } from '../billing/stripe-connection.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import { createUser } from '../users-store.js';
import {
  PREVIEW_STRIPE_KEYS,
  PREVIEW_STRIPE_KEYS_MEANWHILE,
  seedStripe,
  startStripeStandIn,
  type SeedStripe,
} from './stripe.js';
import { SLOW_WRITE_MS, standInKey, stripeStandIn } from './stripe-stand-in.js';

beforeAll(async () => {
  await getRequest();
  createUser({ id: 'owner', username: 'preview-owner', passwordHash: 'x' });
  createMembership('owner', getActiveOrgId(), 'Owner');
  startStripeStandIn();
}, 60_000);
afterAll(() => setStripeTransport(stripeStandIn)());

const send = vi.fn(async () => undefined);
async function seeded(kind: SeedStripe) {
  const id = `self-running-payments-${kind}`;
  await createProject({ id, name: id });
  const project = findProject(id)!;
  project.autonomy = autonomy({ ownerUserId: 'owner' });
  for (let n = 0; n < 2; n++) await seedStripe(project, kind, { broadcast: () => {}, send });
  return readBillingConnection(project, true);
}
const titles = () =>
  getOrgsDb().prepare('SELECT title FROM stripe_connection_notices ORDER BY rowid').pluck().all();

it('starts with nothing connected where a case connects it', async () => {
  for (const kind of ['connect', 'refused', 'sandbox', 'masked'] as const) {
    expect(await seeded(kind)).toMatchObject({ live: null, sandbox: null, request: null });
  }
});

it('has one notice per fault, though the daily check ran twice', async () => {
  expect((await seeded('key-gone')).live).toMatchObject({ state: 'broken' });
  expect((await seeded('managed-off')).live).toMatchObject({
    ...{ state: 'working', managedPayments: { state: 'off' } },
  });
  expect(titles()).toEqual([
    'self-running-payments-key-gone: a Stripe key stopped working',
    'self-running-payments-managed-off: Managed Payments is turned off',
  ]);
});

it('has an account an agent asked to disconnect', async () => {
  expect((await seeded('asked')).live).toMatchObject({ state: 'working' });
  expect(send).toHaveBeenCalledWith(
    'DELETE',
    '/api/projects/self-running-payments-asked/billing/connection/live',
    undefined,
    expect.anything(),
  );
});

const plansOf = (kind: SeedStripe) =>
  readBillingPlans(findProject(`self-running-payments-${kind}`)!, true);

it('has a price the product owner changed, one that waits, and people to move', async () => {
  await seeded('price-applied');
  expect(plansOf('price-applied')).toMatchObject({
    plans: [{ values: { amount: 2400 }, earlier: [{ amount: 2000, subscribers: 12 }] }],
    changes: [{ state: 'applied', allowedBy: null }, { kind: 'create' }],
  });
  await seeded('price-asked');
  expect(plansOf('price-asked')).toMatchObject({
    ...{ plans: [{ values: { amount: 2000 } }], changes: [{ state: 'waiting' }, {}] },
  });
  await seeded('price-move');
  expect(plansOf('price-move')).toMatchObject({
    plans: [{ values: { amount: 2500 }, earlier: [{ subscribers: 12 }] }],
    changes: [{ kind: 'move_subscribers', state: 'waiting' }, {}, {}],
  });
});

it('has a replaced account, where only its own subscribers are shown and asked about', async () => {
  await seeded('price-replaced');
  expect(plansOf('price-replaced')).toMatchObject({
    plans: [{ values: { amount: 2800 }, earlier: [{ amount: 2400, subscribers: 3 }] }],
    changes: [
      { kind: 'move_subscribers', state: 'waiting', previousAccount: false },
      {},
      {},
      {},
      {},
    ],
  });
  const details = getOrgsDb()
    .prepare("SELECT details FROM approval_requests WHERE target LIKE '%price-replaced%'")
    .pluck()
    .all();
  expect(details).toEqual([expect.stringContaining('another price: 3 at 24 USD per month.')]);
});

it('has a plan in a live account and one in a sandbox that answer late', async () => {
  expect(await seeded('slow-live')).toMatchObject({ live: { state: 'working' }, sandbox: null });
  expect(await seeded('slow-sandbox')).toMatchObject({ live: null, sandbox: {} });
  for (const kind of ['slow-live', 'slow-sandbox'] as const) {
    expect(plansOf(kind)).toMatchObject({
      plans: [{ values: { name: 'Pro', amount: 2000 } }],
      changes: [{ state: 'applied' }],
    });
  }
  vi.useFakeTimers();
  try {
    let answered = false;
    const request = {
      ...({ method: 'POST', path: '/v1/products/x', params: {} } as const),
      key: standInKey('live', 'hub', 'slowLive', 'slow'),
    };
    void stripeStandIn(request).then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(SLOW_WRITE_MS - 1);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('has a Hub key that passes the check and cannot write', async () => {
  expect((await seeded('price-read-only')).live).toMatchObject({ state: 'working' });
  expect(plansOf('price-read-only').plans).toEqual([]);
});

it('names every key in the feature map, and each does what its name says', async () => {
  const map = readFileSync(
    path.join(import.meta.dirname, '../../.agent-hub/features.yaml'),
    'utf8',
  );
  const all = [PREVIEW_STRIPE_KEYS, PREVIEW_STRIPE_KEYS_MEANWHILE].flatMap((k) => Object.values(k));
  for (const keys of all) {
    for (const key of Object.values(keys)) expect(map, key).toContain(key);
    expect((await checkKeys(keys)).result).toBe('working');
  }
  const { refused } = PREVIEW_STRIPE_KEYS;
  const problemsOf = async (over: object) => (await checkKeys({ ...refused, ...over })).problems;
  expect(await problemsOf({ hub: refused.hubWithPayouts })).toMatchObject([
    { permission: 'Payouts' },
  ]);
  expect(await problemsOf({ hub: refused.hubWithTransfers })).toMatchObject([
    { permission: 'Transfers' },
  ]);
  expect(await problemsOf({ hub: refused.hubWithoutDisputes })).toMatchObject([
    { key: 'hub', what: 'missing', permission: 'Payment Disputes' },
  ]);
  expect(await problemsOf({ app: refused.appWithoutPortal })).toMatchObject([
    { key: 'app', what: 'missing', permission: 'Customer Portal' },
  ]);
});
