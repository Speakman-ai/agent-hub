/**
 * Carries out a change of the plan catalog: Stripe first, the catalog once Stripe confirmed
 * it. Three ends are kept apart. Applied: Stripe has it. Failed: Stripe refused it, and the
 * catalog is as before. Pending: Stripe did not say, so it is tried again, and the write
 * that may have gone through is looked for first (`plan-stripe.ts`).
 *
 * An attempt carries its account and mode from the moment it starts. Whatever Stripe
 * answers counts only if that account is still connected in that mode and that mode still
 * decides. Otherwise the change stays pending and is done again where it has to be.
 */
import type { ProjectKey } from '../preview/production-domains-store.js';
import { planPriceText } from '../../shared/utils/billingPlans.js';
import { changeText, isConnected, leadingMode, openAccount, stillDecides } from './plan-catalog.js';
import {
  getPlan,
  getPlanChange,
  getRef,
  inPlanTransaction,
  insertPlan,
  listAllPlans,
  markPlanArchived,
  movePlanChange,
  patchRef,
  savePlanValues,
  setCurrentPrice,
  type PlanChange,
} from './plan-catalog-store.js';
import { ensurePrice, ensureProduct, isUnknownOutcome, type PlanAccount } from './plan-stripe.js';
import { StripeRefusedError } from './stripe-client.js';
import { addStripeNotice } from './stripe-connection-store.js';

export const RETRY_MS = 60_000;

let projectName: (key: ProjectKey) => string = (key) => key.projectId;
/** How to name a project of any organization. Call it once at boot. */
export function initPlanCatalog(deps: { projectName: typeof projectName }): void {
  projectName = deps.projectName;
}
export const planProjectName = (key: ProjectKey): string => projectName(key);

const samePrice = ({ before, after }: PlanChange): boolean =>
  before !== null &&
  before.amount === after.amount &&
  before.currency === after.currency &&
  before.billing === after.billing;
const sameProduct = ({ before, after }: PlanChange): boolean =>
  before !== null && before.name === after.name && before.taxCode === after.taxCode;

/** Whether Stripe has to do something before the change counts. */
export const needsStripe = (c: PlanChange): boolean =>
  c.after.billing !== 'free' &&
  (c.kind === 'create' || c.kind === 'price' || c.kind === 'details') &&
  !(samePrice(c) && sameProduct(c));

/** Why Stripe did not do it, for people. */
export function stripeRefusal(key: ProjectKey, at: PlanAccount, err: unknown): string {
  if (err instanceof StripeRefusedError) {
    const now = err.keyProblem && isConnected(key, at) ? openAccount(key, at.mode) : null;
    // The connection names the permission.
    if (now && !now.ok) return now.reason;
    return `Stripe refused it: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

const applying = new Map<string, Promise<void>>();

/** Never throws. Called again for the same change it is the same attempt. */
export function applyPlanChange(id: string, now: () => number = Date.now): Promise<void> {
  const running = applying.get(id);
  if (running) return running;
  const attempt = carryOut(id, now)
    .catch((err: unknown) => console.error(`[plans] change ${id} could not be applied:`, err))
    .finally(() => applying.delete(id));
  applying.set(id, attempt);
  return attempt;
}

let checkAllowedMove = async (_c: PlanChange, _now: () => number): Promise<void> => {};
/** What to do with a move of subscribers a person allowed (`price-change.ts`). */
export const onAllowedMove = (check: typeof checkAllowedMove): void =>
  void (checkAllowedMove = check);

/** Make the account have the plan as the change wants it. The new price, if it needs one. */
async function write(c: PlanChange, at: PlanAccount): Promise<string | null> {
  const { id, planId, after } = c;
  const inAccount = getRef(planId, at.mode, at.accountId).productId !== null;
  // A price needs its product. Otherwise the price goes first: when Stripe refuses that,
  // the product still has its old name.
  if (!inAccount) await ensureProduct(at, planId, after, id);
  const priceId = samePrice(c) ? null : await ensurePrice(at, planId, after, id);
  if (inAccount && !sameProduct(c)) await ensureProduct(at, planId, after, id);
  return priceId;
}

async function carryOut(id: string, now: () => number): Promise<void> {
  const c = getPlanChange(id);
  if (c?.state !== 'pending') return;
  if (c.kind === 'move_subscribers') return checkAllowedMove(c, now);
  if (!needsStripe(c)) return commit(c, null, now());
  const fail = (detail: string) => void movePlanChange(id, 'pending', 'failed', { detail }, now());
  const mode = leadingMode(c);
  if (!mode) return fail('The project has no Stripe account connected.');
  const opened = openAccount(c, mode);
  if (!opened.ok) return fail(opened.reason);
  const at = opened.account;
  let settle: () => void;
  try {
    const priceId = await write(c, at);
    settle = () => commit(c, { at, priceId }, now());
  } catch (err) {
    settle = () => {
      if (!isUnknownOutcome(err)) return fail(stripeRefusal(c, at, err));
      const detail =
        'Stripe did not confirm it. Nothing has changed for customers, and Agent Hub asks again by itself.';
      movePlanChange(id, 'pending', 'pending', { detail, retryAt: now() + RETRY_MS }, now());
    };
  }
  inPlanTransaction(() => {
    if (stillDecides(c, at)) return settle();
    // Neither a yes nor a no of that account counts here.
    const detail = `It was sent to the Stripe account ${at.accountId}, which no longer decides for this project, so the answer does not count. Agent Hub does it again in the account that does.`;
    movePlanChange(id, 'pending', 'pending', { detail }, now());
  });
}

/** A key the app's code can use, never taken twice in a project. */
function keyFor(c: PlanChange): string {
  const base =
    c.after.name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'plan';
  const taken = new Set(listAllPlans(c).map((p) => p.key));
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
  return key;
}

function commit(
  seen: PlanChange,
  made: { at: PlanAccount; priceId: string | null } | null,
  now: number,
): void {
  inPlanTransaction(() => {
    const c = getPlanChange(seen.id);
    // Withdrawn meanwhile, or the project is gone.
    if (c?.state !== 'pending') return;
    const { planId, after } = c;
    const plan = getPlan(c, planId);
    if (c.kind === 'create') {
      insertPlan({
        ...{ orgId: c.orgId, projectId: c.projectId, id: planId, key: keyFor(c) },
        ...{ values: after, lastChangeId: c.id, createdAt: now },
      });
    } else if (!plan || JSON.stringify(plan.values) !== JSON.stringify(c.before)) {
      const detail = 'The plan was changed meanwhile.';
      return void movePlanChange(c.id, 'pending', 'failed', { detail }, now);
    } else if (c.kind === 'archive') {
      markPlanArchived(planId, now);
    } else {
      const changed = samePrice(c) ? plan.priceChangedAt : now;
      savePlanValues(planId, after, c.id, changed);
    }
    if (made) {
      const { mode, accountId } = made.at;
      const { amount, currency, billing } = after;
      if (made.priceId !== null) {
        const { priceId } = made;
        setCurrentPrice({ priceId, mode, accountId, planId, amount, currency, billing }, now);
      }
      patchRef(planId, mode, accountId, { problem: null, retryAt: 0 });
    }
    movePlanChange(c.id, 'pending', 'applied', { accountId: made?.at.accountId }, now);
    if (c.byKind === 'product_owner' && c.kind === 'price') {
      const name = projectName(c);
      addStripeNotice(
        {
          ...{ orgId: c.orgId, projectId: c.projectId, sourceKey: `plan_change:${c.id}:applied` },
          title: `${name}: the price of "${after.name}" changed`,
          body: `${changeText(c)}. ${c.byName} changed it${c.allowedBy ? ' after you allowed it' : ' inside your limits'}. Reason: ${c.reason ?? 'none given'} Stripe has the new price, and the app sells it after its next deploy. Existing subscribers keep ${planPriceText(c.before!)}.`,
        },
        now,
      );
    }
  });
}
