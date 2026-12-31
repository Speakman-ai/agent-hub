/** Rows of `production-database-schema.ts`. Passwords leave this file only in the clear for whoever signs in. */
import { getOrgsDb } from '../orgs.js';
import { decryptSecret, encryptSecret } from '../secret-crypto.js';
import type { AppLogin } from './production-database-sql.js';

export interface AppDatabase {
  id: string;
  orgId: string;
  projectId: string;
  /** Also the role that owns what is in its databases. */
  name: string;
  state: 'creating' | 'ready' | 'removed';
  detail: string | null;
  failures: number;
  retryAt: number;
  activeName: string;
  login: AppLogin;
  passwordChangedAt: number;
  /** A new password was asked for, or is being set. */
  changingPassword: boolean;
  oldLoginOpen: boolean;
  limitBytes: number;
  /** The database in use. */
  sizeBytes: number | null;
  /** All of the app's databases. */
  storedBytes: number | null;
  tableCount: number | null;
  /** When it was first measured with tables, and has had some at each measurement since. */
  tablesSince: number | null;
  measuredAt: number | null;
  warnedPercent: number;
  createdAt: number;
  readyAt: number | null;
  removalRequestedAt: number | null;
  removedAt: number | null;
  backupKey: string | null;
  backupAt: number | null;
  backupExpiresAt: number | null;
  backupRemovedAt: number | null;
}

const COLUMNS = {
  state: 'state',
  detail: 'detail',
  failures: 'failures',
  retryAt: 'retry_at',
  activeName: 'active_name',
  login: 'login',
  passwordChangedAt: 'password_changed_at',
  oldLoginOpen: 'old_login_open',
  sizeBytes: 'size_bytes',
  storedBytes: 'stored_bytes',
  tableCount: 'table_count',
  tablesSince: 'tables_since',
  measuredAt: 'measured_at',
  warnedPercent: 'warned_percent',
  readyAt: 'ready_at',
  removalRequestedAt: 'removal_requested_at',
  removedAt: 'removed_at',
  backupKey: 'backup_key',
  backupAt: 'backup_at',
  backupExpiresAt: 'backup_expires_at',
  backupRemovedAt: 'backup_removed_at',
} as const;

export type AppDatabasePatch = Partial<Pick<AppDatabase, keyof typeof COLUMNS>>;

type Row = Record<string, unknown>;

const toDatabase = (r: Row): AppDatabase => ({
  id: r.id as string,
  orgId: r.org_id as string,
  projectId: r.project_id as string,
  name: r.name as string,
  state: r.state as AppDatabase['state'],
  detail: r.detail as string | null,
  failures: r.failures as number,
  retryAt: r.retry_at as number,
  activeName: r.active_name as string,
  login: r.login as AppLogin,
  passwordChangedAt: r.password_changed_at as number,
  changingPassword: r.next_password_ciphertext !== null,
  oldLoginOpen: r.old_login_open === 1,
  limitBytes: r.limit_bytes as number,
  sizeBytes: r.size_bytes as number | null,
  storedBytes: r.stored_bytes as number | null,
  tableCount: r.table_count as number | null,
  tablesSince: r.tables_since as number | null,
  measuredAt: r.measured_at as number | null,
  warnedPercent: r.warned_percent as number,
  createdAt: r.created_at as number,
  readyAt: r.ready_at as number | null,
  removalRequestedAt: r.removal_requested_at as number | null,
  removedAt: r.removed_at as number | null,
  backupKey: r.backup_key as string | null,
  backupAt: r.backup_at as number | null,
  backupExpiresAt: r.backup_expires_at as number | null,
  backupRemovedAt: r.backup_removed_at as number | null,
});

export function insertDatabase(args: {
  id: string;
  orgId: string;
  projectId: string;
  name: string;
  password: string;
  limitBytes: number;
  now: number;
}): void {
  const db = getOrgsDb();
  db.prepare(
    `INSERT INTO production_databases
       (id, org_id, project_id, name, state, active_name, password_ciphertext,
        password_changed_at, limit_bytes, created_at)
     VALUES (?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?)`,
  ).run(
    ...[args.id, args.orgId, args.projectId, args.name, args.name],
    ...[encryptSecret(args.password), args.now, args.limitBytes, args.now],
  );
  insertCopy({
    id: args.id,
    databaseId: args.id,
    name: args.name,
    restoredTo: null,
    ready: true,
    now: args.now,
  });
}

export function patchDatabase(id: string, patch: AppDatabasePatch): void {
  const entries = Object.entries(patch) as Array<[keyof typeof COLUMNS, unknown]>;
  if (!entries.length) return;
  getOrgsDb()
    .prepare(
      `UPDATE production_databases SET ${entries.map(([k]) => `${COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`,
    )
    .run(...entries.map(([, v]) => (typeof v === 'boolean' ? Number(v) : v)), id);
}

export function getDatabase(id: string): AppDatabase | null {
  const row = getOrgsDb().prepare('SELECT * FROM production_databases WHERE id = ?').get(id);
  return row ? toDatabase(row as Row) : null;
}

/** The database of a project that was not deleted. */
export function getProjectDatabase(orgId: string, projectId: string): AppDatabase | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM production_databases
        WHERE org_id = ? AND project_id = ? AND removal_requested_at IS NULL`,
    )
    .get(orgId, projectId);
  return row ? toDatabase(row as Row) : null;
}

/** Every app that has, had or is getting one, oldest first. */
export function listDatabases(): AppDatabase[] {
  return (
    getOrgsDb()
      .prepare('SELECT * FROM production_databases ORDER BY created_at, rowid')
      .all() as Row[]
  ).map(toDatabase);
}

export function databasePassword(id: string): string {
  const row = getOrgsDb()
    .prepare('SELECT password_ciphertext AS c FROM production_databases WHERE id = ?')
    .get(id) as { c: string };
  return decryptSecret(row.c);
}

/** The password being set on the other login, or null when none was asked for. */
export function nextDatabasePassword(id: string): string | null {
  const row = getOrgsDb()
    .prepare('SELECT next_password_ciphertext AS c FROM production_databases WHERE id = ?')
    .get(id) as { c: string | null };
  return row.c === null ? null : decryptSecret(row.c);
}

export function setNextDatabasePassword(id: string, password: string): void {
  getOrgsDb()
    .prepare('UPDATE production_databases SET next_password_ciphertext = ? WHERE id = ?')
    .run(encryptSecret(password), id);
}

/** The app gets this login and the new password from now on. */
export function takeNextPassword(id: string, login: AppLogin, now: number): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_databases
          SET old_password_ciphertext = password_ciphertext,
              password_ciphertext = next_password_ciphertext, next_password_ciphertext = NULL,
              login = ?, old_login_open = 1, password_changed_at = ?
        WHERE id = ? AND next_password_ciphertext IS NOT NULL`,
    )
    .run(login, now, id);
}

/** Passwords that open the database now: that of the app, and an old one not closed yet. */
export function openDatabasePasswords(id: string): string[] {
  const row = getOrgsDb()
    .prepare(
      `SELECT password_ciphertext AS now, CASE WHEN old_login_open = 1 THEN old_password_ciphertext END AS old
         FROM production_databases WHERE id = ?`,
    )
    .get(id) as { now: string; old: string | null };
  return [row.now, row.old].flatMap((c) => (c === null ? [] : [decryptSecret(c)]));
}

/** The old login is closed, so its password opens nothing. */
export function forgetOldPassword(id: string): void {
  getOrgsDb()
    .prepare(
      'UPDATE production_databases SET old_login_open = 0, old_password_ciphertext = NULL WHERE id = ?',
    )
    .run(id);
}

/** Replaces the password at once, for an app that is being removed. */
export function setDatabasePassword(id: string, password: string): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_databases
          SET password_ciphertext = ?, next_password_ciphertext = NULL, login = 'a' WHERE id = ?`,
    )
    .run(encryptSecret(password), id);
}

// Copies

export interface DatabaseCopy {
  id: string;
  databaseId: string;
  name: string;
  restoredTo: number | null;
  createdAt: number;
  /** Null while a restore fills it, and when that failed. */
  readyAt: number | null;
  removalRequestedAt: number | null;
}

const toCopy = (r: Row): DatabaseCopy => ({
  id: r.id as string,
  databaseId: r.database_id as string,
  name: r.name as string,
  restoredTo: r.restored_to as number | null,
  createdAt: r.created_at as number,
  readyAt: r.ready_at as number | null,
  removalRequestedAt: r.removal_requested_at as number | null,
});

/** Before the database is created on the server. */
export function insertCopy(args: {
  id: string;
  databaseId: string;
  name: string;
  restoredTo: number | null;
  /** False until {@link markCopyReady}. */
  ready: boolean;
  now: number;
}): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_database_copies (id, database_id, name, restored_to, created_at, ready_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...[args.id, args.databaseId, args.name, args.restoredTo, args.now],
      args.ready ? args.now : null,
    );
}

export function markCopyReady(id: string, now: number): void {
  getOrgsDb()
    .prepare('UPDATE production_database_copies SET ready_at = ? WHERE id = ?')
    .run(now, id);
}

export const isUsableCopy = (c: DatabaseCopy): boolean =>
  c.readyAt !== null && c.removalRequestedAt === null;

/** The databases an app may have on the server, unfinished and unwanted ones included. */
export function listCopies(databaseId: string): DatabaseCopy[] {
  return (
    getOrgsDb()
      .prepare(
        `SELECT * FROM production_database_copies
          WHERE database_id = ? AND removed_at IS NULL ORDER BY created_at, rowid`,
      )
      .all(databaseId) as Row[]
  ).map(toCopy);
}

export function requestCopyRemoval(id: string, now: number): void {
  getOrgsDb()
    .prepare('UPDATE production_database_copies SET removal_requested_at = ? WHERE id = ?')
    .run(now, id);
}

export function markCopyRemoved(id: string, now: number): void {
  getOrgsDb()
    .prepare('UPDATE production_database_copies SET removed_at = ? WHERE id = ?')
    .run(now, id);
}

/** The app works with this database since `at`. */
export function recordDatabaseUse(database: AppDatabase, name: string, at: number): void {
  const db = getOrgsDb();
  db.transaction(() => {
    db.prepare('INSERT INTO production_database_uses (database_id, name, at) VALUES (?, ?, ?)').run(
      database.id,
      name,
      at,
    );
    // What was measured is of the other database.
    db.prepare(
      `UPDATE production_databases
          SET size_bytes = NULL, table_count = NULL, tables_since = NULL, measured_at = NULL,
              warned_percent = 0 WHERE id = ?`,
    ).run(database.id);
  })();
}

/** Which database the app used at a time. */
export function databaseInUseAt(database: AppDatabase, at: number): string {
  const row = getOrgsDb()
    .prepare(
      `SELECT name FROM production_database_uses
        WHERE database_id = ? AND at <= ? ORDER BY at DESC, rowid DESC LIMIT 1`,
    )
    .get(database.id, at) as { name: string } | undefined;
  return row?.name ?? database.name;
}

/**
 * {@link databaseInUseAt}, or the selected one when that did not exist at the time any
 * more: with the app stopped, the database it used can be deleted before it is started
 * with another.
 */
export function existingDatabaseInUse(database: AppDatabase, at: number): string {
  const name = databaseInUseAt(database, at);
  const there = getOrgsDb()
    .prepare(
      `SELECT 1 FROM production_database_copies
        WHERE database_id = ? AND name = ? AND (removed_at IS NULL OR removed_at > ?)`,
    )
    .get(database.id, name, at);
  return there ? name : database.activeName;
}

// The service

export interface ServiceRecord {
  host: string;
  port: number;
  latestRestorableAt: number | null;
  checkedAt: number;
}

export function readService(): ServiceRecord | null {
  const r = getOrgsDb().prepare('SELECT * FROM production_database_service').get() as
    | Row
    | undefined;
  return r
    ? {
        host: r.host as string,
        port: r.port as number,
        latestRestorableAt: r.latest_restorable_at as number | null,
        checkedAt: r.checked_at as number,
      }
    : null;
}

export function saveService(s: ServiceRecord): void {
  getOrgsDb()
    .prepare(
      `INSERT OR REPLACE INTO production_database_service
         (id, host, port, latest_restorable_at, checked_at) VALUES (1, ?, ?, ?, ?)`,
    )
    .run(s.host, s.port, s.latestRestorableAt, s.checkedAt);
}

// Temporary instances

export interface Temporary {
  /** The name of the instance. */
  id: string;
  /** Null for the newest backup. */
  restoreTime: number | null;
  state: 'creating' | 'securing' | 'ready' | 'failed';
  detail: string | null;
  host: string | null;
  port: number | null;
  createdAt: number;
  /** Nobody needs it any more. */
  doneAt: number | null;
}

const toTemporary = (r: Row): Temporary => ({
  id: r.id as string,
  restoreTime: r.restore_time as number | null,
  state: r.state as Temporary['state'],
  detail: r.detail as string | null,
  host: r.host as string | null,
  port: r.port as number | null,
  createdAt: r.created_at as number,
  doneAt: r.done_at as number | null,
});

export function insertTemporary(args: {
  id: string;
  restoreTime: number | null;
  password: string;
  now: number;
}): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_database_temporaries
         (id, restore_time, state, password_ciphertext, created_at) VALUES (?, ?, 'creating', ?, ?)`,
    )
    .run(args.id, args.restoreTime, encryptSecret(args.password), args.now);
}

/** Those that may still exist. */
export function listTemporaries(): Temporary[] {
  return (
    getOrgsDb()
      .prepare(
        'SELECT * FROM production_database_temporaries WHERE gone_at IS NULL ORDER BY created_at, rowid',
      )
      .all() as Row[]
  ).map(toTemporary);
}

export function getTemporary(id: string): Temporary | null {
  const row = getOrgsDb()
    .prepare('SELECT * FROM production_database_temporaries WHERE id = ?')
    .get(id);
  return row ? toTemporary(row as Row) : null;
}

export function temporaryPassword(id: string): string {
  const row = getOrgsDb()
    .prepare('SELECT password_ciphertext AS c FROM production_database_temporaries WHERE id = ?')
    .get(id) as { c: string };
  return decryptSecret(row.c);
}

export function setTemporaryState(
  id: string,
  state: Temporary['state'],
  more: { detail?: string; host?: string; port?: number } = {},
): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_database_temporaries
          SET state = ?, detail = ?, host = COALESCE(?, host), port = COALESCE(?, port) WHERE id = ?`,
    )
    .run(state, more.detail ?? null, more.host ?? null, more.port ?? null, id);
}

export function markTemporary(id: string, what: 'done_at' | 'gone_at', now: number): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_database_temporaries SET ${what} = ? WHERE id = ? AND ${what} IS NULL`,
    )
    .run(now, id);
}

// Restores

export interface DatabaseRestore {
  id: string;
  databaseId: string;
  temporaryId: string;
  sourceName: string;
  targetName: string;
  restoreTime: number;
  state: 'restoring' | 'copying' | 'ready' | 'failed';
  detail: string | null;
  createdAt: number;
  finishedAt: number | null;
}

const toRestore = (r: Row): DatabaseRestore => ({
  id: r.id as string,
  databaseId: r.database_id as string,
  temporaryId: r.temporary_id as string,
  sourceName: r.source_name as string,
  targetName: r.target_name as string,
  restoreTime: r.restore_time as number,
  state: r.state as DatabaseRestore['state'],
  detail: r.detail as string | null,
  createdAt: r.created_at as number,
  finishedAt: r.finished_at as number | null,
});

export function insertRestore(
  r: Pick<
    DatabaseRestore,
    'id' | 'databaseId' | 'temporaryId' | 'sourceName' | 'targetName' | 'restoreTime' | 'createdAt'
  > & { userId: string | null },
): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_database_restores
         (id, database_id, temporary_id, source_name, target_name, restore_time, state, user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'restoring', ?, ?)`,
    )
    .run(
      ...[r.id, r.databaseId, r.temporaryId, r.sourceName, r.targetName],
      ...[r.restoreTime, r.userId, r.createdAt],
    );
}

export function setRestoreState(
  id: string,
  state: DatabaseRestore['state'],
  detail: string | null = null,
  finishedAt: number | null = null,
): void {
  getOrgsDb()
    .prepare(
      'UPDATE production_database_restores SET state = ?, detail = ?, finished_at = ? WHERE id = ?',
    )
    .run(state, detail, finishedAt, id);
}

/** Null until {@link saveForcedTables}. */
export function savedForcedTables(restoreId: string): string[] | null {
  const json = getOrgsDb()
    .prepare('SELECT forced_tables FROM production_database_restores WHERE id = ?')
    .pluck()
    .get(restoreId) as string | null;
  return json === null ? null : (JSON.parse(json) as string[]);
}

export function saveForcedTables(restoreId: string, tables: readonly string[]): void {
  getOrgsDb()
    .prepare('UPDATE production_database_restores SET forced_tables = ? WHERE id = ?')
    .run(JSON.stringify(tables), restoreId);
}

/** Newest first. */
export function listRestores(databaseId: string, limit: number): DatabaseRestore[] {
  return (
    getOrgsDb()
      .prepare(
        `SELECT * FROM production_database_restores
          WHERE database_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(databaseId, limit) as Row[]
  ).map(toRestore);
}

export function listOpenRestores(): DatabaseRestore[] {
  return (
    getOrgsDb()
      .prepare(
        `SELECT * FROM production_database_restores
          WHERE state IN ('restoring', 'copying') ORDER BY created_at, rowid`,
      )
      .all() as Row[]
  ).map(toRestore);
}

// Drills

export interface Drill {
  id: string;
  temporaryId: string;
  restoreTime: number;
  startedAt: number;
  finishedAt: number | null;
  ok: boolean | null;
}

const toDrill = (r: Row): Drill => ({
  id: r.id as string,
  temporaryId: r.temporary_id as string,
  restoreTime: r.restore_time as number,
  startedAt: r.started_at as number,
  finishedAt: r.finished_at as number | null,
  ok: r.ok === null ? null : r.ok === 1,
});

export function insertDrill(d: Omit<Drill, 'finishedAt' | 'ok'>): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_database_drills (id, temporary_id, restore_time, started_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(d.id, d.temporaryId, d.restoreTime, d.startedAt);
}

export function lastDrill(): Drill | null {
  const row = getOrgsDb()
    .prepare(
      'SELECT * FROM production_database_drills ORDER BY started_at DESC, rowid DESC LIMIT 1',
    )
    .get();
  return row ? toDrill(row as Row) : null;
}

/** What a drill looks for in one app's part of the backup. */
export interface DrillApp {
  databaseId: string;
  name: string;
  /** Tables it is known to have had. 0 when that is not known. */
  tableCount: number;
}

export function saveDrillApp(drillId: string, a: DrillApp): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_database_drill_apps (drill_id, database_id, name, table_count)
       VALUES (?, ?, ?, ?)`,
    )
    .run(drillId, a.databaseId, a.name, a.tableCount);
}

export function listDrillApps(drillId: string): DrillApp[] {
  return getOrgsDb()
    .prepare(
      `SELECT database_id AS databaseId, name, table_count AS tableCount
         FROM production_database_drill_apps WHERE drill_id = ? ORDER BY rowid`,
    )
    .all(drillId) as DrillApp[];
}

export function finishDrill(id: string, ok: boolean, now: number): void {
  getOrgsDb()
    .prepare('UPDATE production_database_drills SET ok = ?, finished_at = ? WHERE id = ?')
    .run(Number(ok), now, id);
}

export interface DrillResult {
  drillId: string;
  databaseId: string;
  ok: boolean;
  detail: string;
  checkedAt: number;
}

const toResult = (r: Row): DrillResult => ({
  drillId: r.drill_id as string,
  databaseId: r.database_id as string,
  ok: r.ok === 1,
  detail: r.detail as string,
  checkedAt: r.checked_at as number,
});

export function saveDrillResult(r: DrillResult): void {
  getOrgsDb()
    .prepare(
      `INSERT OR REPLACE INTO production_database_drill_results
         (drill_id, database_id, ok, detail, checked_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(r.drillId, r.databaseId, Number(r.ok), r.detail, r.checkedAt);
}

/** Results of one drill, or of one app's database, newest first. */
export function listDrillResults(by: { drillId: string } | { databaseId: string }): DrillResult[] {
  const [column, value] =
    'drillId' in by ? ['drill_id', by.drillId] : ['database_id', by.databaseId];
  return (
    getOrgsDb()
      .prepare(
        `SELECT * FROM production_database_drill_results
          WHERE ${column} = ? ORDER BY checked_at DESC, rowid DESC`,
      )
      .all(value) as Row[]
  ).map(toResult);
}

// Which copy of the app got which login

export function saveHandout(h: {
  instanceId: string;
  databaseId: string;
  login: AppLogin;
  name: string;
  now: number;
}): void {
  getOrgsDb()
    .prepare(
      `INSERT OR REPLACE INTO production_database_handouts (instance_id, database_id, login, name, at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(h.instanceId, h.databaseId, h.login, h.name, h.now);
}

export function listHandouts(
  databaseId: string,
): Array<{ instanceId: string; login: AppLogin; name: string; at: number }> {
  return getOrgsDb()
    .prepare(
      `SELECT instance_id AS instanceId, login, name, at FROM production_database_handouts
        WHERE database_id = ?`,
    )
    .all(databaseId) as Array<{ instanceId: string; login: AppLogin; name: string; at: number }>;
}

export function forgetHandout(instanceId: string): void {
  getOrgsDb()
    .prepare('DELETE FROM production_database_handouts WHERE instance_id = ?')
    .run(instanceId);
}

// Migrations

export interface DatabaseMigration {
  instanceId: string;
  /** The database it was run on. */
  name: string;
  commitSha: string;
  /** The machine that took the start. Null while none has. */
  hostInstanceId: string | null;
  startedAt: number;
  finishedAt: number | null;
  ok: boolean | null;
  detail: string | null;
}

const toMigration = (r: Row): DatabaseMigration => ({
  instanceId: r.instance_id as string,
  name: r.name as string,
  commitSha: r.commit_sha as string,
  hostInstanceId: r.host_instance_id as string | null,
  startedAt: r.started_at as number,
  finishedAt: r.finished_at as number | null,
  ok: r.ok === null ? null : r.ok === 1,
  detail: r.detail as string | null,
});

export function getMigration(instanceId: string): DatabaseMigration | null {
  const row = getOrgsDb()
    .prepare('SELECT * FROM production_database_migrations WHERE instance_id = ?')
    .get(instanceId);
  return row ? toMigration(row as Row) : null;
}

/** Those that hold the right to migrate their database. */
export function listOpenMigrations(): DatabaseMigration[] {
  return (
    getOrgsDb()
      .prepare('SELECT * FROM production_database_migrations WHERE finished_at IS NULL')
      .all() as Row[]
  ).map(toMigration);
}

/** Whether this commit's migration went through on this database. */
export function isMigrated(name: string, commitSha: string): boolean {
  return (
    getOrgsDb()
      .prepare('SELECT 1 FROM production_database_migrated WHERE name = ? AND commit_sha = ?')
      .get(name, commitSha) !== undefined
  );
}

/**
 * A restored database has had the migrations its source had by then. One whose end the
 * Hub heard of only after that time is run again: it may not be in there.
 */
export function inheritMigrations(source: string, target: string, restoredTo: number): void {
  getOrgsDb()
    .prepare(
      `INSERT OR IGNORE INTO production_database_migrated (name, commit_sha, at)
       SELECT ?, commit_sha, at FROM production_database_migrated WHERE name = ? AND at <= ?`,
    )
    .run(target, source, restoredTo);
}

/** Those of a deleted project's databases, and of others that were deleted before a time. */
export function forgetMigrationsOfRemoved(before: number): void {
  getOrgsDb()
    .prepare(
      `DELETE FROM production_database_migrated WHERE name IN (
         SELECT c.name FROM production_database_copies c
           JOIN production_databases d ON d.id = c.database_id
          WHERE c.removed_at IS NOT NULL AND (d.removed_at IS NOT NULL OR c.removed_at < ?))`,
    )
    .run(before);
}

/** The version that holds the right to migrate this database. A unique index allows one. */
export const migrationHolder = (name: string): string | null =>
  (getOrgsDb()
    .prepare(
      'SELECT instance_id FROM production_database_migrations WHERE name = ? AND finished_at IS NULL',
    )
    .pluck()
    .get(name) ?? null) as string | null;

/**
 * Take the right to migrate a database for a start on one machine, or keep it. False
 * while another version has it, or while an earlier start of this version may still be
 * migrating on another machine or in another database.
 */
export function reserveMigration(
  m: Pick<DatabaseMigration, 'instanceId' | 'name' | 'commitSha' | 'startedAt'> & {
    hostInstanceId: string;
  },
): boolean {
  const db = getOrgsDb();
  return db
    .transaction(() => {
      const holder = migrationHolder(m.name);
      if (holder !== null && holder !== m.instanceId) return false;
      const own = getMigration(m.instanceId);
      const taken = own?.finishedAt === null ? own.hostInstanceId : null;
      if (taken !== null && (taken !== m.hostInstanceId || own!.name !== m.name)) return false;
      db.prepare(
        `INSERT OR REPLACE INTO production_database_migrations
           (instance_id, name, commit_sha, host_instance_id, started_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(m.instanceId, m.name, m.commitSha, taken, m.startedAt);
      return true;
    })
    .immediate();
}

/** A machine took the start, so from now on only it can say that the migration is over. */
export function assignMigration(instanceId: string, hostInstanceId: string): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_database_migrations SET host_instance_id = ?
        WHERE instance_id = ? AND finished_at IS NULL`,
    )
    .run(hostInstanceId, instanceId);
}

/** Since when the machine of a migration is known to be gone. Null: it is there. */
export function noteMigrationHost(instanceId: string, gone: boolean, now: number): number | null {
  return getOrgsDb()
    .prepare(
      `UPDATE production_database_migrations
          SET host_gone_since = CASE WHEN ? THEN COALESCE(host_gone_since, ?) END
        WHERE instance_id = ? RETURNING host_gone_since`,
    )
    .pluck()
    .get(Number(gone), now, instanceId) as number | null;
}

/** It failed, and something of it may still run, so its version keeps the right for now. */
export function noteMigrationFailure(instanceId: string, detail: string): void {
  getOrgsDb()
    .prepare(
      `UPDATE production_database_migrations SET ok = 0, detail = ?
        WHERE instance_id = ? AND finished_at IS NULL`,
    )
    .run(detail, instanceId);
}

/**
 * Give the right back, with a failure that was noted or else without a result. Only once
 * nothing of that start can be running.
 */
export function releaseMigration(instanceId: string, now: number): void {
  const db = getOrgsDb();
  db.transaction(() => {
    db.prepare(
      `UPDATE production_database_migrations SET finished_at = ?
        WHERE instance_id = ? AND finished_at IS NULL AND ok = 0`,
    ).run(now, instanceId);
    db.prepare(
      'DELETE FROM production_database_migrations WHERE instance_id = ? AND finished_at IS NULL',
    ).run(instanceId);
  })();
}

export function endMigration(
  instanceId: string,
  ok: boolean,
  detail: string | null,
  now: number,
): void {
  const db = getOrgsDb();
  db.transaction(() => {
    const ended = db
      .prepare(
        `UPDATE production_database_migrations SET ok = ?, detail = ?, finished_at = ?
          WHERE instance_id = ? AND finished_at IS NULL RETURNING name, commit_sha`,
      )
      .get(Number(ok), detail, now, instanceId) as { name: string; commit_sha: string } | undefined;
    if (!ended || !ok) return;
    db.prepare(
      'INSERT OR IGNORE INTO production_database_migrated (name, commit_sha, at) VALUES (?, ?, ?)',
    ).run(ended.name, ended.commit_sha, now);
  })();
}

// Notices to the person a project reports to

export interface DatabaseNotice {
  sourceKey: string;
  orgId: string;
  projectId: string;
  title: string;
  body: string;
}

/** The same key is sent once. */
export function saveNotice(n: DatabaseNotice & { now: number }): void {
  getOrgsDb()
    .prepare(
      `INSERT OR IGNORE INTO production_database_notices
         (source_key, org_id, project_id, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(n.sourceKey, n.orgId, n.projectId, n.title, n.body, n.now);
}

export function listUnsentNotices(): DatabaseNotice[] {
  return getOrgsDb()
    .prepare(
      `SELECT source_key AS sourceKey, org_id AS orgId, project_id AS projectId, title, body
         FROM production_database_notices WHERE sent_at IS NULL ORDER BY created_at, rowid`,
    )
    .all() as DatabaseNotice[];
}

export function markNoticeSent(sourceKey: string, now: number): void {
  getOrgsDb()
    .prepare('UPDATE production_database_notices SET sent_at = ? WHERE source_key = ?')
    .run(now, sourceKey);
}
