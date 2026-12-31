/**
 * Does what the records of `production-database.ts` ask for: makes the databases of
 * apps, measures them, restores backups, tests that they can be restored, and removes
 * databases and old backups.
 *
 * Every minute, and when a record changes, each of them is taken one step further. What
 * to do is read from the database, so after a Hub restart it goes on where it was. A
 * step that was cut short is done again from its start.
 *
 * All of it protects data, so none of it asks the gate for automatic work: a paused
 * project keeps its database, its backups are still tested, and a deleted project's
 * backup is still removed on time.
 *
 * RDS restores a whole instance and nothing smaller, always to a new one. A restore of
 * one app therefore makes a temporary instance as of the second asked for, copies that
 * one database into a new one on the shared instance, and deletes the temporary one. A
 * drill makes one temporary instance for all apps.
 */
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import { runInOrg } from '../org-context.js';
import { getOrgsDb } from '../orgs.js';
import { secondaryHubReason } from '../second-hub.js';
import type { Project } from '../types.js';
import { databaseBytes, databaseTime } from '../../shared/utils/productionDatabase.js';
import { awsDatabaseCloud, copyId, type DatabaseCloud } from './production-database-cloud.js';
import { PRODUCTION_DATABASE_EVENT } from './production-database-event.js';
import {
  createDatabaseServer,
  databaseError,
  type AppDatabaseAddress,
  type DatabaseAddress,
  type DatabaseServer,
} from './production-database-server.js';
import {
  productionDatabaseSettings,
  type ProductionDatabaseService,
} from './production-database-settings.js';
import {
  SIZES_SQL,
  TABLES_SQL,
  closeLogin,
  closeSharedDatabases,
  contentDifference,
  createDatabase,
  createRoles,
  dropDatabase,
  dropRoles,
  endSessions,
  forceStatements,
  forcedTables,
  handOverSchema,
  isolationProblems,
  loginName,
  newCopyName,
  newPassword,
  openLogin,
  otherLogin,
  readEverything,
  setForced,
  type SqlSession,
  type TableContent,
} from './production-database-sql.js';
import { ensureProductionDatabase, removeProductionDatabase } from './production-database.js';
import {
  databasePassword,
  existingDatabaseInUse,
  finishDrill,
  forgetHandout,
  forgetMigrationsOfRemoved,
  forgetOldPassword,
  getDatabase,
  getTemporary,
  inheritMigrations,
  insertDrill,
  insertTemporary,
  lastDrill,
  listCopies,
  listDatabases,
  listDrillApps,
  listDrillResults,
  listHandouts,
  listOpenRestores,
  listTemporaries,
  listUnsentNotices,
  markCopyReady,
  markCopyRemoved,
  markNoticeSent,
  markTemporary,
  nextDatabasePassword,
  patchDatabase,
  readService,
  requestCopyRemoval,
  saveDrillApp,
  saveForcedTables,
  savedForcedTables,
  saveDrillResult,
  saveNotice,
  saveService,
  setDatabasePassword,
  setRestoreState,
  setTemporaryState,
  takeNextPassword,
  temporaryPassword,
  type AppDatabase,
  type DatabaseCopy,
  type DatabaseRestore,
  type Drill,
  type DrillApp,
  type ServiceRecord,
  type Temporary,
} from './production-database-store.js';
import {
  clearPoolNotice,
  listProductionReservations,
  raisePoolNotice,
} from './production-host-pool.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PRODUCTION_DATABASE_CRON = '* * * * *';
/** RDS stores what a restore needs about every five minutes. */
const LOOK_EVERY_MS = 5 * MINUTE;
export const MEASURE_EVERY_MS = HOUR;
export const DRILL_EVERY_MS = 7 * DAY;
/** After a drill that failed. */
export const DRILL_RETRY_MS = DAY;
/** The newest backup may be this old before a drill reports it. */
export const BACKUP_MAX_AGE_MS = HOUR;
/** A restore of an instance takes minutes to hours. Past this it is given up. */
export const TEMPORARY_LIMIT_MS = 4 * HOUR;
/** Percent of the storage limit at which the owner is told. */
export const STORAGE_WARNINGS = [80, 100];
/** Failures of one database before a person is told. */
const TELL_AFTER_FAILURES = 5;
const DATABASES_FULL_NOTICE = 'databases_full';
/** Statements to run after restoring a last backup. There only when a table needs them. */
const forcedKey = (key: string): string => `${key}.after.sql`;
const removalNotice = (id: string): string => `database_removal:${id}`;

export interface DatabaseSupervisorDeps {
  /** In the organization `getActiveOrgId` names. */
  findProject: (id: string) => Project | null;
  /** The notification fan-out. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  /** Told instead of the owner on an install with no sign-in, where none is stored. */
  projectViewers: (projectId: string) => string[];
  /**
   * Ids of the production instances of an app that may still run. Null when that is not
   * known: a password that was changed then stays open.
   */
  runningInstances?: (orgId: string, projectId: string) => string[] | null;
  cloud?: (service: ProductionDatabaseService) => DatabaseCloud;
  server?: () => DatabaseServer;
  orgs?: () => OrgDatabase[];
  now?: () => number;
  log?: (msg: string) => void;
}

const utc = (at: number): string => databaseTime(new Date(at).toISOString());
/**
 * Writes that only make sense together. The Hub can stop between any two others, and
 * then goes on from what is stored.
 */
const atOnce = (write: () => void): void => getOrgsDb().transaction(write)();
const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

export function createProductionDatabaseSupervisor(deps: DatabaseSupervisorDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[production-database] ${m}`));
  const orgs = deps.orgs ?? openOrgDatabases;
  let clients: { key: string; cloud: DatabaseCloud; server: DatabaseServer } | null = null;

  interface Tools {
    service: ProductionDatabaseService;
    cloud: DatabaseCloud;
    server: DatabaseServer;
  }

  function tools(service: ProductionDatabaseService): Tools {
    const key = JSON.stringify(service);
    if (clients?.key !== key) {
      clients = {
        key,
        cloud: (deps.cloud ?? awsDatabaseCloud)(service),
        server: (deps.server ?? createDatabaseServer)(),
      };
    }
    return { service, cloud: clients.cloud, server: clients.server };
  }

  // Work that takes long goes on beside the rounds, one thing at a time per key.

  const working = new Map<string, Promise<void>>();

  function work(key: string, run: () => Promise<void>): void {
    if (working.has(key)) return;
    const done = run()
      .catch((err: unknown) => log(`${key}: ${databaseError(err)}`))
      .finally(() => working.delete(key));
    working.set(key, done);
  }

  // Connections

  async function asAdmin<T>(
    t: Tools,
    database: string,
    run: (sql: SqlSession) => Promise<T>,
  ): Promise<T> {
    const s = readService();
    if (!s) throw new Error('the database service has not answered yet');
    // Asked for each time: RDS changes this password on its own.
    const { user, password } = await t.cloud.admin();
    return t.server.session({ host: s.host, port: s.port, database, user, password }, run);
  }

  const asApp = (d: AppDatabase, database: string, s: Pick<ServiceRecord, 'host' | 'port'>) => ({
    ...{ host: s.host, port: s.port, database },
    ...{ user: loginName(d.name, d.login), password: databasePassword(d.id), role: d.name },
  });

  async function asAdminOnTemporary<T>(
    t: Tools,
    temporary: Temporary,
    database: string,
    run: (sql: SqlSession) => Promise<T>,
  ): Promise<T> {
    const { user } = await t.cloud.admin();
    const at = { host: temporary.host!, port: temporary.port!, database };
    return t.server.session({ ...at, user, password: temporaryPassword(temporary.id) }, run);
  }

  /** On a temporary instance, where the app's logins have whatever password they had then. */
  async function asAppOnTemporary(t: Tools, d: AppDatabase, temporary: Temporary, name: string) {
    const password = newPassword();
    await asAdminOnTemporary(t, temporary, 'postgres', (sql) =>
      openLogin(sql, d.name, 'a', password),
    );
    const at = { host: temporary.host!, port: temporary.port!, database: name };
    return { ...at, user: loginName(d.name, 'a'), password, role: d.name };
  }

  /**
   * Everything of one database of a temporary instance into an empty one. Restores and
   * drills both go through here, so a drill fails where a restore would. `forced` are the
   * source's tables that hide rows from their owner: see `forcedTables`.
   */
  async function copyOver(
    t: Tools,
    from: AppDatabaseAddress,
    to: AppDatabaseAddress,
    forced: readonly string[],
  ): Promise<void> {
    await t.server.session(from, (sql) => setForced(sql, forced, false));
    await t.server.copy(from, to);
    await t.server.session(to, (sql) => setForced(sql, forced, true));
  }

  // The service

  async function look(t: Tools): Promise<void> {
    const known = readService();
    if (known && now() - known.checkedAt < LOOK_EVERY_MS) return;
    const live = await t.cloud.live();
    if (!live.host) return;
    saveService({
      ...{ host: live.host, port: live.port, checkedAt: now() },
      latestRestorableAt: live.latestRestorableAt,
    });
  }

  // Apps that have a place on a production host get a database.

  function inOrg<T>(orgId: string, run: () => T): T | null {
    const org = orgs().find((o) => o.orgId === orgId);
    return org?.handle ? runInOrg({ orgId, handle: org.handle }, run) : null;
  }

  function giveAppsADatabase(): void {
    const at = now();
    let full = false;
    for (const place of listProductionReservations(at, at + 1, at + 1)) {
      if (place.releasedAt !== null) continue;
      inOrg(place.orgId, () => {
        const project = deps.findProject(place.projectId);
        // Its project can be gone while its containers are being stopped.
        if (!project?.autonomy) return;
        const result = ensureProductionDatabase({ project, orgId: place.orgId, now: at });
        if (!result.ok && result.reason === 'production_databases_full') full = true;
      });
    }
    if (!full) return clearPoolNotice(DATABASES_FULL_NOTICE);
    raisePoolNotice(
      DATABASES_FULL_NOTICE,
      'No room for more databases',
      'A production app has no database, because the database service is at its limit of apps. Raise production_database_max_apps in Terraform, or delete a self-running project.',
      at,
    );
  }

  /** The projects of an organization that was deleted have nobody to remove their databases. */
  function removeOrphans(): void {
    const known = new Set(orgs().map((o) => o.orgId));
    for (const d of listDatabases()) {
      if (!known.has(d.orgId)) removeProductionDatabase(d.projectId, d.orgId, now());
    }
  }

  async function makeDatabase(
    t: Tools,
    d: AppDatabase,
    name: string,
    others: string[],
  ): Promise<void> {
    await asAdmin(t, 'postgres', (sql) => createDatabase(sql, d.name, name));
    await asAdmin(t, name, (sql) => handOverSchema(sql, d.name));
    const problems = await asAdmin(t, 'postgres', (sql) =>
      isolationProblems(sql, d.name, [name, ...others]),
    );
    if (problems.length) {
      throw new Error(`the database is not separated from other apps: ${problems.join('; ')}`);
    }
  }

  async function create(t: Tools, d: AppDatabase): Promise<void> {
    await asAdmin(t, 'postgres', async (sql) => {
      await closeSharedDatabases(sql);
      await createRoles(sql, d.name, databasePassword(d.id));
    });
    await makeDatabase(t, d, d.name, []);
    // The way the app will use it.
    const app = asApp(d, d.name, readService()!);
    await t.server.session(app, (sql) => sql.query('SELECT 1'));
    if (getDatabase(d.id)?.removalRequestedAt !== null) return;
    patchDatabase(d.id, { state: 'ready', readyAt: now(), detail: null, failures: 0, retryAt: 0 });
    log(`${d.projectId}: ${d.name} is ready`);
  }

  /** Try again later, a little longer each time. */
  function failed(d: AppDatabase, err: unknown): number {
    const failures = d.failures + 1;
    const detail = databaseError(err);
    log(`${d.projectId} ${d.name}: ${detail}`);
    patchDatabase(d.id, {
      ...{ failures, detail },
      retryAt: now() + Math.min(HOUR, MINUTE * 2 ** Math.min(failures - 1, 6)),
    });
    return failures;
  }

  function notice(d: AppDatabase, key: string, title: string, body: string): void {
    saveNotice({
      sourceKey: `${PRODUCTION_DATABASE_EVENT}:${d.id}:${key}`,
      ...{ orgId: d.orgId, projectId: d.projectId, title, body, now: now() },
    });
  }

  // Passwords

  async function changePassword(t: Tools, d: AppDatabase, password: string): Promise<void> {
    const login = otherLogin(d.login);
    await asAdmin(t, 'postgres', (sql) => openLogin(sql, d.name, login, password));
    takeNextPassword(d.id, login, now());
  }

  async function closeOldLogin(t: Tools, d: AppDatabase): Promise<void> {
    const running = deps.runningInstances?.(d.orgId, d.projectId) ?? null;
    if (!running) return;
    for (const h of listHandouts(d.id)) {
      if (!running.includes(h.instanceId)) forgetHandout(h.instanceId);
    }
    if (!d.oldLoginOpen) return;
    const old = otherLogin(d.login);
    if (listHandouts(d.id).some((h) => h.login === old)) return;
    await asAdmin(t, 'postgres', (sql) => closeLogin(sql, d.name, old));
    forgetOldPassword(d.id);
  }

  // Sizes

  let measuredAt = 0;

  async function measure(t: Tools): Promise<void> {
    const apps = listDatabases().filter(
      (d) => d.state === 'ready' && d.removalRequestedAt === null,
    );
    if (!apps.length) return;
    const due = apps.some((d) => d.measuredAt === null) || now() - measuredAt >= MEASURE_EVERY_MS;
    if (!due) return;
    const rows = await asAdmin(t, 'postgres', (sql) => sql.query(SIZES_SQL));
    const sizes = new Map(rows.map((r) => [String(r.name), Number(r.bytes)]));
    for (const d of apps) {
      // One that cannot be read must not keep the others from being measured.
      await measureOne(t, d, sizes).catch((err: unknown) =>
        log(`${d.name} was not measured: ${databaseError(err)}`),
      );
    }
    measuredAt = now();
  }

  async function measureOne(t: Tools, d: AppDatabase, sizes: Map<string, number>): Promise<void> {
    const name = existingDatabaseInUse(d, now());
    const sizeBytes = sizes.get(name);
    if (sizeBytes === undefined) {
      return notice(
        d,
        `gone:${name}`,
        `The database of ${projectName(d)} is gone`,
        'The database service has no database for this app any more. Restore it in the project settings, under Database.',
      );
    }
    const tables = await asAdmin(t, name, (sql) => sql.query(TABLES_SQL));
    // A switch meanwhile means these numbers are of the other database.
    if (existingDatabaseInUse(d, now()) !== name) return;
    const storedBytes = listCopies(d.id).reduce((sum, c) => sum + (sizes.get(c.name) ?? 0), 0);
    atOnce(() =>
      patchDatabase(d.id, {
        ...{ sizeBytes, storedBytes, tableCount: tables.length, measuredAt: now() },
        tablesSince: tables.length ? (d.tablesSince ?? now()) : null,
        warnedPercent: warnAboutSize(d, sizeBytes),
      }),
    );
  }

  /** Tell the owner once per threshold, and again after it was below it. */
  function warnAboutSize(d: AppDatabase, sizeBytes: number): number {
    const percent = (sizeBytes / d.limitBytes) * 100;
    const reached = STORAGE_WARNINGS.filter((p) => percent >= p).at(-1) ?? 0;
    if (reached > d.warnedPercent) {
      const use = `It holds ${databaseBytes(sizeBytes)} of the ${databaseBytes(d.limitBytes)} an app may store.`;
      notice(
        d,
        `size:${reached}:${now()}`,
        reached === 100
          ? `The database of ${projectName(d)} is over its limit`
          : `The database of ${projectName(d)} is ${reached}% full`,
        `${use} Nothing is stopped at the limit, but the app shares its disk with others. Delete data the app no longer needs, or ask the operator of this Hub for a higher limit.`,
      );
    }
    return reached;
  }

  function projectName(d: AppDatabase): string {
    return inOrg(d.orgId, () => deps.findProject(d.projectId)?.name) || d.projectId;
  }

  // Temporary instances

  async function advanceTemporary(t: Tools, temporary: Temporary): Promise<void> {
    const { id } = temporary;
    if (temporary.doneAt !== null) {
      const there = await t.cloud.describeCopy(id);
      if (!there) {
        markTemporary(id, 'gone_at', now());
        log(`${id} is gone`);
      } else if (there.status !== 'deleting') await t.cloud.deleteCopy(id);
      return;
    }
    if (temporary.state === 'ready' || temporary.state === 'failed') return;
    if (now() - temporary.createdAt > TEMPORARY_LIMIT_MS) {
      setTemporaryState(id, 'failed', {
        detail: `The backup was not restored within ${TEMPORARY_LIMIT_MS / HOUR} hours.`,
      });
      return;
    }
    const status = await t.cloud.describeCopy(id);
    if (!status) {
      await t.cloud.createCopy(id, temporary.restoreTime);
      return;
    }
    if (/fail|incompatible|error/.test(status.status)) {
      setTemporaryState(id, 'failed', {
        detail: `AWS reports the restored copy as ${status.status}.`,
      });
      return;
    }
    if (!status.available || !status.host) return;
    if (temporary.state === 'creating') {
      // The restored instance has the admin password of that time, which RDS has
      // replaced since. Give it one that is known.
      await t.cloud.setCopyPassword(id, temporaryPassword(id));
      setTemporaryState(id, 'securing', { host: status.host, port: status.port });
      return;
    }
    // The change takes a moment to begin, and until then the instance reads as available.
    const { user } = await t.cloud.admin();
    const address: DatabaseAddress = {
      ...{ host: status.host, port: status.port, database: 'postgres' },
      ...{ user, password: temporaryPassword(id) },
    };
    try {
      await t.server.session(address, (sql) => sql.query('SELECT 1'));
    } catch (err) {
      log(`${id} does not accept its password yet: ${databaseError(err)}`);
      return;
    }
    setTemporaryState(id, 'ready');
  }

  // Restores

  async function advanceRestore(t: Tools, r: DatabaseRestore): Promise<void> {
    const end = (state: 'ready' | 'failed', detail: string | null) => {
      setRestoreState(r.id, state, detail, now());
      markTemporary(r.temporaryId, 'done_at', now());
    };
    const fail = (detail: string) =>
      atOnce(() => {
        end('failed', detail);
        // Dropped by `removeSpare`, however often that takes.
        requestCopyRemoval(r.id, now());
        notice(
          d!,
          `restore:${r.id}`,
          `A restore of ${projectName(d!)} failed`,
          `The database could not be restored to ${utc(r.restoreTime)}: ${detail} The app still uses its current database.`,
        );
      });
    const d = getDatabase(r.databaseId);
    if (!d || d.removalRequestedAt !== null) {
      return atOnce(() => end('failed', 'The project was deleted.'));
    }
    const temporary = getTemporary(r.temporaryId);
    if (!temporary || temporary.state === 'failed') {
      return fail(temporary?.detail ?? 'The restored copy is gone.');
    }
    if (temporary.state !== 'ready') return;
    setRestoreState(r.id, 'copying');
    try {
      const from = await asAppOnTemporary(t, d, temporary, r.sourceName);
      await makeDatabase(
        t,
        d,
        r.targetName,
        listCopies(d.id).map((c) => c.name),
      );
      const to = asApp(d, r.targetName, readService()!);
      // Kept before it is taken off: after a restart it is off already, and the restored
      // database would lose it.
      const forced = savedForcedTables(r.id) ?? (await t.server.session(from, forcedTables));
      saveForcedTables(r.id, forced);
      await copyOver(t, from, to, forced);
    } catch (err) {
      return fail(databaseError(err));
    }
    atOnce(() => {
      markCopyReady(r.id, now());
      inheritMigrations(r.sourceName, r.targetName, r.restoreTime);
      end('ready', null);
      notice(
        d,
        `restore:${r.id}`,
        `The database of ${projectName(d)} is restored`,
        `A new database has the data as of ${utc(r.restoreTime)}. The app still uses its current one. Switch in the project settings, under Database.`,
      );
    });
  }

  // Drills

  function startDrill(t: Tools): void {
    const apps = listDatabases().filter(
      (d) => d.state === 'ready' && d.removalRequestedAt === null,
    );
    const latest = readService()?.latestRestorableAt ?? null;
    if (latest === null) return;
    // RDS takes only a time before its newest. A fixed one says what has to be in there.
    const restoreTime = latest - SECOND;
    const covered = apps.filter((d) => d.readyAt! < restoreTime);
    if (!covered.length) return;
    const last = lastDrill();
    if (last) {
      if (last.finishedAt === null) return;
      if (now() - last.startedAt < (last.ok ? DRILL_EVERY_MS : DRILL_RETRY_MS)) return;
    }
    const id = randomUUID();
    const temporaryId = copyId(t.service.instance, id);
    atOnce(() => {
      insertTemporary({ id: temporaryId, restoreTime, password: newPassword(), now: now() });
      insertDrill({ id, temporaryId, restoreTime, startedAt: now() });
      for (const d of covered) {
        const name = existingDatabaseInUse(d, restoreTime);
        const measured = name === existingDatabaseInUse(d, now());
        const known = measured && d.tablesSince !== null && d.tablesSince <= restoreTime;
        saveDrillApp(id, {
          ...{ databaseId: d.id, name },
          tableCount: known ? (d.tableCount ?? 0) : 0,
        });
      }
    });
    log(`restoring the newest backup to ${temporaryId}, to test it`);
  }

  async function checkOne(
    t: Tools,
    d: AppDatabase,
    temporary: Temporary,
    drill: Drill,
    expected: DrillApp,
  ): Promise<string> {
    const app = await asAppOnTemporary(t, d, temporary, expected.name);
    // Gone with the instance if the Hub stops before it is dropped.
    const target = { ...app, database: newCopyName(d.name) };
    let source: TableContent[];
    let difference: string | null;
    try {
      await asAdminOnTemporary(t, temporary, 'postgres', (sql) =>
        createDatabase(sql, d.name, target.database),
      );
      await asAdminOnTemporary(t, temporary, target.database, (sql) => handOverSchema(sql, d.name));
      await copyOver(t, app, target, await t.server.session(app, forcedTables));
      source = await t.server.session(app, readEverything);
      difference = contentDifference(source, await t.server.session(target, readEverything));
    } finally {
      // The next app needs the room.
      await asAdminOnTemporary(t, temporary, 'postgres', (sql) =>
        dropDatabase(sql, target.database),
      ).catch((err: unknown) => log(`${target.database} was not dropped: ${databaseError(err)}`));
    }
    if (source.length === 0 && expected.tableCount) {
      throw new Error(
        `the restored database is empty, and the app had ${plural(expected.tableCount, 'table')}`,
      );
    }
    if (difference) throw new Error(`the restored database is not the same: ${difference}`);
    const rows = source.reduce((sum, table) => sum + table.rows, 0);
    return `Read ${plural(rows, 'row')} in ${plural(source.length, 'table')} from the backup of ${utc(drill.restoreTime)}, and restored the same to a new database.`;
  }

  async function runDrill(t: Tools, drill: Drill, temporary: Temporary): Promise<void> {
    const done = new Set(listDrillResults({ drillId: drill.id }).map((r) => r.databaseId));
    const age = drill.startedAt - drill.restoreTime;
    for (const expected of listDrillApps(drill.id)) {
      const d = getDatabase(expected.databaseId);
      if (!d || d.removalRequestedAt !== null || done.has(d.id)) continue;
      let ok = true;
      let detail: string;
      try {
        if (temporary.state === 'failed') throw new Error(temporary.detail ?? 'no copy');
        detail = await checkOne(t, d, temporary, drill, expected);
        if (age > BACKUP_MAX_AGE_MS) {
          throw new Error(
            `the newest backup was ${Math.round(age / MINUTE)} minutes old, and should be about five`,
          );
        }
      } catch (err) {
        ok = false;
        detail = `The backup could not be restored and read: ${databaseError(err)}.`;
      }
      if (getDatabase(d.id)?.removalRequestedAt !== null) continue;
      // An app with a result is not checked again, so its notice has to be there too.
      atOnce(() => {
        saveDrillResult({ drillId: drill.id, databaseId: d.id, ok, detail, checkedAt: now() });
        if (ok) return;
        notice(
          d,
          `drill:${drill.id}`,
          `The backup of ${projectName(d)} failed its restore test`,
          `${detail} The app is not affected, but its data may not be recoverable. The test runs again tomorrow.`,
        );
      });
    }
    const results = listDrillResults({ drillId: drill.id });
    // Nobody looks at a finished drill again, so its instance would be billed for good.
    atOnce(() => {
      finishDrill(drill.id, temporary.state !== 'failed' && results.every((r) => r.ok), now());
      markTemporary(drill.temporaryId, 'done_at', now());
    });
  }

  function advanceDrill(t: Tools): void {
    startDrill(t);
    const drill = lastDrill();
    if (!drill || drill.finishedAt !== null) return;
    const temporary = getTemporary(drill.temporaryId)!;
    if (temporary.state !== 'ready' && temporary.state !== 'failed') return;
    work('drill', () => runDrill(t, drill, temporary));
  }

  // Removing

  async function removeAll(t: Tools, d: AppDatabase): Promise<void> {
    const copies = listCopies(d.id);
    const s = readService();
    if (!s) return;
    if (d.readyAt !== null && d.backupAt === null) {
      // The app is shut out first, so nothing is written that the backup misses.
      const password = newPassword();
      setDatabasePassword(d.id, password);
      await asAdmin(t, 'postgres', async (sql) => {
        await openLogin(sql, d.name, 'a', password);
        await endSessions(sql, d.name, 'a');
        await closeLogin(sql, d.name, 'b');
      });
      const key = `final/${d.orgId}/${d.projectId}/${d.name}.dump`;
      const from = asApp({ ...d, login: 'a' }, existingDatabaseInUse(d, now()), s);
      await t.server.session(from, async (sql) => {
        const forced = await forcedTables(sql);
        if (!forced.length) return;
        // Stored before it is taken off: after a try that was cut short it is off already.
        const again = forceStatements(forced, true).map((s) => `${s};\n`);
        await t.cloud.putBackup(forcedKey(key), Readable.from(again));
        await setForced(sql, forced, false);
      });
      await t.cloud.putBackup(key, t.server.dump(from));
      const backupAt = now();
      patchDatabase(d.id, {
        ...{ backupKey: key, backupAt },
        backupExpiresAt: backupAt + t.service.finalBackupDays * DAY,
      });
    }
    await asAdmin(t, 'postgres', async (sql) => {
      for (const c of copies) await dropDatabase(sql, c.name);
      await dropRoles(sql, d.name);
    });
    atOnce(() => {
      for (const c of copies) markCopyRemoved(c.id, now());
      for (const h of listHandouts(d.id)) forgetHandout(h.instanceId);
      patchDatabase(d.id, { state: 'removed', removedAt: now(), detail: null, failures: 0 });
      clearPoolNotice(removalNotice(d.id));
    });
    log(`${d.projectId}: ${d.name} is removed, its last backup is kept`);
  }

  /** Tried every round until the database is gone: only then is it forgotten. */
  async function removeSpare(t: Tools, d: AppDatabase, c: DatabaseCopy): Promise<void> {
    if (c.removalRequestedAt === null || c.name === getDatabase(d.id)?.activeName) return;
    await asAdmin(t, 'postgres', (sql) => dropDatabase(sql, c.name));
    markCopyRemoved(c.id, now());
  }

  async function removeOldBackups(t: Tools): Promise<void> {
    for (const d of listDatabases()) {
      if (!d.backupKey || d.backupRemovedAt !== null || now() < d.backupExpiresAt!) continue;
      await t.cloud.deleteBackup(d.backupKey);
      await t.cloud.deleteBackup(forcedKey(d.backupKey));
      patchDatabase(d.id, { backupRemovedAt: now() });
      log(`${d.projectId}: the last backup of ${d.name} is removed`);
    }
  }

  // One round

  function advanceDatabase(t: Tools, d: AppDatabase): void {
    if (d.state === 'removed') return;
    const restore = listOpenRestores().find((r) => r.databaseId === d.id);
    // A restore somebody waits for does not wait with what failed beside it.
    const restoring = restore && d.removalRequestedAt === null;
    if (now() < d.retryAt && !restoring) return;
    work(`database ${d.id}`, async () => {
      try {
        if (d.removalRequestedAt !== null) {
          if (restore) await advanceRestore(t, restore);
          return await removeAll(t, d);
        }
        if (d.state === 'creating') return await create(t, d);
        const password = nextDatabasePassword(d.id);
        // Each for itself: one that keeps failing must not hold up the others.
        const steps = [
          () => (password ? changePassword(t, d, password) : null),
          () => closeOldLogin(t, getDatabase(d.id)!),
          ...listCopies(d.id).map((c) => () => removeSpare(t, d, c)),
          () => (restore ? advanceRestore(t, restore) : null),
        ];
        const errors: unknown[] = [];
        for (const step of steps) {
          try {
            await step();
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length) throw errors[0];
        if (d.failures) patchDatabase(d.id, { failures: 0, retryAt: 0, detail: null });
      } catch (err) {
        // Told at one count, so the count and the notice go together.
        atOnce(() => {
          const failures = failed(getDatabase(d.id) ?? d, err);
          if (failures !== TELL_AFTER_FAILURES) return;
          if (d.removalRequestedAt !== null) {
            raisePoolNotice(
              removalNotice(d.id),
              'The database of a deleted project is still there',
              `Agent Hub could not back up and remove ${d.name}, which belonged to the deleted project ${d.projectId}: ${databaseError(err)} It keeps trying.`,
              now(),
            );
          } else {
            notice(
              d,
              `failed:${now()}`,
              `The database of ${projectName(d)} has a problem`,
              `${databaseError(err)} Agent Hub keeps trying.`,
            );
          }
        });
      }
    });
  }

  async function sendNotices(): Promise<void> {
    for (const n of listUnsentNotices()) {
      await inOrg(n.orgId, async () => {
        const project = deps.findProject(n.projectId);
        // Nobody is left to tell.
        if (!project) return markNoticeSent(n.sourceKey, now());
        const owner = project.autonomy?.ownerUserId;
        const notifyUserIds = owner ? [owner] : deps.projectViewers(n.projectId);
        const { settled } = await deps.notify({
          type: PRODUCTION_DATABASE_EVENT,
          projectId: n.projectId,
          sourceKey: n.sourceKey,
          title: n.title,
          message: n.body,
          notifyUserIds,
        });
        if (notifyUserIds.every((id) => settled.includes(id))) markNoticeSent(n.sourceKey, now());
      });
    }
  }

  async function round(): Promise<void> {
    const { service, enabled } = productionDatabaseSettings();
    if (!service) return;
    const attempt = async (what: string, run: () => void | Promise<void>): Promise<boolean> => {
      try {
        await run();
        return true;
      } catch (err) {
        log(`${what} failed: ${databaseError(err)}`);
        return false;
      }
    };
    if (enabled) await attempt('giving apps a database', giveAppsADatabase);
    // Without a database there is nothing to look after, so AWS is not called at all.
    const inUse = listDatabases().some((d) => d.backupKey !== null || d.state !== 'removed');
    if (!inUse && !listTemporaries().length) return;
    const t = tools(service);
    await attempt('removing databases of deleted organizations', removeOrphans);
    await attempt('asking AWS about the database service', () => look(t));
    for (const temporary of listTemporaries()) {
      await attempt(temporary.id, () => advanceTemporary(t, temporary));
    }
    if (readService()) {
      for (const d of listDatabases()) advanceDatabase(t, d);
      work('measuring', () => measure(t));
      await attempt('the restore drill', () => advanceDrill(t));
    }
    await attempt('removing old backups', () => removeOldBackups(t));
    // A restore can still go back to a deleted database for as long as its backups last.
    const reach = now() - (service.retentionDays + 1) * DAY;
    await attempt('forgetting migrations', () => forgetMigrationsOfRemoved(reach));
    await attempt('notices', sendNotices);
  }

  let running: Promise<void> | null = null;
  let again = false;

  return {
    /** Never throws. A call during a round runs one more after it. */
    tick(): Promise<void> {
      if (secondaryHubReason()) return Promise.resolve();
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        do {
          again = false;
          await round().catch((err: unknown) => log(`round failed: ${databaseError(err)}`));
        } while (again);
      })().finally(() => {
        running = null;
      });
      return running;
    },

    /** Until the work the rounds started is done. */
    async settled(): Promise<void> {
      while (working.size) await Promise.all(working.values());
    },
  };
}
