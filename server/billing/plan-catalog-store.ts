/** Rows of `plan-catalog-schema.ts`. No decisions here. */
import { randomUUID } from 'crypto';
import { getOrgsDb } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import type { StripeMode } from '../../shared/utils/billingConnection.js';
import type {
  PlanBilling,
  PlanChangeKind,
  PlanChangeState,
  PlanCurrency,
  PlanValues,
} from '../../shared/utils/billingPlans.js';

type Row = Record<string, any>;

export interface Plan extends ProjectKey {
  id: string;
  key: string;
  values: PlanValues;
  /** The change it got these values with. */
  lastChangeId: string;
  priceChangedAt: number | null;
  createdAt: number;
  archivedAt: number | null;
  /** Archived in Stripe as well. */
  retiredAt: number | null;
}

export interface PlanPrice {
  priceId: string;
  mode: StripeMode;
  accountId: string;
  planId: string;
  amount: number;
  currency: PlanCurrency;
  billing: PlanBilling;
  current: boolean;
  createdAt: number;
  retiredAt: number | null;
  subscribers: number | null;
  countedAt: number | null;
}

export interface PlanRef {
  productId: string | null;
  productHas: string | null;
  productWrites: number;
  problem: string | null;
  retryAt: number;
}

export type PlanActorKind = 'person' | 'product_owner' | 'agent';
export interface PlanChange extends ProjectKey {
  id: string;
  planId: string;
  kind: PlanChangeKind;
  before: PlanValues | null;
  after: PlanValues;
  reason: string | null;
  byKind: PlanActorKind;
  byUser: string | null;
  byName: string;
  allowedBy: string | null;
  state: PlanChangeState;
  detail: string | null;
  retryAt: number;
  createdAt: number;
  endedAt: number | null;
  liveAt: number | null;
  /** The app got a later change without ever having this one. */
  supersededAt: number | null;
  /** The account that confirmed it, or whose subscribers are to be moved. */
  accountId: string | null;
  /** Who a `move_subscribers` is about, as the person was shown it. */
  askedAbout: Payers[] | null;
}

/** So many people pay this price. */
export type Payers = Pick<PlanPrice, 'priceId' | 'amount' | 'currency' | 'billing'> & {
  subscribers: number;
};

const all = (sql: string, ...params: unknown[]): Row[] =>
  getOrgsDb()
    .prepare(sql)
    .all(...params) as Row[];
const run = (sql: string, ...params: unknown[]): number =>
  getOrgsDb()
    .prepare(sql)
    .run(...params).changes;

/** Several writes at once, or none. */
export const inPlanTransaction = <T>(fn: () => T): T => getOrgsDb().transaction(fn).immediate();

// Plans

const toPlan = (r: Row): Plan => ({
  ...{ id: r.id, orgId: r.org_id, projectId: r.project_id, key: r.key },
  ...{ values: JSON.parse(r.plan_values), lastChangeId: r.last_change_id },
  ...{ priceChangedAt: r.price_changed_at, createdAt: r.created_at },
  ...{ archivedAt: r.archived_at, retiredAt: r.retired_at },
});

/** Also those off sale, oldest first. */
export const listAllPlans = (key: ProjectKey): Plan[] =>
  all(
    'SELECT * FROM billing_plans WHERE org_id = ? AND project_id = ? ORDER BY created_at, rowid',
    ...[key.orgId, key.projectId],
  ).map(toPlan);

export const listPlans = (key: ProjectKey): Plan[] =>
  listAllPlans(key).filter((p) => p.archivedAt === null);

export const getPlan = (key: ProjectKey, id: string): Plan | null =>
  listAllPlans(key).find((p) => p.id === id) ?? null;

export const listPlanProjects = (): ProjectKey[] =>
  all(
    `SELECT org_id, project_id FROM billing_plans
      UNION SELECT org_id, project_id FROM billing_plan_changes`,
  ).map((r) => ({ orgId: r.org_id, projectId: r.project_id }));

export const insertPlan = (p: Omit<Plan, 'archivedAt' | 'retiredAt' | 'priceChangedAt'>): void =>
  void run(
    `INSERT INTO billing_plans
       (id, org_id, project_id, key, plan_values, last_change_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ...[p.id, p.orgId, p.projectId, p.key, JSON.stringify(p.values), p.lastChangeId, p.createdAt],
  );

export const savePlanValues = (
  id: string,
  values: PlanValues,
  changeId: string,
  priceChangedAt: number | null,
): void =>
  void run(
    `UPDATE billing_plans SET plan_values = ?, last_change_id = ?, price_changed_at = ?
      WHERE id = ?`,
    ...[JSON.stringify(values), changeId, priceChangedAt, id],
  );

export const markPlanArchived = (id: string, now: number): void =>
  void run('UPDATE billing_plans SET archived_at = ? WHERE id = ?', now, id);
export const markPlanRetired = (id: string, now: number): void =>
  void run('UPDATE billing_plans SET retired_at = ? WHERE id = ?', now, id);

// In Stripe

export function getRef(planId: string, mode: StripeMode, accountId: string): PlanRef {
  const [r] = all(
    'SELECT * FROM billing_plan_refs WHERE plan_id = ? AND mode = ? AND account_id = ?',
    ...[planId, mode, accountId],
  );
  return {
    ...{ productId: r?.product_id ?? null, productHas: r?.product_has ?? null },
    productWrites: r?.product_writes ?? 0,
    ...{ problem: r?.problem ?? null, retryAt: r?.retry_at ?? 0 },
  };
}

export function patchRef(
  planId: string,
  mode: StripeMode,
  accountId: string,
  patch: Partial<PlanRef>,
): void {
  const ref = { ...getRef(planId, mode, accountId), ...patch };
  run(
    `INSERT OR REPLACE INTO billing_plan_refs
       (plan_id, mode, account_id, product_id, product_has, product_writes, problem, retry_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ...[planId, mode, accountId, ref.productId, ref.productHas, ref.productWrites],
    ...[ref.problem, ref.retryAt],
  );
}

const toPrice = (r: Row): PlanPrice => ({
  ...{ priceId: r.price_id, mode: r.mode, accountId: r.account_id, planId: r.plan_id },
  ...{ amount: r.amount, currency: r.currency, billing: r.billing, current: r.current === 1 },
  ...{ createdAt: r.created_at, retiredAt: r.retired_at },
  ...{ subscribers: r.subscribers, countedAt: r.counted_at },
});

/** Newest first. */
export const listPrices = (planId: string): PlanPrice[] =>
  all(
    'SELECT * FROM billing_plan_prices WHERE plan_id = ? ORDER BY created_at DESC, rowid DESC',
    planId,
  ).map(toPrice);

export const currentPrice = (
  planId: string,
  mode: StripeMode,
  accountId: string,
): PlanPrice | null =>
  listPrices(planId).find((p) => p.current && p.mode === mode && p.accountId === accountId) ?? null;

export const findPrice = (mode: StripeMode, priceId: string): PlanPrice | null =>
  all('SELECT * FROM billing_plan_prices WHERE mode = ? AND price_id = ?', mode, priceId).map(
    toPrice,
  )[0] ?? null;

/** The price takes the place of the one this plan had in the account. */
export function setCurrentPrice(
  p: Pick<
    PlanPrice,
    'priceId' | 'mode' | 'accountId' | 'planId' | 'amount' | 'currency' | 'billing'
  >,
  now: number,
): void {
  run(
    'UPDATE billing_plan_prices SET current = 0 WHERE plan_id = ? AND mode = ? AND account_id = ?',
    ...[p.planId, p.mode, p.accountId],
  );
  run(
    `INSERT INTO billing_plan_prices
       (price_id, mode, account_id, plan_id, amount, currency, billing, created_at)
     VALUES (@priceId, @mode, @accountId, @planId, @amount, @currency, @billing, @now)
     ON CONFLICT(mode, price_id) DO UPDATE SET current = 1`,
    { ...p, now },
  );
}

export const markPriceRetired = (mode: StripeMode, priceId: string, now: number): void =>
  void run(
    'UPDATE billing_plan_prices SET retired_at = ? WHERE mode = ? AND price_id = ?',
    ...[now, mode, priceId],
  );
export const saveSubscribers = (
  mode: StripeMode,
  priceId: string,
  count: number,
  now: number,
): void =>
  void run(
    `UPDATE billing_plan_prices SET subscribers = ?, counted_at = ?
      WHERE mode = ? AND price_id = ?`,
    ...[count, now, mode, priceId],
  );

/** How a price was asked for before, or null. */
export const getPriceWrite = (tag: string): { round: number } | null =>
  (all('SELECT round FROM billing_price_writes WHERE tag = ?', tag)[0] as
    | { round: number }
    | undefined) ?? null;
export const savePriceWrite = (tag: string, planId: string, round: number, now: number): void =>
  void run(
    `INSERT INTO billing_price_writes (tag, plan_id, round, started_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(tag) DO UPDATE SET round = excluded.round`,
    ...[tag, planId, round, now],
  );
export const forgetPriceWrite = (tag: string): void =>
  void run('DELETE FROM billing_price_writes WHERE tag = ?', tag);

// Changes

const toChange = (r: Row): PlanChange => ({
  ...{ id: r.id, orgId: r.org_id, projectId: r.project_id, planId: r.plan_id, kind: r.kind },
  before: r.before_values === null ? null : JSON.parse(r.before_values),
  ...{ after: JSON.parse(r.after_values), reason: r.reason },
  ...{ byKind: r.by_kind, byUser: r.by_user, byName: r.by_name, allowedBy: r.allowed_by },
  ...{ state: r.state, detail: r.detail, retryAt: r.retry_at },
  ...{ createdAt: r.created_at, endedAt: r.ended_at, liveAt: r.live_at },
  ...{ supersededAt: r.superseded_at, accountId: r.account_id },
  askedAbout: r.asked_about === null ? null : JSON.parse(r.asked_about),
});

export type NewPlanChange = Omit<
  PlanChange,
  'id' | 'allowedBy' | 'detail' | 'retryAt' | 'createdAt' | 'endedAt' | 'liveAt' | 'supersededAt'
>;

/** Throws when the plan has an open change. */
export function insertPlanChange(c: NewPlanChange, now: number): PlanChange {
  const id = randomUUID();
  run(
    `INSERT INTO billing_plan_changes
       (id, org_id, project_id, plan_id, kind, before_values, after_values, reason, by_kind,
        by_user, by_name, state, account_id, created_at, asked_about)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...[id, c.orgId, c.projectId, c.planId, c.kind, c.before && JSON.stringify(c.before)],
    ...[JSON.stringify(c.after), c.reason, c.byKind, c.byUser, c.byName, c.state, c.accountId, now],
    c.askedAbout && JSON.stringify(c.askedAbout),
  );
  return getPlanChange(id)!;
}

export const getPlanChange = (id: string): PlanChange | null =>
  all('SELECT * FROM billing_plan_changes WHERE id = ?', id).map(toChange)[0] ?? null;

/** Newest first. */
export const listPlanChanges = (key: ProjectKey, limit = -1): PlanChange[] =>
  all(
    `SELECT * FROM billing_plan_changes WHERE org_id = ? AND project_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ...[key.orgId, key.projectId, limit],
  ).map(toChange);

const OPEN = "('waiting','pending','allowed')";
export const listOpenPlanChanges = (key: ProjectKey): PlanChange[] =>
  all(
    `SELECT * FROM billing_plan_changes
      WHERE org_id = ? AND project_id = ? AND state IN ${OPEN} ORDER BY created_at, rowid`,
    ...[key.orgId, key.projectId],
  ).map(toChange);

/** Changes that took effect in [from, to), oldest first. */
export const listAppliedPlanChanges = (key: ProjectKey, from: number, to: number): PlanChange[] =>
  all(
    `SELECT * FROM billing_plan_changes
      WHERE org_id = ? AND project_id = ? AND state = 'applied' AND ended_at >= ? AND ended_at < ?
      ORDER BY ended_at, rowid`,
    ...[key.orgId, key.projectId, from, to],
  ).map(toChange);

export const listChangesNotLive = (key: ProjectKey): PlanChange[] =>
  all(
    `SELECT * FROM billing_plan_changes
      WHERE org_id = ? AND project_id = ? AND state = 'applied' AND live_at IS NULL
        AND superseded_at IS NULL
        AND kind IN ('create','price','details','archive') ORDER BY ended_at, rowid`,
    ...[key.orgId, key.projectId],
  ).map(toChange);

/** False when it was no longer in the state it goes on from. */
export function movePlanChange(
  id: string,
  from: PlanChangeState | readonly PlanChangeState[],
  to: PlanChangeState,
  patch: {
    detail?: string | null;
    allowedBy?: string | null;
    retryAt?: number;
    accountId?: string;
  } = {},
  now = Date.now(),
): boolean {
  const ended = !['waiting', 'pending', 'allowed'].includes(to);
  return (
    run(
      `UPDATE billing_plan_changes
          SET state = ?, detail = ?, allowed_by = COALESCE(?, allowed_by), retry_at = ?,
              account_id = COALESCE(?, account_id), ended_at = ?
        WHERE id = ? AND state IN (SELECT value FROM json_each(?))`,
      ...[to, patch.detail ?? null, patch.allowedBy ?? null, patch.retryAt ?? 0],
      ...[patch.accountId ?? null, ended ? now : null, id, JSON.stringify([from].flat())],
    ) === 1
  );
}
export const markChangeLive = (id: string, now: number): void =>
  void run('UPDATE billing_plan_changes SET live_at = ? WHERE id = ?', now, id);

export const markChangeSuperseded = (id: string, now: number): void =>
  void run('UPDATE billing_plan_changes SET superseded_at = ? WHERE id = ?', now, id);

// What apps were given

export const noteAppCatalog = (
  key: ProjectKey,
  instanceId: string,
  catalog: string,
  now: number,
): void =>
  void run(
    `INSERT OR REPLACE INTO billing_app_catalogs
       (instance_id, org_id, project_id, catalog, given_at) VALUES (?, ?, ?, ?, ?)`,
    ...[instanceId, key.orgId, key.projectId, catalog, now],
  );
export function appCatalogGiven(instanceId: string): { catalog: string; givenAt: number } | null {
  const [r] = all('SELECT * FROM billing_app_catalogs WHERE instance_id = ?', instanceId);
  return r ? { catalog: r.catalog, givenAt: r.given_at } : null;
}
export const appCatalog = (instanceId: string): string | null =>
  appCatalogGiven(instanceId)?.catalog ?? null;

export const askedDeployFor = (key: ProjectKey): string | null =>
  (all(
    'SELECT catalog FROM billing_catalog_deploys WHERE org_id = ? AND project_id = ?',
    ...[key.orgId, key.projectId],
  )[0]?.catalog as string | undefined) ?? null;
export const noteDeployAsked = (key: ProjectKey, catalog: string, now: number): void =>
  void run(
    `INSERT OR REPLACE INTO billing_catalog_deploys (org_id, project_id, catalog, asked_at)
     VALUES (?, ?, ?, ?)`,
    ...[key.orgId, key.projectId, catalog, now],
  );

/** Everything of a deleted project. What is in Stripe stays there. */
export function purgePlans(key: ProjectKey): void {
  inPlanTransaction(() => {
    const mine = [key.orgId, key.projectId];
    const plans = `(SELECT plan_id FROM billing_plan_changes WHERE org_id = ? AND project_id = ?
                    UNION SELECT id FROM billing_plans WHERE org_id = ? AND project_id = ?)`;
    for (const table of ['billing_plan_refs', 'billing_plan_prices', 'billing_price_writes']) {
      run(`DELETE FROM ${table} WHERE plan_id IN ${plans}`, ...mine, ...mine);
    }
    for (const table of [
      'billing_plans',
      'billing_plan_changes',
      'billing_app_catalogs',
      'billing_catalog_deploys',
    ]) {
      run(`DELETE FROM ${table} WHERE org_id = ? AND project_id = ?`, ...mine);
    }
  });
}
