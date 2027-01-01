import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { setStripeTransport } from '../billing/stripe-client.js';
import { checkKeys } from '../billing/stripe-key-check.js';
import { readBillingConnection } from '../billing/stripe-connection.js';
import { getOrgsDb } from '../orgs.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import { PREVIEW_STRIPE_KEYS, seedStripe, startStripeStandIn, type SeedStripe } from './stripe.js';
import { stripeStandIn } from './stripe-stand-in.js';

beforeAll(async () => {
  await getRequest();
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

it('names every key in the feature map, and each does what its name says', async () => {
  const map = readFileSync(
    path.join(import.meta.dirname, '../../.agent-hub/features.yaml'),
    'utf8',
  );
  for (const keys of Object.values(PREVIEW_STRIPE_KEYS)) {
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
