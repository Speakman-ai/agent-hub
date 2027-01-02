import { appPlans } from '../billing/plan-catalog.js';
import type { AppPlans } from '../../shared/utils/billingPlans.js';
import '../test/setup.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { billingCheckStanding, billingStanding } from '../billing/billing-baseline.js';
import { readBillingCheck } from '../billing/billing-check-store.js';
import { BILLING_CARD_SOURCE } from '../billing/billing-site-watch.js';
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
const cards = (p: Project): KanbanCardRow[] =>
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
