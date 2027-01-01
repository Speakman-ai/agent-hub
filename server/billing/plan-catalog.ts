/**
 * The plans of a self-running project: what other modules read of them, and how the app
 * gets them. Changes are in `price-change.ts`, and `plan-reconcile.ts` brings Stripe and
 * the app in line with the catalog.
 *
 *   - {@link planOfPrice}: the plan behind a Stripe price, also one that is no longer sold
 *   - {@link withPlans}, {@link withProductionPlans}: the app's `BILLING_PLANS`
 *   - {@link readBillingPlans}: what the settings show
 *
 * The app reads its list when it starts. Between a price change and the next deploy it goes
 * on selling the old price, which is therefore archived in Stripe only once no running
 * version has it.
 *
 * One account decides: the live one once it is connected, and the sandbox until then
 * ({@link leadingMode}). A change counts when that account confirmed it, and every other
 * connected account is made to match afterwards. Which account decides can change while
 * Stripe answers, so whoever wrote something asks {@link stillDecides} before the answer
 * counts.
 *
 * Plans and limits outlive an account. Prices, products and numbers of subscribers belong
 * to one: another that takes its place gets its own, and those of before are shown only
 * while their account is connected.
 */
import { getActiveOrgId } from '../orgs.js';
import type { ProductionAppPlan } from '../preview/production-app-plan.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import {
  getCurrentInstanceId,
  getInstance,
  listProjectInstances,
  loadPlan,
  type ProductionInstance,
} from '../preview/production-environment-store.js';
import type { Project } from '../types.js';
import { getUserById } from '../users-store.js';
import {
  BILLING_PLANS_ENV,
  nextPriceChangeAt,
  planChangeText,
  type AppPlan,
  type AppPlans,
  type BillingPlansResponse,
  type PlanAppState,
  type PlanChangeWire,
  type PlanWire,
} from '../../shared/utils/billingPlans.js';
import { STRIPE_MODES, type StripeMode } from '../../shared/utils/billingConnection.js';
import { stripeFor, stripeStatus } from './stripe-connection.js';
import {
  appCatalog,
  currentPrice,
  findPrice,
  getPlan,
  getRef,
  listPlanChanges,
  listPlans,
  listPrices,
  noteAppCatalog,
  purgePlans,
  type Plan,
  type PlanChange,
} from './plan-catalog-store.js';
import type { PlanAccount } from './plan-stripe.js';

// Accounts

/** The connected account of a mode, also while its keys have a problem. */
export function accountOf(key: ProjectKey, mode: StripeMode): string | null {
  const status = stripeStatus(key, mode);
  return status.connected ? status.accountId : null;
}

/** The mode of the account that decides, or null while nothing is connected. */
export const leadingMode = (key: ProjectKey): StripeMode | null =>
  (['live', 'sandbox'] as const).find((mode) => accountOf(key, mode) !== null) ?? null;

/** Whether the project still has this account in this mode, whatever its keys are. */
export const isConnected = (key: ProjectKey, at: Pick<PlanAccount, 'mode' | 'accountId'>) =>
  accountOf(key, at.mode) === at.accountId;

/** Whether what this account did still settles a change. */
export const stillDecides = (key: ProjectKey, at: Pick<PlanAccount, 'mode' | 'accountId'>) =>
  leadingMode(key) === at.mode && isConnected(key, at);

/** Confirmed by, or about the subscribers of, an account the project no longer has. */
export const isOfPreviousAccount = (c: PlanChange): boolean =>
  c.accountId !== null && STRIPE_MODES.every((mode) => accountOf(c, mode) !== c.accountId);

export function openAccount(
  key: ProjectKey,
  mode: StripeMode,
): { ok: true; account: PlanAccount } | { ok: false; reason: string } {
  const client = stripeFor(key, mode);
  return client.ok
    ? { ok: true, account: { mode, accountId: client.accountId, stripe: client.stripe } }
    : client;
}

// For other modules

export interface PlanOfPrice {
  planId: string;
  /** What the app's code knows the plan by. */
  key: string;
  name: string;
  amount: number;
  currency: string;
  billing: string;
  /** False for an earlier price that people may still pay, and for any of a previous account. */
  current: boolean;
  accountId: string;
  /** The project no longer has the account. Keep what was paid there out of today's figures. */
  previousAccount: boolean;
}

/** The plan a Stripe price belongs to, or null when this project did not make that price. */
export function planOfPrice(
  key: ProjectKey,
  mode: StripeMode,
  priceId: string,
): PlanOfPrice | null {
  const price = findPrice(mode, priceId);
  const plan = price && getPlan(key, price.planId);
  if (!price || !plan) return null;
  const { amount, currency, billing, accountId } = price;
  const previousAccount = !isConnected(key, price);
  return {
    ...{ planId: plan.id, key: plan.key, name: plan.values.name, amount, currency, billing },
    current: price.current && plan.archivedAt === null && !previousAccount,
    ...{ accountId, previousAccount },
  };
}

// What the app gets

/** The list as an app in this mode gets it, in one line. */
export function appPlans(key: ProjectKey, mode: StripeMode): string {
  const accountId = accountOf(key, mode);
  const plans = listPlans(key).map((plan): AppPlan => {
    const { name, trialDays, ...v } = plan.values;
    const price = accountId && currentPrice(plan.id, mode, accountId);
    return {
      ...{ key: plan.key, name, trialDays },
      // What the price charges, should this account be behind the catalog.
      billing: price ? price.billing : v.billing,
      amount: price ? price.amount : v.amount,
      currency: price ? price.currency : v.currency,
      productId: price ? getRef(plan.id, mode, accountId).productId : null,
      priceId: price ? price.priceId : null,
    };
  });
  return JSON.stringify({ mode, plans } satisfies AppPlans);
}

const hasPlans = (key: ProjectKey): boolean =>
  listPlans(key).length > 0 || leadingMode(key) !== null;

/**
 * What a production build gets instead: valid, and empty. The app reads the list when it
 * starts, so that a page made during the build cannot keep an old price.
 */
export const PLANS_PLACEHOLDER = '{"mode":"live","plans":[],"note":"agent-hub-billing-plans"}';

export function withPlansPlaceholder(
  key: ProjectKey,
  env: Record<string, string>,
): Record<string, string> {
  return hasPlans(key) ? { ...env, [BILLING_PLANS_ENV]: PLANS_PLACEHOLDER } : env;
}

/** For the production host that starts `instanceId`. Keeps what that version was given. */
export function withProductionPlans(
  key: ProjectKey,
  instanceId: string,
  plan: ProductionAppPlan,
  now = Date.now(),
): ProductionAppPlan {
  const holds = (env: Record<string, string>) =>
    Object.values(env).some((v) => v.includes(PLANS_PLACEHOLDER));
  if (!plan.services.some((s) => holds(s.env))) return plan;
  const catalog = appPlans(key, 'live');
  noteAppCatalog(key, instanceId, catalog, now);
  return {
    ...plan,
    services: plan.services.map((s) => ({
      ...s,
      env: Object.fromEntries(
        Object.entries(s.env).map(([name, value]) => [
          name,
          value.replaceAll(PLANS_PLACEHOLDER, () => catalog),
        ]),
      ),
    })),
  };
}

/** The variables of a pull request or QA environment, which sell in the sandbox. */
export function withTestPlans(
  project: Pick<Project, 'id' | 'autonomy'>,
  env: Record<string, string>,
  orgId: () => string = getActiveOrgId,
): Record<string, string> {
  if (!project.autonomy) return env;
  const key = { orgId: orgId(), projectId: project.id };
  return hasPlans(key) ? { ...env, [BILLING_PLANS_ENV]: appPlans(key, 'sandbox') } : env;
}

// What runs

const open = (i: ProductionInstance | null): i is ProductionInstance =>
  i !== null && i.endedAt === null && i.stopRequestedAt === null && !i.purge;

/** The version visitors get, when it is up. */
export function liveInstance(key: ProjectKey): ProductionInstance | null {
  const id = getCurrentInstanceId(key.orgId, key.projectId);
  const instance = id ? getInstance(id) : null;
  return open(instance) && instance.state === 'live' ? instance : null;
}

/** Whether its compose file passes the list on to a service. */
function readsPlans(instance: ProductionInstance): boolean {
  if (appCatalog(instance.id) !== null) return true;
  if (!instance.hasPlan) return false;
  try {
    return loadPlan(instance.id).services.some((s) => BILLING_PLANS_ENV in s.env);
  } catch {
    // Stored with a key this Hub no longer has. Its next deploy settles it.
    return false;
  }
}

export function appState(key: ProjectKey): PlanAppState {
  const instance = liveInstance(key);
  if (!instance) return 'none';
  if (!readsPlans(instance)) return 'unread';
  return appCatalog(instance.id) === appPlans(key, 'live') ? 'current' : 'behind';
}

/** Whether a version that runs, or is kept to go back to, was given this text. */
export const isGivenToApp = (key: ProjectKey, text: string): boolean =>
  listProjectInstances(key.orgId, key.projectId).some(
    (i) => open(i) && appCatalog(i.id)?.includes(text),
  );

// What the settings show

function stripeWire(key: ProjectKey, plan: Plan, mode: StripeMode): PlanWire['stripe']['live'] {
  if (plan.values.billing === 'free') return { state: 'none', priceId: null, detail: null };
  const accountId = accountOf(key, mode);
  if (!accountId) return { state: 'off', priceId: null, detail: null };
  const ref = getRef(plan.id, mode, accountId);
  const price = currentPrice(plan.id, mode, accountId);
  const priceId = price?.priceId ?? null;
  if (ref.problem) return { state: 'problem', priceId, detail: ref.problem };
  return {
    state: isInStripe(plan, mode, accountId) ? 'applied' : 'pending',
    priceId,
    detail: null,
  };
}

/** Whether the account has the plan as the catalog says. */
export function isInStripe(plan: Plan, mode: StripeMode, accountId: string): boolean {
  const { values } = plan;
  const price = currentPrice(plan.id, mode, accountId);
  return (
    price !== null &&
    price.amount === values.amount &&
    price.currency === values.currency &&
    price.billing === values.billing &&
    getRef(plan.id, mode, accountId).productHas === JSON.stringify([values.name, values.taxCode])
  );
}

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());

export const changeText = (c: PlanChange): string => planChangeText(c.kind, c.before, c.after);

const changeWire = (c: PlanChange): PlanChangeWire => ({
  ...{ id: c.id, planId: c.planId, kind: c.kind, state: c.state, text: changeText(c) },
  ...{ reason: c.reason, by: c.byName, detail: c.detail },
  allowedBy: c.allowedBy && (getUserById(c.allowedBy)?.username ?? 'a person'),
  ...{ createdAt: iso(c.createdAt)!, liveAt: iso(c.liveAt) },
  superseded: c.supersededAt !== null,
  previousAccount: isOfPreviousAccount(c),
  appliedAt: c.state === 'applied' ? iso(c.endedAt) : null,
});

export function readBillingPlans(
  project: Project,
  canChange: boolean,
  orgId = getActiveOrgId(),
  now = Date.now(),
): BillingPlansResponse {
  const key = { orgId, projectId: project.id };
  const instance = liveInstance(key);
  const given = instance && appCatalog(instance.id);
  const inApp = given ? (JSON.parse(given) as AppPlans).plans : [];
  const mode = leadingMode(key);
  const decides = mode && accountOf(key, mode);
  return {
    plans: listPlans(key).map((plan): PlanWire => {
      const sold = inApp.find((p) => p.key === plan.key);
      const next = nextPriceChangeAt(plan.priceChangedAt, plan.values.everyDays);
      return {
        ...{ id: plan.id, key: plan.key, values: plan.values },
        stripe: {
          live: stripeWire(key, plan, 'live'),
          sandbox: stripeWire(key, plan, 'sandbox'),
        },
        inApp: sold
          ? { amount: sold.amount, currency: sold.currency, billing: sold.billing }
          : null,
        // Nobody pays a price of the sandbox, which is shown only while it is all there is.
        earlier: listPrices(plan.id)
          .filter((p) => !p.current && p.mode === mode && p.accountId === decides)
          .filter((p) => p.subscribers !== 0)
          .map(({ priceId, amount, currency, billing, subscribers }) => ({
            ...{ priceId, amount, currency, billing, subscribers },
          })),
        nextChangeAt: next !== null && next > now ? iso(next) : null,
      };
    }),
    changes: listPlanChanges(key, 20).map(changeWire),
    ...{ app: appState(key), mode, canChange },
  };
}

/** Everything of a deleted project. Its products stay in the person's Stripe account. */
export const forgetPlans = (key: ProjectKey): void => purgePlans(key);
