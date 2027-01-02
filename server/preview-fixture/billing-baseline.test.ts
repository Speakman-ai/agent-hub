import { appPlans } from '../billing/plan-catalog.js';
import type { AppPlans } from '../../shared/utils/billingPlans.js';
import '../test/setup.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { billingCheckStanding, billingStanding } from '../billing/billing-baseline.js';
import { readBillingCheck, type BillingCheckRecord } from '../billing/billing-check-store.js';
import { BILLING_CARD_SOURCE } from '../billing/billing-site-watch.js';
import { listAppliedPlanChanges } from '../billing/plan-catalog-store.js';
import { setStripeTransport } from '../billing/stripe-client.js';
import { getDb, getStmts } from '../db.js';
import { launchPlanProblem } from '../launch-run-plan.js';
import { getLaunchRun } from '../launch-run-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import type { KanbanCardRow, Project } from '../types.js';
import { createUser } from '../users-store.js';
import {
  BILLING_PROJECTS,
  PLAN_LEFT_OUT,
  billingAnswer,
  previewBillingChecks,
  seedBilling,
  storedBillingSubscriptions,
  type SeedBilling,
} from './billing-baseline.js';
import { seedLaunchRun } from './launch-runs.js';
import { stripeStandIn } from './stripe-stand-in.js';

vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  return { ...real, resolveOwnerUserId: () => 'billing-owner' };
});

/** Every check as it was stored, oldest first, with the cards and the catalog of that moment. */
const stored = vi.hoisted(
  () =>
    [] as Array<{
      projectId: string;
      check: BillingCheckRecord;
      cards: KanbanCardRow[];
      plans: string[];
    }>,
);
vi.mock('../billing/billing-check-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../billing/billing-check-store.js')>();
  const saveBillingCheck: typeof real.saveBillingCheck = (db, projectId, kind, record) => {
    real.saveBillingCheck(db, projectId, kind, record);
    stored.push({
      projectId,
      check: real.readBillingCheck(db, projectId, kind)!,
      cards: cards({ id: projectId }),
      plans: sandboxPlans(projectId),
    });
  };
  return { ...real, saveBillingCheck };
});

let request: Awaited<ReturnType<typeof getRequest>>;
beforeAll(async () => {
  request = await getRequest();
  createUser({ id: 'billing-owner', username: 'billing-owner', passwordHash: 'x' });
  createMembership('billing-owner', getActiveOrgId(), 'Owner');
  setStripeTransport(stripeStandIn);
}, 60_000);
afterAll(() => vi.useRealTimers());

const send = async <T>(method: string, url: string, json?: unknown): Promise<T> => {
  const res = await (method === 'GET' ? request.get(url) : request.post(url).send(json as object));
  expect(res.status, `${url}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body as T;
};
async function seeded(kind: SeedBilling): Promise<Project> {
  const id = BILLING_PROJECTS[kind];
  await createProject({ id, name: id });
  await createAgent({ projectId: id, id: `${id}-dev`, role: 'dev' });
  const project = findProject(id)!;
  project.autonomy = autonomy({ ownerUserId: 'billing-owner' });
  for (let n = 0; n < 2; n++) await seedBilling(project, kind, send);
  return project;
}
const keyOf = (p: Project) => ({ orgId: getActiveOrgId(), projectId: p.id });
const sandboxPlans = (projectId: string): string[] =>
  (JSON.parse(appPlans({ orgId: getActiveOrgId(), projectId }, 'sandbox')) as AppPlans).plans.map(
    (p) => `${p.name}: ${p.billing}`,
  );
const cards = (p: Pick<Project, 'id'>): KanbanCardRow[] =>
  getDb()
    .prepare(
      `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
        WHERE b.project_id = ? AND c.source_type = ?`,
    )
    .all(p.id, BILLING_CARD_SOURCE) as KanbanCardRow[];

it('has a launch whose plan with billing the Hub would take', async () => {
  const project = await seeded('launch');
  await seedLaunchRun({
    ...{ send: send as never, project, kind: 'approval', agentId: `${project.id}-dev` },
    live: 'a'.repeat(40),
  });
  const epicId = getLaunchRun(project.id)!.epic_id!;
  expect(launchPlanProblem({ project, description: 'D', publicUrl: null }, epicId)).toBeNull();
  const tickets = getStmts().getKanbanCardsByEpic.all(epicId) as KanbanCardRow[];
  const checkout = tickets.find((t) => t.description?.includes('launch:stripe_checkout'))!;
  expect(checkout.description).toContain('AGENT_HUB_STRIPE_REFUSED');
});

it('has one app that passes in its test environments, and one that fails with one card', async () => {
  const [complete, noUnlock] = [await seeded('complete'), await seeded('no_unlock')];
  const checks = previewBillingChecks(() => {});
  const start = Date.now() + 1000;
  const environments = new Set<string>();
  for (const minutes of [0, 1, 2, 3]) {
    vi.useFakeTimers({ now: start + minutes * 60_000, toFake: ['Date'] });
    await checks.tick();
    environments.add(readBillingCheck(getDb(), noUnlock.id, 'sandbox')!.deploymentId);
  }
  expect(environments.size).toBe(3);
  expect(billingCheckStanding(getDb(), keyOf(complete), 'sandbox').state).toBe('ready');
  expect(cards(complete)).toEqual([]);
  expect(cards(noUnlock)).toHaveLength(1);
  expect(cards(noUnlock)[0]!.description).toContain('did not turn the account to paid');
  expect(billingStanding(getDb(), keyOf(complete)).map((s) => s.state)).not.toContain('missing');
}, 60_000);

it('has a pricing page that leaves out one plan, and one that has them all', async () => {
  const project = await seeded('missing_plan');
  const page = (id: string) => billingAnswer(`https://${id}.apps.example.com/pricing`)!.body;
  expect(page(project.id)).toContain('Pro');
  expect(page(project.id)).not.toContain(PLAN_LEFT_OUT);
  expect(page(BILLING_PROJECTS.complete)).toContain(PLAN_LEFT_OUT);
  expect(billingAnswer('https://other.apps.example.com/pricing')).toBeNull();
});

it('generates the three approved readiness cases through the checker and sandbox fallback', async () => {
  vi.useRealTimers();
  const never = await seeded('never_unlocks');
  const readError = await seeded('read_error');
  const fallback = await seeded('product_fallback');
  await previewBillingChecks(() => {}).tick();
  for (const project of [never, readError]) {
    const standing = billingStanding(getDb(), keyOf(project));
    expect(standing.find((s) => s.id === 'paywall')!.state).toBe('failing');
    expect(standing.find((s) => s.id === 'stripe_webhook')!.state).toBe('failing');
    expect(cards(project)).toHaveLength(1);
    expect(cards(project)[0]!.description).toContain('setup:paywall');
    expect(cards(project)[0]!.description).toContain('setup:stripe_webhook');
    expect(cards(project)[0]!.description).toContain('Paid access stayed locked');
  }
  expect(storedBillingSubscriptions(never.id)).toEqual([]);
  expect(storedBillingSubscriptions(readError.id)).toHaveLength(1);
  const stored = storedBillingSubscriptions(fallback.id);
  expect(stored).toHaveLength(1);
  const catalog = JSON.parse(appPlans(keyOf(fallback), 'sandbox')) as AppPlans;
  const selected = catalog.plans.find((p) => p.billing === 'month')!;
  expect(stored[0]).toMatchObject({ price: selected.priceId, product: selected.productId });
  expect(stored[0]!.price).not.toBe(stored[0]!.product);
  expect(billingCheckStanding(getDb(), keyOf(fallback), 'sandbox').state).toBe('ready');
  for (const id of ['stripe_checkout', 'stripe_webhook', 'paywall']) {
    expect(billingStanding(getDb(), keyOf(fallback)).find((s) => s.id === id)!.state).toBe('ready');
  }
  expect(cards(fallback)).toEqual([]);
}, 60_000);

it('finds only the accepted wrong signature, at both seedings and with one card', async () => {
  vi.useRealTimers();
  const project = await seeded('signature_accepted');
  const checks = stored.filter((s) => s.projectId === project.id);
  expect(checks).toHaveLength(2);
  const [first, second] = checks as [(typeof checks)[0], (typeof checks)[0]];
  expect(second.check.versionAt).toBeGreaterThan(first.check.versionAt);
  expect(second.check.deploymentId).not.toBe(first.check.deploymentId);
  for (const { check } of checks) {
    expect(check.faults).toEqual([
      {
        item: 'stripe_webhook',
        code: 'webhook-unverified',
        state: 'failing',
        text: expect.stringContaining(
          'The webhook answered 200 to an event with a wrong signature instead of refusing it with 400.',
        ),
        observed: true,
      },
    ]);
    expect(check.unknown).toEqual({});
  }
  const [card] = first.cards;
  expect(card).toMatchObject({ id: first.check.cardId, source_id: first.check.deploymentId });
  expect(card!.description).toContain(first.check.faults[0]!.text);
  expect(card!.description).toContain('setup:stripe_webhook');
  expect(card!.description).not.toContain('setup:paywall');
  expect(second.check.cardId).toBe(card!.id);
  expect(cards(project)).toEqual([card]);
  const states = Object.fromEntries(
    billingStanding(getDb(), keyOf(project)).map((s) => [s.id, s.state]),
  );
  expect(states).toMatchObject({
    stripe_checkout: 'ready',
    stripe_webhook: 'failing',
    paywall: 'ready',
  });
}, 60_000);

it('keeps earlier faults and their card once no subscription plan is left to test', async () => {
  vi.useRealTimers();
  const project = await seeded('no_subscription_plan');
  const checks = stored.filter((s) => s.projectId === project.id);
  // The first seeding finds the faults and then removes the plans; the second looks once more.
  expect(checks).toHaveLength(3);
  const [failed, ...undecided] = checks as [(typeof checks)[0], ...typeof checks];

  expect(failed.plans).toEqual(['Starter: free', 'Pro: month', 'Team: month']);
  const text = expect.stringContaining('did not turn the account to paid');
  expect(failed.check.faults).toEqual([
    {
      ...{ item: 'stripe_webhook', code: 'event-does-not-unlock' },
      ...{ state: 'failing', text, observed: true },
    },
    {
      ...{ item: 'paywall', code: 'paywall-not-seen-open' },
      ...{ state: 'failing', text, observed: true },
    },
  ]);
  expect(failed.check.unknown).toEqual({});
  const [card] = failed.cards;
  expect(card).toMatchObject({ id: failed.check.cardId, source_id: failed.check.deploymentId });
  expect(card!.description).toContain(failed.check.faults[0]!.text);
  expect(card!.description).toContain('setup:stripe_webhook');
  expect(card!.description).toContain('setup:paywall');

  let before = failed;
  for (const [i, now] of undecided.entries()) {
    expect(now.plans).toEqual(['Starter: free']);
    expect(now.check.versionAt).toBeGreaterThan(before.check.versionAt);
    expect(now.check.checkedAt).toBeGreaterThan(before.check.checkedAt);
    expect(now.check.deploymentId).not.toBe(before.check.deploymentId);
    const unknown = {
      reason: expect.stringContaining('no complete subscription plan'),
      deploys: i + 1,
    };
    expect(now.check.unknown).toEqual({
      stripe_checkout: unknown,
      stripe_webhook: unknown,
      paywall: unknown,
    });
    expect(now.check.faults).toEqual(
      failed.check.faults.map((fault) => ({ ...fault, observed: false })),
    );
    expect(now.check.cardId).toBe(card!.id);
    // The whole row: neither moved, closed nor rewritten.
    expect(now.cards).toEqual([card]);
    before = now;
  }

  // Seeding again does not bring the plans back only to remove them once more.
  const changesSince = (since: number) =>
    listAppliedPlanChanges(keyOf(project), since, Number.MAX_SAFE_INTEGER);
  expect(changesSince(failed.check.versionAt)).not.toEqual([]);
  expect(changesSince(undecided[0]!.check.versionAt)).toEqual([]);
  expect(readBillingCheck(getDb(), project.id, 'sandbox')).toEqual(before.check);
  expect(sandboxPlans(project.id)).toEqual(['Starter: free']);
  expect(cards(project)).toEqual([card]);
  expect(billingCheckStanding(getDb(), keyOf(project), 'sandbox').state).toBe('unknown');
}, 60_000);
