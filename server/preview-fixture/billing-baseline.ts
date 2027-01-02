/**
 * Projects for the billing baseline (`billing/billing-baseline.ts`), each with a Stripe
 * account of the stand-in:
 *
 *   - `launch`: its first epic is planned with billing and waits for approval;
 *   - `missing_plan`: live, with three plans. The pricing page of its live site leaves out
 *     {@link PLAN_LEFT_OUT}. It is looked at after a deploy by hand;
 *   - `no_unlock`: sandbox alone. In its test environments a checkout starts, and a signed
 *     event does not turn an account to paid. Three environments follow each other within
 *     the first minutes after the boot, and each fails;
 *   - `complete`: live and sandbox, and everything is there.
 *
 * No site, environment or Stripe is asked. The job belongs to the live Hub, so the preview
 * runs it for these only.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readBillingCheck } from '../billing/billing-check-store.js';
import { BILLING_BASELINE } from '../billing/billing-baseline.js';
import { createBillingSiteChecks, type TestEnvironment } from '../billing/billing-site-watch.js';
import type { SandboxAnswer } from '../billing/billing-site-check.js';
import { listPlans } from '../billing/plan-catalog-store.js';
import { appPlans } from '../billing/plan-catalog.js';
import { reconcilePlans } from '../billing/plan-reconcile.js';
import { changePlans } from '../billing/price-change.js';
import { getStripeConnection, saveStripeConnection } from '../billing/stripe-connection-store.js';
import { sandboxWebhookSecret } from '../billing/stripe-app-env.js';
import { currentDbHandle, getDb } from '../db.js';
import { launchItemMark } from '../launch-plan-items.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import type { SiteAnswer } from '../security-audit/live-site/transport.js';
import type { BroadcastFn, Project } from '../types.js';
import {
  STRIPE_MODES,
  STRIPE_WEBHOOK_PATH,
  type StripeMode,
} from '../../shared/utils/billingConnection.js';
import type { AppPlans, PlanInput } from '../../shared/utils/billingPlans.js';
import { letOwnerDeploy } from './outreach.js';
import { standInAccount, standInKey } from './stripe-stand-in.js';

export const BILLING_PROJECTS = {
  launch: 'self-running-launch-billing',
  missing_plan: 'self-running-billing-missing-plan',
  no_unlock: 'self-running-billing-no-unlock',
  complete: 'self-running-billing-complete',
  never_unlocks: 'qa-billing-never-unlocks',
  read_error: 'qa-billing-paywall-read-error',
  product_fallback: 'qa-billing-product-fallback',
  signature_accepted: 'qa-billing-signature-accepted',
  signed_event_refused: 'qa-billing-signed-event-refused',
  no_subscription_plan: 'qa-billing-no-subscription-plan',
} as const;
export type SeedBilling = keyof typeof BILLING_PROJECTS;

export const PLAN_LEFT_OUT = 'Team';
const MODES: Record<SeedBilling, readonly StripeMode[]> = {
  launch: ['live'],
  missing_plan: ['live'],
  no_unlock: ['sandbox'],
  complete: STRIPE_MODES,
  never_unlocks: ['sandbox'],
  read_error: ['sandbox'],
  product_fallback: ['sandbox'],
  signature_accepted: ['sandbox'],
  signed_event_refused: ['sandbox'],
  no_subscription_plan: ['sandbox'],
};
const LIMITS = { lowest: 5, highest: 60, step: 10, everyDays: 30 };
const paid = (name: string, price: number): PlanInput => ({
  ...{ name, billing: 'month', price, currency: 'usd', trialDays: 14 },
  ...{ taxCode: 'txcd_10103001', limits: LIMITS },
});
const PLANS: readonly PlanInput[] = [
  { name: 'Starter', billing: 'free' } as PlanInput,
  paid('Pro', 20),
  paid(PLAN_LEFT_OUT, 45),
];
const DAY = 24 * 60 * 60_000;

type Send = <T>(method: 'GET' | 'POST', url: string, json?: unknown) => Promise<T>;

/** Adds what is missing. Before the launch of the project, whose plan depends on it. */
export async function seedBilling(
  project: Project,
  kind: SeedBilling,
  send: Send,
  now = Date.now(),
): Promise<void> {
  const key = { orgId: getActiveOrgId(), projectId: project.id };
  const userId = project.autonomy!.ownerUserId;
  const keepRemovedPlans =
    kind === 'no_subscription_plan' && !!readBillingCheck(getDb(), project.id, 'sandbox')?.cardId;
  const account = `billing${kind.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase())}`;
  for (const mode of MODES[kind]) {
    if (getStripeConnection(key, mode)) continue;
    saveStripeConnection({
      ...{ ...key, mode, accountId: standInAccount(mode, account), accountFrom: 'stripe' },
      ...{ hubKey: standInKey(mode, 'hub', account), appKey: standInKey(mode, 'app', account) },
      ...{ webhookSecret: null, connectedBy: userId, managedExpected: true },
      ...{ managedState: 'active', managedFrom: 'person', managedAt: now },
      ...{ now, nextCheckAt: now + DAY },
    });
  }
  const known = listPlans(key).map((p) => p.values.name);
  for (const plan of PLANS.filter((p) => !keepRemovedPlans && !known.includes(p.name!))) {
    const result = await changePlans({
      ...{ project, actor: { kind: 'person', name: 'Owner', userId } },
      command: { action: 'save', plan },
    });
    if (!result.ok) throw new Error(`[preview-fixture] ${project.id}: ${result.message}`);
  }
  await reconcilePlans(project, key);
  if (kind === 'launch') return;
  if (kind === 'missing_plan' || kind === 'complete') letOwnerDeploy(project.id);
  if (kind !== 'missing_plan') await seedTickets(project.id, send);
  if (kind === 'no_subscription_plan') await seedRemovedSubscriptionPlans(project);
  if (kind === 'signature_accepted') {
    await seedSignatureCheck(project, 'QA sandbox accepting a wrong signature without storing it');
  }
  if (kind === 'signed_event_refused') {
    await seedSignatureCheck(
      project,
      'QA sandbox refusing the correctly signed subscription event',
    );
  }
}

/** The tickets that brought every item, merged. */
async function seedTickets(projectId: string, send: Send): Promise<void> {
  const base = `/api/projects/${projectId}/board`;
  const { columns, cards } = await send<{
    columns: Array<{ id: string; name: string; cards?: Array<{ title: string }> }>;
    cards?: Array<{ title: string }>;
  }>('GET', base);
  const known = [...(cards ?? []), ...columns.flatMap((c) => c.cards ?? [])].map((c) => c.title);
  const columnId = columns.find((c) => c.name === 'Done')!.id;
  for (const { id, title } of BILLING_BASELINE.filter((i) => !known.includes(i.title))) {
    await send('POST', `${base}/cards`, {
      ...{ title, columnId, priority: 'medium' },
      description: `## Acceptance criteria\n\n- It works in the browser\n- ${title} (${launchItemMark(id)})`,
    });
  }
}

// The live sites

/** What the site of one of these projects answers, or null for any other address. */
export function billingAnswer(url: string): SiteAnswer | null {
  const { hostname, pathname, protocol } = new URL(url);
  const kind = (['missing_plan', 'complete'] as const).find((k) =>
    hostname.startsWith(`${BILLING_PROJECTS[k]}.`),
  );
  if (!kind || protocol !== 'https:') return null;
  const answer = (body: string, status = 200): SiteAnswer => ({
    ...{ status, cookies: [], body, headers: { 'content-type': 'text/html; charset=utf-8' } },
  });
  if (pathname === '/') return answer('<title>Shared lists</title><a href="/pricing">Pricing</a>');
  if (pathname !== '/pricing') return answer('Not found', 404);
  const key = { orgId: getActiveOrgId(), projectId: BILLING_PROJECTS[kind] };
  const { plans } = JSON.parse(appPlans(key, 'live')) as AppPlans;
  const shown = plans.filter((p) => kind === 'complete' || p.name !== PLAN_LEFT_OUT);
  return answer(
    `<!doctype html><html><head><title>Pricing</title></head><body><h1>Plans</h1>${shown
      .map((p) => `<section data-plan="${p.key}"><h2>${p.name}</h2></section>`)
      .join('')}</body></html>`,
  );
}

// The test environments

const ENVIRONMENT_MS = 60_000;
const ENVIRONMENTS = 3;
const firstAsked = new Map<string, number>();
const preparedEnvironments = new Map<string, TestEnvironment>();

/** One after another, as pull requests come. */
function standInEnvironments(projectId: string, now = Date.now()): TestEnvironment[] {
  const prepared = preparedEnvironments.get(projectId);
  if (prepared) return [prepared];
  if (projectId === BILLING_PROJECTS.no_subscription_plan) return [];
  if (!MODES_WITH_ENVIRONMENT.includes(projectId)) return [];
  const since = firstAsked.get(projectId) ?? now;
  firstAsked.set(projectId, since);
  const n = Math.min(Math.floor((now - since) / ENVIRONMENT_MS), ENVIRONMENTS - 1);
  const madeAt = since + n * ENVIRONMENT_MS;
  return [
    {
      ...{ id: `stand-in:${projectId}:${madeAt}`, madeAt },
      version: `pull request ${n + 1}, commit ${String(n + 1).repeat(7)}`,
      url: `http://${projectId}.invalid`,
    },
  ];
}
const MODES_WITH_ENVIRONMENT: readonly string[] = [
  BILLING_PROJECTS.no_unlock,
  BILLING_PROJECTS.complete,
  BILLING_PROJECTS.never_unlocks,
  BILLING_PROJECTS.read_error,
  BILLING_PROJECTS.product_fallback,
  BILLING_PROJECTS.signature_accepted,
];

const accounts = new Map<string, boolean>();
interface StoredSubscription {
  subscription: string;
  customer: string;
  status: string;
  price: string;
  product: string;
  periodEnd: number;
}
const subscriptions = new Map<string, StoredSubscription>();

/** The rows actually stored by the sandbox fallback, for fixture assertions. */
export const storedBillingSubscriptions = (projectId: string): StoredSubscription[] =>
  [...subscriptions].filter(([key]) => key.startsWith(`${projectId}:`)).map(([, row]) => row);

/** The synthetic subscription has no corresponding object in the sandbox stand-in. */
function retrieveSubscription(): never {
  throw Object.assign(new Error('No such subscription'), { status: 404, code: 'resource_missing' });
}

/** The app in those environments, as the baseline asks for it. */
export async function standInApp(
  url: string,
  body: string,
  signature: string,
): Promise<SandboxAnswer> {
  const { hostname, pathname } = new URL(url);
  const projectId = hostname.replace(/\.invalid$/, '');
  const key = { orgId: getActiveOrgId(), projectId };
  const secret = sandboxWebhookSecret(key);
  const catalog = JSON.parse(appPlans(key, 'sandbox')) as AppPlans;
  const [, t, v1 = ''] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature) ?? [];
  const own = createHmac('sha256', secret ?? '')
    .update(`${t}.${body}`)
    .digest('hex');
  const json = (value: object, status = 200) => ({ status, body: JSON.stringify(value) });
  if (!secret || v1.length !== own.length || !timingSafeEqual(Buffer.from(v1), Buffer.from(own))) {
    if (projectId === BILLING_PROJECTS.signature_accepted && pathname === STRIPE_WEBHOOK_PATH) {
      return json({ received: true });
    }
    return json({ error: 'signature' }, 400);
  }
  const { data } = JSON.parse(body) as {
    data: {
      object: {
        step?: string;
        accountId?: string;
        metadata?: { account_id?: string };
        id?: string;
        customer?: string;
        status?: string;
        livemode?: boolean;
        items?: {
          data?: Array<{ current_period_end?: number; price?: { id?: string; product?: string } }>;
        };
      };
    };
  };
  if (pathname === STRIPE_WEBHOOK_PATH) {
    if (projectId === BILLING_PROJECTS.signed_event_refused) {
      return json({ error: 'subscription event refused' }, 400);
    }
    let subscription: typeof data.object;
    try {
      subscription = retrieveSubscription();
    } catch (err) {
      const error = err as { status?: number; code?: string };
      if (catalog.mode !== 'sandbox' || error.status !== 404 || error.code !== 'resource_missing') {
        return json({ error: 'subscription could not be read' }, 500);
      }
      subscription = data.object;
    }
    const accountId = subscription.metadata?.account_id;
    const item = subscription.items?.data?.[0];
    const plan = catalog.plans.find(
      (p) => (p.billing === 'month' || p.billing === 'year') && p.priceId,
    );
    if (
      !accountId ||
      !subscription.id ||
      !subscription.customer ||
      !subscription.status ||
      subscription.livemode !== false ||
      !item?.current_period_end ||
      !plan?.priceId ||
      !plan.productId ||
      item.price?.id !== plan.priceId ||
      item.price?.product !== plan.productId
    ) {
      return json({ error: 'subscription fields do not match the sandbox plan' }, 400);
    }
    if (
      projectId !== BILLING_PROJECTS.no_unlock &&
      projectId !== BILLING_PROJECTS.never_unlocks &&
      projectId !== BILLING_PROJECTS.no_subscription_plan
    ) {
      subscriptions.set(`${projectId}:${accountId}`, {
        subscription: subscription.id,
        customer: subscription.customer,
        status: subscription.status,
        price: item.price.id,
        product: item.price.product,
        periodEnd: item.current_period_end,
      });
      accounts.set(accountId, subscription.status === 'active');
    }
    return json({ received: true });
  }
  if (data.object.step === 'status') {
    const { accountId = '' } = data.object;
    return json({
      accountId,
      paid: projectId !== BILLING_PROJECTS.read_error && accounts.get(accountId) === true,
    });
  }
  const accountId = `stand-in-${accounts.size + 1}`;
  accounts.set(accountId, false);
  return json({ accountId, paid: false, url: 'https://checkout.stripe.com/c/pay/cs_test_preview' });
}

/** The Hub's own checks of these projects, with the stand-ins above. */
export const previewBillingChecks = (broadcast: BroadcastFn): { tick: () => Promise<void> } =>
  createBillingSiteChecks({
    ...{ broadcast, pauseMs: 100, environments: standInEnvironments, post: standInApp },
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () =>
      (
        [
          'missing_plan',
          'no_unlock',
          'complete',
          'never_unlocks',
          'read_error',
          'product_fallback',
          'signature_accepted',
          'signed_event_refused',
          'no_subscription_plan',
        ] as const
      ).flatMap((kind) => findProject(BILLING_PROJECTS[kind]) ?? []),
  });

/** Pin a fresh environment after all keys, plans and completed tickets have been seeded. */
async function seedSignatureCheck(project: Project, version: string): Promise<void> {
  const db = getDb();
  const madeAt = Date.now() + 1;
  preparedEnvironments.set(project.id, {
    id: `stand-in:${project.id}:${madeAt}`,
    madeAt,
    version,
    url: `http://${project.id}.invalid`,
  });
  await previewBillingChecks(() => {}).tick();
  if (!readBillingCheck(db, project.id, 'sandbox')?.cardId) {
    throw new Error(`[preview-fixture] ${project.id}: the signature check did not file its card`);
  }
}

/** A decided fault followed by an undecided check, through the same stores and job as the app. */
async function seedRemovedSubscriptionPlans(project: Project): Promise<void> {
  const orgId = getActiveOrgId();
  const handle = currentDbHandle();
  const db = getDb();
  const key = { orgId, projectId: project.id };
  const environmentAt = (madeAt: number): TestEnvironment => ({
    id: `stand-in:${project.id}:${madeAt}`,
    madeAt,
    version: 'QA sandbox after the catalog change',
    url: `http://${project.id}.invalid`,
  });
  let environment = environmentAt(Date.now() + 1);
  const checks = createBillingSiteChecks({
    broadcast: () => {},
    pauseMs: 100,
    orgs: () => [{ orgId, handle, error: null }],
    projectsIn: () => [project],
    environments: () => [environment],
    post: standInApp,
  });
  if (!readBillingCheck(db, project.id, 'sandbox')?.cardId) {
    environment.version = 'QA sandbox before removing subscription plans';
    await checks.tick();
    if (!readBillingCheck(db, project.id, 'sandbox')?.cardId) {
      throw new Error(`[preview-fixture] ${project.id}: the failed check did not file its card`);
    }
  }
  for (const plan of listPlans(key).filter((p) => p.values.billing !== 'free')) {
    const result = await changePlans({
      project,
      orgId,
      actor: { kind: 'person', name: 'Owner', userId: project.autonomy!.ownerUserId },
      command: { action: 'archive', planId: plan.id },
    });
    if (!result.ok) throw new Error(`[preview-fixture] ${project.id}: ${result.message}`);
  }
  if (listPlans(key).some((p) => p.values.billing !== 'free')) {
    throw new Error(`[preview-fixture] ${project.id}: the paid plans were not archived`);
  }
  environment = environmentAt(Date.now() + 1);
  await checks.tick();
  const checked = readBillingCheck(db, project.id, 'sandbox');
  if (
    checked?.deploymentId !== environment.id ||
    !checked.unknown.stripe_checkout ||
    !checked.cardId
  ) {
    throw new Error(`[preview-fixture] ${project.id}: the undecided check did not retain its card`);
  }
  preparedEnvironments.set(project.id, environment);
}

/** At every start of the preview. */
export function startBillingChecks(broadcast: BroadcastFn): void {
  const checks = previewBillingChecks(broadcast);
  setInterval(() => void checks.tick(), 10_000).unref();
}
