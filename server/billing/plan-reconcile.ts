/**
 * Brings everything else in line with the plan catalog, one project at a time:
 *
 *   1. changes Stripe did not confirm are tried again
 *   2. a connected account without a plan as it stands gets it: the sandbox beside the live
 *      account, and an account that was connected or replaced later
 *   3. a live app with an older list gets a deploy of the version it runs, asked for once
 *      per list. It is automatic work like any deploy, so a pause or a cap holds it and a
 *      person may have to allow it
 *   4. prices and plans no running version sells any more are archived in the live account.
 *      Those of the sandbox stay: a test environment may have been started with them
 *   5. people who still pay an earlier price are counted
 *
 * Every step finds out by itself what is left to do, so a round can stop anywhere.
 */
import type { OrgDatabase } from '../org-databases.js';
import { openOrgDatabases } from '../org-databases.js';
import { runInOrg } from '../org-context.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import {
  deployUnderWay,
  hostedEnvironment,
  requestProductionDeploy,
} from '../preview/production-release.js';
import { getQueuedDeploy } from '../preview/production-release-store.js';
import type { Project } from '../types.js';
import { STRIPE_MODES, type StripeMode } from '../../shared/utils/billingConnection.js';
import { planPriceText, type AppPlans } from '../../shared/utils/billingPlans.js';
import {
  accountOf,
  appPlans,
  appState,
  forgetPlans,
  isGivenToApp,
  isInStripe,
  liveInstance,
  openAccount,
} from './plan-catalog.js';
import { RETRY_MS, applyPlanChange, planProjectName, stripeRefusal } from './plan-apply.js';
import {
  appCatalogGiven,
  askedDeployFor,
  currentPrice,
  getRef,
  inPlanTransaction,
  listAllPlans,
  listChangesNotLive,
  listOpenPlanChanges,
  listPlanProjects,
  listPlans,
  listPrices,
  markChangeLive,
  markChangeSuperseded,
  markPlanRetired,
  markPriceRetired,
  movePlanChange,
  noteDeployAsked,
  patchRef,
  saveSubscribers,
  setCurrentPrice,
  type Payers,
  type Plan,
  type PlanChange,
  type PlanPrice,
} from './plan-catalog-store.js';
import {
  countSubscribers,
  ensurePrice,
  ensureProduct,
  isUnknownOutcome,
  retirePrice,
  retireProduct,
  type PlanAccount,
} from './plan-stripe.js';
import { addStripeNotice } from './stripe-connection-store.js';

/** Looks for what is due. */
export const BILLING_PLANS_CRON = '* * * * *';
const HOUR = 60 * 60_000;
/** After a refusal, which the next minute will not change. */
const REFUSED_RETRY_MS = HOUR;
const COUNT_EVERY_MS = 24 * HOUR;

// 2. Accounts that are behind

async function bringTo(key: ProjectKey, plan: Plan, mode: StripeMode, now: number): Promise<void> {
  const accountId = accountOf(key, mode);
  if (!accountId || plan.values.billing === 'free' || isInStripe(plan, mode, accountId)) return;
  if (getRef(plan.id, mode, accountId).retryAt > now) return;
  const opened = openAccount(key, mode);
  if (!opened.ok) {
    return patchRef(plan.id, mode, accountId, { problem: opened.reason, retryAt: now });
  }
  const at = opened.account;
  const { values, lastChangeId } = plan;
  try {
    await ensureProduct(at, plan.id, values, lastChangeId);
    const has = currentPrice(plan.id, mode, accountId);
    const fits =
      has?.amount === values.amount &&
      has.currency === values.currency &&
      has.billing === values.billing;
    const priceId = fits ? null : await ensurePrice(at, plan.id, values, lastChangeId);
    inPlanTransaction(() => {
      const current = listPlans(key).find((p) => p.id === plan.id);
      // Changed or taken off sale meanwhile: the next round looks again.
      if (current?.lastChangeId !== lastChangeId) return;
      const { amount, currency, billing } = values;
      if (priceId) {
        setCurrentPrice(
          { priceId, mode, accountId, planId: plan.id, amount, currency, billing },
          now,
        );
      }
      patchRef(plan.id, mode, accountId, { problem: null, retryAt: 0 });
    });
  } catch (err) {
    const unknown = isUnknownOutcome(err);
    patchRef(plan.id, mode, accountId, {
      problem: unknown ? null : stripeRefusal(key, at, err),
      retryAt: now + (unknown ? RETRY_MS : REFUSED_RETRY_MS),
    });
  }
}

// 3. The app

function askForDeploy(project: Project, key: ProjectKey, now: number): void {
  if (appState(key) !== 'behind') return;
  const catalog = appPlans(key, 'live');
  const instance = liveInstance(key)!;
  const wasGiven = askedDeployFor(key) !== null || isGivenToApp(key, '"mode"');
  // An app that never had a plan needs no deploy to hear that there is none.
  if (!wasGiven && listPlans(key).length === 0) return;
  if (askedDeployFor(key) === catalog || !instance.commitSha) return;
  // What is under way may bring the list, and a newer commit must not lose its place.
  if (deployUnderWay(project.id) || getQueuedDeploy(project.id)) return;
  const asked = requestProductionDeploy({
    ...{ project, environment: hostedEnvironment(), commit: instance.commitSha, now },
    meta: { triggeredByEvent: 'plans', sameCommit: true },
  });
  // Held work is asked for again later.
  if (asked.ok) noteDeployAsked(key, catalog, now);
}

/** What of an app's plan a change is about. A tax code is not in the app at all. */
function touchedFields({ kind, before, after }: PlanChange): AppField[] {
  return kind === 'create' || kind === 'archive'
    ? [...APP_FIELDS]
    : APP_FIELDS.filter((f) => before![f] !== after[f]);
}
const APP_FIELDS = ['name', 'trialDays', 'amount', 'currency', 'billing'] as const;
type AppField = (typeof APP_FIELDS)[number];

/**
 * Note which changes the running app has. It can skip some: of two prices set before one
 * deploy it only ever gets the second, and the first never was live.
 */
function noteWhatIsLive(key: ProjectKey, now: number): void {
  const instance = liveInstance(key);
  const given = instance && appCatalogGiven(instance.id);
  if (!given) return;
  const { plans } = JSON.parse(given.catalog) as AppPlans;
  const keys = new Map(listAllPlans(key).map((p) => [p.id, p.key]));
  // Made before the app got its list, newest first.
  const contained = listChangesNotLive(key)
    .filter((c) => c.endedAt! <= given.givenAt)
    .reverse();
  const later = new Map<string, Set<AppField>>();
  for (const c of contained) {
    const fields = touchedFields(c);
    const taken = later.get(c.planId) ?? new Set<AppField>();
    later.set(c.planId, new Set([...taken, ...fields]));
    if (fields.some((f) => taken.has(f))) {
      markChangeSuperseded(c.id, now);
      continue;
    }
    const sold = plans.find((p) => p.key === keys.get(c.planId));
    const has =
      c.kind === 'archive'
        ? !sold
        : !!sold &&
          fields.length > 0 &&
          fields.every((f) => sold[f] === c.after[f]) &&
          (sold.billing === 'free' || sold.priceId !== null);
    // Otherwise a later list may still bring it, such as once the live account has the plan.
    if (!has) continue;
    markChangeLive(c.id, now);
    if (c.kind !== 'price') continue;
    const name = planProjectName(key);
    addStripeNotice(
      {
        ...{ ...key, sourceKey: `plan_change:${c.id}:live` },
        title: `${name}: the new price of "${c.after.name}" is live`,
        body: `The app of ${name} now sells "${c.after.name}" for ${planPriceText(c.after)}. Existing subscribers keep the price they have.`,
      },
      now,
    );
  }
}

// 4. What is no longer sold

async function retire(key: ProjectKey, at: PlanAccount, now: number): Promise<void> {
  for (const plan of listAllPlans(key)) {
    const mine = listPrices(plan.id).filter(
      (p) => p.mode === at.mode && p.accountId === at.accountId && p.retiredAt === null,
    );
    const over = (p: PlanPrice) =>
      (!p.current || plan.archivedAt !== null) && !isGivenToApp(key, `"${p.priceId}"`);
    const { productId } = getRef(plan.id, at.mode, at.accountId);
    // `retiredAt` can be about an account of before, so prices that are left count as well.
    const ends =
      plan.archivedAt !== null &&
      productId !== null &&
      mine.every(over) &&
      (mine.length > 0 || plan.retiredAt === null);
    for (const price of mine.filter(over)) {
      await retirePrice(at, price, now);
      // Kept until its product is archived too, or a stop in between would leave that.
      if (!ends) markPriceRetired(at.mode, price.priceId, now);
    }
    if (!ends) continue;
    await retireProduct(at, plan.id, now);
    inPlanTransaction(() => {
      for (const { priceId } of mine) markPriceRetired(at.mode, priceId, now);
      markPlanRetired(plan.id, now);
    });
  }
}

// 5. Who pays an earlier price

/** Those that somebody pays. */
async function count(at: PlanAccount, prices: PlanPrice[], now: number): Promise<Payers[]> {
  const payers: Payers[] = [];
  for (const { priceId, amount, currency, billing } of prices) {
    const subscribers = await countSubscribers(at, priceId);
    saveSubscribers(at.mode, priceId, subscribers, now);
    if (subscribers > 0) payers.push({ priceId, amount, currency, billing, subscribers });
  }
  return payers;
}

const earlierPrices = (planId: string, at: PlanAccount): PlanPrice[] =>
  listPrices(planId).filter(
    (p) => !p.current && p.mode === at.mode && p.accountId === at.accountId,
  );

/** Who pays an earlier price of this account, counted now. Throws when Stripe does not say. */
export const countOnEarlierPrices = (at: PlanAccount, planId: string): Promise<Payers[]> =>
  count(at, earlierPrices(planId, at), Date.now());

async function countDue(key: ProjectKey, at: PlanAccount, now: number): Promise<void> {
  for (const plan of listAllPlans(key)) {
    const due = earlierPrices(plan.id, at).filter(
      (p) => p.countedAt === null || now - p.countedAt >= COUNT_EVERY_MS,
    );
    await count(at, due, now);
  }
  for (const c of listOpenPlanChanges(key)) {
    if (c.state !== 'allowed' || c.retryAt > now) continue;
    // Nobody left in the sandbox, or in an account that took its place, says nothing.
    if (at.mode !== 'live' || at.accountId !== c.accountId) continue;
    const left = await count(at, earlierPrices(c.planId, at), now);
    const retryAt = now + HOUR;
    if (left.length === 0) movePlanChange(c.id, 'allowed', 'applied', {}, now);
    else movePlanChange(c.id, 'allowed', 'allowed', { detail: c.detail, retryAt }, now);
  }
}

// One round

const rounds = new Map<string, Promise<void>>();

async function round(project: Project, key: ProjectKey, now: () => number): Promise<void> {
  for (const c of listOpenPlanChanges(key)) {
    if (c.state === 'pending' && c.retryAt <= now()) await applyPlanChange(c.id, now);
  }
  for (const mode of STRIPE_MODES) {
    for (const plan of listPlans(key)) await bringTo(key, plan, mode, now());
  }
  askForDeploy(project, key, now());
  noteWhatIsLive(key, now());
  for (const mode of STRIPE_MODES) {
    const opened = openAccount(key, mode);
    if (!opened.ok) continue;
    if (mode === 'live') await retire(key, opened.account, now());
    await countDue(key, opened.account, now());
  }
}

/**
 * One round for a project, in the organization it is in. Never throws: what Stripe did not
 * do is left for the next one.
 */
export async function reconcilePlans(
  project: Project,
  key: ProjectKey,
  now: () => number = Date.now,
): Promise<void> {
  const slot = JSON.stringify([key.orgId, key.projectId]);
  // One after another, so that what changed during a round is seen by one that follows.
  const before = rounds.get(slot) ?? Promise.resolve();
  const mine = before.then(() =>
    round(project, key, now).catch((err: unknown) => {
      if (!isUnknownOutcome(err)) console.error(`[plans] ${key.projectId}:`, err);
    }),
  );
  rounds.set(slot, mine);
  await mine;
  if (rounds.get(slot) === mine) rounds.delete(slot);
}

export interface PlanReconcilerDeps {
  /** In the organization that is active while it is called. */
  findProject: (id: string) => Project | null;
  orgs?: () => OrgDatabase[];
  now?: () => number;
}

export function createPlanReconciler(deps: PlanReconcilerDeps) {
  let running = false;
  return {
    /** Every project with a plan, in all organizations. Never throws. */
    async tick(): Promise<void> {
      if (running) return;
      running = true;
      try {
        const orgs = (deps.orgs ?? openOrgDatabases)();
        for (const key of listPlanProjects()) {
          const org = orgs.find((o) => o.orgId === key.orgId);
          if (!org) forgetPlans(key);
          if (!org?.handle) continue;
          await runInOrg({ orgId: org.orgId, handle: org.handle }, async () => {
            const project = deps.findProject(key.projectId);
            if (project?.autonomy) await reconcilePlans(project, key, deps.now);
          });
        }
      } catch (err) {
        console.error('[plans] the round failed:', err);
      } finally {
        running = false;
      }
    },
  };
}
