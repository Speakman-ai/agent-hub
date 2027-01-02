/**
 * Rows of `stripe-connection-schema.ts`. Keys are encrypted like every other secret of the
 * Hub, and are read with {@link readStripeKeys} only: nothing else here returns one.
 */
import { createHash, randomUUID } from 'crypto';
import { getOrgsDb } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import { decryptSecret, encryptSecret } from '../secret-crypto.js';
import {
  STRIPE_MODES,
  type ManagedPaymentsState,
  type StripeKeyName,
  type StripeMode,
  type StripeRefused,
} from '../../shared/utils/billingConnection.js';
import { recordStripeAccount } from './stripe-account-history.js';
import type { KeyProblem } from './stripe-key-check.js';

type Row = Record<string, any>;

/** What an owner is told about, once each. */
export type StripeFault = 'keys' | 'managed_payments' | StripeRefused;

/** What the app reported Stripe to refuse. At most one of each kind, the newest. */
export interface StoredRefusal {
  what: StripeRefused;
  since: number;
  /** When the app last reported it. */
  lastAt: number;
  /** When Stripe showed that it is over. */
  endedAt: number | null;
  /** When the owner was last told that it began, also of one before this. */
  toldAt: number | null;
  /** Where the search for a later checkout of the app goes on. */
  search?: CheckoutSearch;
}

/** Checkouts from `from` on and before `to`, newest first, of which those to `after` were read. */
export interface CheckoutSearch {
  from: number;
  to: number;
  /** The ID of a Checkout Session. */
  after: string | null;
}

export interface StripeConnection extends ProjectKey {
  mode: StripeMode;
  /** New with every change of the keys. */
  id: string;
  accountId: string;
  accountFrom: 'stripe' | 'person';
  hubKeyLast4: string;
  appKeyLast4: string;
  hasWebhookSecret: boolean;
  /** Checkouts are meant to use Managed Payments. */
  managedExpected: boolean;
  managedState: ManagedPaymentsState;
  managedFrom: 'stripe' | 'person' | null;
  managedAt: number | null;
  state: 'working' | 'broken';
  problems: KeyProblem[];
  checkResult: 'working' | 'broken' | 'unknown';
  checkDetail: string | null;
  checkedAt: number;
  nextCheckAt: number;
  notified: StripeFault[];
  /** Permissions a real write went through with since these keys were entered. */
  writesConfirmed: string[];
  refusals: StoredRefusal[];
  connectedBy: string | null;
  connectedAt: number;
}

export interface StripeRequestRow extends ProjectKey {
  id: string;
  mode: StripeMode;
  action: 'connect' | 'replace' | 'disconnect';
  askedBy: string;
  state: 'waiting' | 'allowed' | 'done' | 'denied' | 'failed';
  detail: string | null;
  createdAt: number;
}

export interface StripeNotice extends ProjectKey {
  sourceKey: string;
  title: string;
  body: string;
}

const toConnection = (r: Row): StripeConnection => ({
  ...{ orgId: r.org_id, projectId: r.project_id, mode: r.mode, id: r.id },
  ...{ accountId: r.account_id, accountFrom: r.account_from },
  ...{ hubKeyLast4: r.hub_key_last4, appKeyLast4: r.app_key_last4 },
  hasWebhookSecret: r.webhook_secret !== null,
  managedExpected: r.managed_expected === 1,
  ...{ managedState: r.managed_state, managedFrom: r.managed_from, managedAt: r.managed_at },
  ...{ state: r.state, problems: JSON.parse(r.problems) },
  ...{ checkResult: r.check_result, checkDetail: r.check_detail, checkedAt: r.checked_at },
  ...{ nextCheckAt: r.next_check_at, notified: JSON.parse(r.notified) },
  ...{ writesConfirmed: JSON.parse(r.writes_confirmed), refusals: JSON.parse(r.refusals) },
  ...{ connectedBy: r.connected_by, connectedAt: r.connected_at },
});

const select = (where: string, ...params: unknown[]): StripeConnection[] =>
  (
    getOrgsDb()
      .prepare(`SELECT * FROM stripe_connections ${where}`)
      .all(...params) as Row[]
  ).map(toConnection);

export const getStripeConnection = (key: ProjectKey, mode: StripeMode): StripeConnection | null =>
  select(
    'WHERE org_id = ? AND project_id = ? AND mode = ?',
    ...[key.orgId, key.projectId, mode],
  )[0] ?? null;

export const listDueStripeConnections = (now: number): StripeConnection[] =>
  select('WHERE next_check_at <= ? ORDER BY next_check_at', now);

/** With something the app reported Stripe to refuse that has not ended. */
export const listRefusedStripeConnections = (): StripeConnection[] =>
  select("WHERE refusals != '[]' ORDER BY connected_at").filter((c) =>
    c.refusals.some((r) => r.endedAt === null),
  );

export const listStripeConnectionOrgs = (): string[] =>
  getOrgsDb().prepare('SELECT DISTINCT org_id FROM stripe_connections').pluck().all() as string[];

export const listStripeProjects = (orgId: string): string[] =>
  getOrgsDb()
    .prepare('SELECT DISTINCT project_id FROM stripe_connections WHERE org_id = ?')
    .pluck()
    .all(orgId) as string[];

/** Other projects, of any organization, that have this account in the same mode. */
export const othersWithAccount = (
  key: ProjectKey,
  mode: StripeMode,
  accountId: string,
): ProjectKey[] =>
  select('WHERE mode = ? AND account_id = ? ORDER BY connected_at', mode, accountId)
    .filter((c) => c.orgId !== key.orgId || c.projectId !== key.projectId)
    .map(({ orgId, projectId }) => ({ orgId, projectId }));

/** The secrets of one connection. Throws when they cannot be decrypted. */
export function readStripeKeys(
  key: ProjectKey,
  mode: StripeMode,
): (Record<StripeKeyName, string> & { webhook: string | null }) | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT hub_key, app_key, webhook_secret FROM stripe_connections
        WHERE org_id = ? AND project_id = ? AND mode = ?`,
    )
    .get(key.orgId, key.projectId, mode) as Row | undefined;
  if (!row) return null;
  return {
    hub: decryptSecret(row.hub_key),
    app: decryptSecret(row.app_key),
    webhook: row.webhook_secret === null ? null : decryptSecret(row.webhook_secret),
  };
}

const changes = new Map<string, number>();
const changeKey = (key: ProjectKey, mode: StripeMode): string =>
  JSON.stringify([key.orgId, key.projectId, mode]);
const changed = (key: ProjectKey, mode: StripeMode): void =>
  void changes.set(changeKey(key, mode), connectionChanges(key, mode) + 1);

/**
 * How often this connection was made, replaced or removed since the Hub started. Work that
 * waits for Stripe compares it, since a connection that is missing before and after can
 * have been made and removed in between. It does not outlive a restart, nor does the work.
 */
export const connectionChanges = (key: ProjectKey, mode: StripeMode): number =>
  changes.get(changeKey(key, mode)) ?? 0;

export interface NewStripeConnection extends ProjectKey {
  mode: StripeMode;
  accountId: string;
  accountFrom: 'stripe' | 'person';
  hubKey: string;
  appKey: string;
  webhookSecret: string | null;
  managedExpected: boolean;
  managedState: ManagedPaymentsState;
  managedFrom: 'stripe' | 'person';
  managedAt: number;
  connectedBy: string | null;
  now: number;
  nextCheckAt: number;
}

/** Keys that were just found to work take the place of the ones before. */
export function saveStripeConnection(c: NewStripeConnection): void {
  changed(c, c.mode);
  const save = getOrgsDb().prepare(
    `INSERT OR REPLACE INTO stripe_connections
         (org_id, project_id, mode, id, account_id, account_from, hub_key, app_key,
          hub_key_last4, app_key_last4, webhook_secret, managed_expected, managed_state,
          managed_from, managed_at, state, check_result, checked_at, next_check_at,
          connected_by, connected_at)
       VALUES (@orgId, @projectId, @mode, @id, @accountId, @accountFrom, @hub, @app,
          @hubLast4, @appLast4, @webhook, @expected, @managedState,
          @managedFrom, @managedAt, 'working', 'working', @now, @nextCheckAt,
          @connectedBy, @now)`,
  );
  getOrgsDb().transaction(() => {
    save.run({
      ...{ orgId: c.orgId, projectId: c.projectId, mode: c.mode, id: randomUUID() },
      ...{ accountId: c.accountId, accountFrom: c.accountFrom },
      ...{ hub: encryptSecret(c.hubKey), app: encryptSecret(c.appKey) },
      ...{ hubLast4: c.hubKey.slice(-4), appLast4: c.appKey.slice(-4) },
      webhook: c.webhookSecret === null ? null : encryptSecret(c.webhookSecret),
      expected: c.managedExpected ? 1 : 0,
      ...{ managedState: c.managedState, managedFrom: c.managedFrom, managedAt: c.managedAt },
      ...{ now: c.now, nextCheckAt: c.nextCheckAt, connectedBy: c.connectedBy },
    });
    recordStripeAccount(c, c.mode, c.accountId, c.now);
  })();
}

/** False when the project has no such connection. */
export const saveWebhookSecret = (
  key: ProjectKey,
  mode: StripeMode,
  secret: string | null,
): boolean =>
  getOrgsDb()
    .prepare(
      `UPDATE stripe_connections SET webhook_secret = ?
        WHERE org_id = ? AND project_id = ? AND mode = ?`,
    )
    .run(secret === null ? null : encryptSecret(secret), key.orgId, key.projectId, mode).changes ===
  1;

export type CheckedFields = Pick<
  StripeConnection,
  | 'managedState'
  | 'managedFrom'
  | 'managedAt'
  | 'state'
  | 'problems'
  | 'checkResult'
  | 'checkDetail'
  | 'checkedAt'
  | 'nextCheckAt'
  | 'notified'
  | 'refusals'
  | 'writesConfirmed'
>;

/** False when the keys were changed since, so what was seen is not about them. */
export const saveStripeCheck = (id: string, c: CheckedFields): boolean =>
  getOrgsDb()
    .prepare(
      `UPDATE stripe_connections
          SET managed_state = @managedState, managed_from = @managedFrom, managed_at = @managedAt,
              state = @state, problems = @problems, check_result = @checkResult,
              check_detail = @checkDetail, checked_at = @checkedAt, next_check_at = @nextCheckAt,
              notified = @notified, refusals = @refusals, writes_confirmed = @writesConfirmed
        WHERE id = @id`,
    )
    .run({
      ...c,
      id,
      problems: JSON.stringify(c.problems),
      notified: JSON.stringify(c.notified),
      refusals: JSON.stringify(c.refusals),
      writesConfirmed: JSON.stringify(c.writesConfirmed),
    }).changes === 1;

export function deleteStripeConnection(
  key: ProjectKey,
  mode: StripeMode,
  now = Date.now(),
): boolean {
  changed(key, mode);
  return getOrgsDb().transaction(() => {
    recordStripeAccount(key, mode, null, now);
    return (
      getOrgsDb()
        .prepare('DELETE FROM stripe_connections WHERE org_id = ? AND project_id = ? AND mode = ?')
        .run(key.orgId, key.projectId, mode).changes === 1
    );
  })();
}

export const saveConfirmedWrites = (id: string, permissions: readonly string[]): void =>
  void getOrgsDb()
    .prepare('UPDATE stripe_connections SET writes_confirmed = ? WHERE id = ?')
    .run(JSON.stringify(permissions), id);

const hashOf = (appKey: string): string => createHash('sha256').update(appKey).digest('hex');

/** A production instance is started with this app key. */
export const saveAppKeyGiven = (
  key: ProjectKey,
  instanceId: string,
  appKey: string,
  now: number,
): void =>
  void getOrgsDb()
    .prepare(
      `INSERT OR REPLACE INTO stripe_app_keys (instance_id, org_id, project_id, key_hash, given_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(instanceId, key.orgId, key.projectId, hashOf(appKey), now);

/**
 * Since when an instance has the app key that is connected now. Null when it was started
 * with another, undefined when nothing was noted at its start. For `appKeySince` alone.
 */
export function notedAppKeySince(
  key: ProjectKey,
  mode: StripeMode,
  instanceId: string,
): number | null | undefined {
  const row = getOrgsDb()
    .prepare(
      `SELECT key_hash, given_at FROM stripe_app_keys
        WHERE instance_id = ? AND org_id = ? AND project_id = ?`,
    )
    .get(instanceId, key.orgId, key.projectId) as Row | undefined;
  if (!row) return undefined;
  const keys = readStripeKeys(key, mode);
  return keys && hashOf(keys.app) === row.key_hash ? (row.given_at as number) : null;
}

/** Everything of a deleted project. */
export function purgeStripe(key: ProjectKey): void {
  for (const mode of STRIPE_MODES) changed(key, mode);
  const db = getOrgsDb();
  db.transaction(() => {
    for (const table of [
      ...['connections', 'connection_requests', 'connection_notices'],
      ...['app_keys', 'account_history'],
    ]) {
      db.prepare(`DELETE FROM stripe_${table} WHERE org_id = ? AND project_id = ?`).run(
        key.orgId,
        key.projectId,
      );
    }
  })();
}

// Changes an agent asked for

const toRequest = (r: Row): StripeRequestRow => ({
  ...{ id: r.id, orgId: r.org_id, projectId: r.project_id, mode: r.mode, action: r.action },
  ...{ askedBy: r.asked_by, state: r.state, detail: r.detail, createdAt: r.created_at },
});

export function insertStripeRequest(
  r: Pick<StripeRequestRow, 'orgId' | 'projectId' | 'mode' | 'action' | 'askedBy'>,
  now: number,
): string {
  const id = randomUUID();
  getOrgsDb()
    .prepare(
      `INSERT INTO stripe_connection_requests
         (id, org_id, project_id, mode, action, asked_by, state, created_at)
       VALUES (@id, @orgId, @projectId, @mode, @action, @askedBy, 'waiting', @now)`,
    )
    .run({ ...r, id, now });
  return id;
}

export function getStripeRequest(id: string): StripeRequestRow | null {
  const row = getOrgsDb()
    .prepare('SELECT * FROM stripe_connection_requests WHERE id = ?')
    .get(id) as Row | undefined;
  return row ? toRequest(row) : null;
}

/** The newest one of a project. */
export function latestStripeRequest(key: ProjectKey): StripeRequestRow | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM stripe_connection_requests WHERE org_id = ? AND project_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(key.orgId, key.projectId) as Row | undefined;
  return row ? toRequest(row) : null;
}

/** False when it had ended already. One that was allowed still waits for the keys. */
export const endStripeRequest = (
  id: string,
  state: 'allowed' | 'done' | 'denied' | 'failed',
  detail: string | null,
  now = Date.now(),
): boolean =>
  getOrgsDb()
    .prepare(
      `UPDATE stripe_connection_requests SET state = ?, detail = ?, ended_at = ?
        WHERE id = ? AND state IN ('waiting', 'allowed')`,
    )
    .run(state, detail, now, id).changes === 1;

export const deleteStripeRequest = (id: string): void =>
  void getOrgsDb().prepare('DELETE FROM stripe_connection_requests WHERE id = ?').run(id);

// What owners are told

let toldOfNotice: (sourceKey: string) => void = () => {};
/** Called after a notice was stored. One that does not get through is sent by the next round. */
export function onStripeNotice(fn: typeof toldOfNotice): void {
  toldOfNotice = fn;
}

export function addStripeNotice(n: StripeNotice, now: number): void {
  const { changes: added } = getOrgsDb()
    .prepare(
      `INSERT OR IGNORE INTO stripe_connection_notices
         (source_key, org_id, project_id, title, body, created_at)
       VALUES (@sourceKey, @orgId, @projectId, @title, @body, @now)`,
    )
    .run({ ...n, now });
  // After the transaction this may be part of.
  if (added) queueMicrotask(() => toldOfNotice(n.sourceKey));
}

export const listUnsentStripeNotices = (): StripeNotice[] =>
  (
    getOrgsDb()
      .prepare('SELECT * FROM stripe_connection_notices WHERE sent_at IS NULL ORDER BY created_at')
      .all() as Row[]
  ).map((r) => ({
    ...{ sourceKey: r.source_key, orgId: r.org_id, projectId: r.project_id },
    ...{ title: r.title, body: r.body },
  }));

export const markStripeNoticeSent = (sourceKey: string, now: number): void =>
  void getOrgsDb()
    .prepare('UPDATE stripe_connection_notices SET sent_at = ? WHERE source_key = ?')
    .run(now, sourceKey);
