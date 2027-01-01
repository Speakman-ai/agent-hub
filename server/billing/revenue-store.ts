/**
 * Rows of `revenue-schema.ts`. {@link billingRecords} is for other modules; the rest is
 * read through `revenue-figures.ts` and written by `revenue-sync.ts`.
 */
import { getOrgsDb } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import type {
  DisputeRow,
  LedgerKind,
  LedgerRow,
  RefundRow,
  SubscriptionRow,
} from './revenue-objects.js';
import { REVENUE_TABLES } from './revenue-schema.js';
import type { SubscriptionSnapshot } from './revenue-subscriptions.js';

type Row = Record<string, any>;

/** The Stripe account of a project. Another account has rows of its own. */
export interface RevenueKey extends ProjectKey {
  accountId: string;
}

const WHERE = 'org_id = @orgId AND project_id = @projectId AND account_id = @accountId';
const SAME = 'org_id, project_id, account_id';
const VALUES = '@orgId, @projectId, @accountId';
const idsOf = ({ orgId, projectId, accountId }: RevenueKey) => ({ orgId, projectId, accountId });

/** Inserts the row, or overwrites the one with the same id. */
function upsert(table: string, key: RevenueKey, rows: readonly object[], columns: Row): void {
  const names = Object.keys(columns);
  const statement = getOrgsDb().prepare(
    `INSERT INTO ${table} (${SAME}, id, ${names.join(', ')})
     VALUES (${VALUES}, @id, ${names.map((n) => `@${columns[n]}`).join(', ')})
     ON CONFLICT(${SAME}, id) DO UPDATE SET
       ${names.map((n) => `${n} = excluded.${n}`).join(', ')}`,
  );
  for (const row of rows) statement.run({ ...row, ...idsOf(key) });
}

export const inRevenueTransaction = (work: () => void): void => getOrgsDb().transaction(work)();

// How far an account was read

export interface RevenueSync {
  connectionId: string;
  readFrom: number;
  ledgerUntil: number;
  readUntil: number | null;
  /** See {@link accountSince}. */
  since: number;
  /** Of the balance, as Stripe lists them. */
  currencies: string[];
  failures: number;
  /** Why the last try gave nothing. Null after one that worked. */
  problem: string | null;
  nextAt: number;
}

export function getRevenueSync(key: RevenueKey): RevenueSync | null {
  const r = getOrgsDb().prepare(`SELECT * FROM revenue_sync WHERE ${WHERE}`).get(idsOf(key)) as
    | Row
    | undefined;
  if (!r) return null;
  return {
    ...{ connectionId: r.connection_id, readFrom: r.read_from, ledgerUntil: r.ledger_until },
    ...{ readUntil: r.read_until, since: r.since },
    currencies: JSON.parse(r.currencies),
    ...{ failures: r.failures, problem: r.problem, nextAt: r.next_at },
  };
}

export const saveRevenueSync = (key: RevenueKey, sync: RevenueSync): void =>
  void getOrgsDb()
    .prepare(
      `INSERT OR REPLACE INTO revenue_sync
         (${SAME}, connection_id, read_from, ledger_until, read_until, since,
          currencies, failures, problem, next_at)
       VALUES (${VALUES}, @connectionId, @readFrom, @ledgerUntil, @readUntil, @since,
          @currencies, @failures, @problem, @nextAt)`,
    )
    .run({ ...sync, ...idsOf(key), currencies: JSON.stringify(sync.currencies) });

/**
 * Since when this account is the one of the project, without another in between. Entering
 * new keys of the same account changes nothing, and going back to an earlier account begins
 * anew at `connectedAt`. What was measured before is of another account.
 */
export function accountSince(key: RevenueKey, connectedAt: number): number {
  const other = getOrgsDb()
    .prepare(
      `SELECT MAX(since) FROM revenue_sync WHERE org_id = @orgId AND project_id = @projectId
          AND account_id <> @accountId`,
    )
    .pluck()
    .get(idsOf(key)) as number | null;
  const own = getRevenueSync(key)?.since;
  return own !== undefined && (other === null || own > other) ? own : connectedAt;
}

// The ledger

export const saveLedger = (key: RevenueKey, rows: readonly LedgerRow[]): void =>
  upsert('revenue_ledger', key, rows, {
    ...{ kind: 'kind', type: 'type', source_id: 'sourceId', currency: 'currency' },
    ...{ amount: 'amount', fee: 'fee', tax: 'tax', created_at: 'createdAt' },
  });

export interface LedgerSum {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  currency: string;
  kind: LedgerKind;
  type: string;
  /** Entries that brought money in. */
  incoming: number;
  amount: number;
  fee: number;
  tax: number;
}

/** From `from` on and before `to`, both epoch ms. */
export const ledgerSums = (key: RevenueKey, from: number, to: number): LedgerSum[] =>
  getOrgsDb()
    .prepare(
      `SELECT date(created_at / 1000, 'unixepoch') AS day, currency, kind, type,
              SUM(amount > 0) AS incoming, SUM(amount) AS amount, SUM(fee) AS fee,
              SUM(tax) AS tax
         FROM revenue_ledger WHERE ${WHERE} AND created_at >= @from AND created_at < @to
        GROUP BY 1, 2, 3, 4 ORDER BY 1, 2`,
    )
    .all({ ...idsOf(key), from, to }) as LedgerSum[];

/** Every currency a counted entry is in, whenever it was booked. */
export const ledgerCurrencies = (key: RevenueKey): string[] =>
  getOrgsDb()
    .prepare(
      `SELECT DISTINCT currency FROM revenue_ledger
        WHERE ${WHERE} AND (kind <> 'moved' OR fee <> 0) ORDER BY currency`,
    )
    .pluck()
    .all(idsOf(key)) as string[];

// Subscriptions

export const saveSubscriptions = (key: RevenueKey, rows: readonly SubscriptionRow[]): void =>
  upsert(
    'revenue_subscriptions',
    key,
    rows.map((r) => ({
      ...r,
      ...{ collecting: Number(r.collecting), discounted: Number(r.discounted) },
      ...{ taxInclusive: Number(r.taxInclusive), items: JSON.stringify(r.items) },
    })),
    {
      ...{ customer_id: 'customerId', status: 'status', currency: 'currency' },
      ...{ created_at: 'createdAt', trial_end: 'trialEnd', period_start: 'periodStart' },
      ...{ ends_at: 'endsAt', ended_at: 'endedAt', cancel_reason: 'cancelReason' },
      ...{ collecting: 'collecting', discounted: 'discounted', tax_inclusive: 'taxInclusive' },
      ...{ latest_invoice: 'latestInvoice', items: 'items', monthly: 'monthly' },
    },
  );

export const listSubscriptions = (key: RevenueKey): SubscriptionRow[] =>
  (
    getOrgsDb()
      .prepare(`SELECT * FROM revenue_subscriptions WHERE ${WHERE} ORDER BY created_at, id`)
      .all(idsOf(key)) as Row[]
  ).map((r) => ({
    ...{ id: r.id, customerId: r.customer_id, status: r.status, currency: r.currency },
    ...{ createdAt: r.created_at, trialEnd: r.trial_end, periodStart: r.period_start },
    ...{ endsAt: r.ends_at, endedAt: r.ended_at, cancelReason: r.cancel_reason },
    ...{ collecting: r.collecting === 1, discounted: r.discounted === 1 },
    ...{ taxInclusive: r.tax_inclusive === 1, latestInvoice: r.latest_invoice },
    ...{ items: JSON.parse(r.items), monthly: r.monthly },
  }));

export interface TrialRow {
  /** Of the subscription, and the end of the trial. */
  id: string;
  endedAt: number;
  wentOn: boolean;
}

/** What was seen of a trial stays, whatever becomes of the subscription. */
export function saveTrials(key: RevenueKey, rows: readonly TrialRow[]): void {
  const statement = getOrgsDb().prepare(
    `INSERT INTO revenue_trials (${SAME}, id, ended_at, went_on)
     VALUES (${VALUES}, @id, @endedAt, @wentOn)
     ON CONFLICT(${SAME}, id) DO UPDATE SET went_on = MAX(went_on, excluded.went_on)`,
  );
  for (const row of rows) statement.run({ ...row, ...idsOf(key), wentOn: Number(row.wentOn) });
}

export const listTrials = (key: RevenueKey): TrialRow[] =>
  (
    getOrgsDb()
      .prepare(`SELECT id, ended_at, went_on FROM revenue_trials WHERE ${WHERE}`)
      .all(idsOf(key)) as Row[]
  ).map((r) => ({ id: r.id, endedAt: r.ended_at, wentOn: r.went_on === 1 }));

/** The last one of a UTC day stays. */
export const saveSnapshot = (key: RevenueKey, at: number, figures: SubscriptionSnapshot): void =>
  void getOrgsDb()
    .prepare(
      `INSERT OR REPLACE INTO revenue_snapshots (${SAME}, day, at, figures)
       VALUES (${VALUES}, date(@at / 1000, 'unixepoch'), @at, @figures)`,
    )
    .run({ ...idsOf(key), at, figures: JSON.stringify(figures) });

export function getSnapshot(
  key: RevenueKey,
  day: string,
): { at: number; figures: SubscriptionSnapshot } | null {
  const r = getOrgsDb()
    .prepare(`SELECT at, figures FROM revenue_snapshots WHERE ${WHERE} AND day = @day`)
    .get({ ...idsOf(key), day }) as Row | undefined;
  return r ? { at: r.at, figures: JSON.parse(r.figures) } : null;
}

// Refunds, disputes and failed renewals

const RECORD = {
  ...{ charge_id: 'chargeId', amount: 'amount', currency: 'currency', status: 'status' },
  ...{ reason: 'reason', created_at: 'createdAt' },
  ...{ customer_id: 'customerId', paid_at: 'paidAt' },
};
export const saveRefunds = (key: RevenueKey, rows: readonly RefundRow[]): void =>
  upsert('revenue_refunds', key, rows, RECORD);
export const saveDisputes = (key: RevenueKey, rows: readonly DisputeRow[]): void =>
  upsert('revenue_disputes', key, rows, { ...RECORD, due_by: 'dueBy' });

/** A subscription Stripe had as past due: a payment failed, or was not tried. */
export interface FailedRenewal {
  id: string;
  subscriptionId: string;
  /** When the period it was for began. */
  dueAt: number | null;
  /** When the Hub saw it. */
  seenAt: number;
  /**
   * `recovered`: the subscription is active again, because the payment was made or the
   * invoice was given up. Or the subscription `ended`.
   */
  state: 'open' | 'recovered' | 'ended';
  settledAt: number | null;
}

/**
 * Notes what the statuses of the subscriptions say. Stripe has the invoice, which the Hub
 * key may not read, so a payment that failed and was made good between two rounds is missed.
 *
 * One row per invoice, however often Stripe tries it again. Once it gave up (`unpaid`) it
 * still makes an invoice per period and tries none of them, so those are no failures.
 */
export function noteFailedRenewals(
  key: RevenueKey,
  subscriptions: readonly SubscriptionRow[],
  at: number,
): void {
  const db = getOrgsDb();
  const seen = db.prepare(
    `INSERT OR IGNORE INTO revenue_failed_renewals
       (${SAME}, id, subscription_id, due_at, seen_at, state)
     VALUES (${VALUES}, @id, @subscriptionId, @dueAt, @at, 'open')`,
  );
  const settle = db.prepare(
    `UPDATE revenue_failed_renewals SET state = @state, settled_at = @at
      WHERE ${WHERE} AND subscription_id = @subscriptionId AND state = 'open'`,
  );
  const open = db
    .prepare(
      `SELECT 1 FROM revenue_failed_renewals
        WHERE ${WHERE} AND subscription_id = @subscriptionId AND state = 'open'`,
    )
    .pluck();
  for (const s of subscriptions) {
    const of = { ...idsOf(key), subscriptionId: s.id, at };
    if (s.status === 'past_due' || (s.status === 'unpaid' && !open.get(of))) {
      seen.run({ ...of, id: s.latestInvoice ?? `${s.id}:${s.periodStart}`, dueAt: s.periodStart });
    } else if (s.status === 'active' || s.status === 'canceled') {
      settle.run({ ...of, state: s.status === 'active' ? 'recovered' : 'ended' });
    }
  }
}

export interface BillingRecords {
  refunds: RefundRow[];
  disputes: DisputeRow[];
  failedRenewals: FailedRenewal[];
}

/**
 * Each refund, dispute and failed renewal of an account since `since` (epoch ms), newest
 * first. They hold Stripe's ids and no buyer. `customerId` leads to the plans of a payment
 * and must not leave the server.
 */
export function billingRecords(key: RevenueKey, since = 0): BillingRecords {
  const all = (table: string, time: string): Row[] =>
    getOrgsDb()
      .prepare(
        `SELECT * FROM ${table} WHERE ${WHERE} AND ${time} >= @since ORDER BY ${time} DESC, id`,
      )
      .all({ ...idsOf(key), since }) as Row[];
  const record = (r: Row): RefundRow => ({
    ...{ id: r.id, chargeId: r.charge_id, amount: r.amount, currency: r.currency },
    ...{ status: r.status, reason: r.reason, createdAt: r.created_at },
    ...{ customerId: r.customer_id, paidAt: r.paid_at },
  });
  return {
    refunds: all('revenue_refunds', 'created_at').map(record),
    disputes: all('revenue_disputes', 'created_at').map((r) => ({ ...record(r), dueBy: r.due_by })),
    failedRenewals: all('revenue_failed_renewals', 'seen_at').map((r) => ({
      ...{ id: r.id, subscriptionId: r.subscription_id, dueAt: r.due_at, seenAt: r.seen_at },
      ...{ state: r.state, settledAt: r.settled_at },
    })),
  };
}

/** Ids of records whose status is not one of `settled`. */
export const unsettledRecords = (
  key: RevenueKey,
  what: 'refunds' | 'disputes',
  settled: readonly string[],
): string[] =>
  getOrgsDb()
    .prepare(
      `SELECT id FROM revenue_${what}
        WHERE ${WHERE} AND status NOT IN (SELECT value FROM json_each(@settled))`,
    )
    .pluck()
    .all({ ...idsOf(key), settled: JSON.stringify(settled) }) as string[];

// Removal

/** The project is deleted. A later one with its id starts with nothing. */
export function forgetRevenue({ orgId, projectId }: ProjectKey): void {
  const db = getOrgsDb();
  db.transaction(() => {
    for (const table of REVENUE_TABLES) {
      db.prepare(`DELETE FROM ${table} WHERE org_id = ? AND project_id = ?`).run(orgId, projectId);
    }
  })();
}

/** Nothing is kept of an organization that is gone. */
export function forgetRevenueOfOtherOrgs(known: readonly string[]): void {
  const db = getOrgsDb();
  for (const table of REVENUE_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE org_id NOT IN (SELECT value FROM json_each(?))`).run(
      JSON.stringify(known),
    );
  }
}
