/**
 * The PostgreSQL database of a self-running project's app.
 *
 * What other modules use:
 *   - {@link ensureProductionDatabase}: give an app one. Asking again changes nothing
 *   - {@link removeProductionDatabase}: a project was deleted
 *   - {@link withBuildPlaceholder} and {@link startPlan}: how the connection string
 *     reaches the app, and nothing else
 *   - {@link productionMigrationOf}: how the migration of a version went
 *   - {@link listProductionDatabaseUsage}: storage and hours, for costs
 *   - {@link listRestoreDrillResults}: for the operations report
 *
 * These calls only change records. `production-database-supervisor.ts` acts on them.
 *
 * The connection string is `DATABASE_URL`. Production images are built on the CI
 * fleet, which runs code agents wrote, so a build gets {@link DATABASE_URL_PLACEHOLDER}
 * in its place. The real one is put in when a production host takes the start job. It
 * is therefore in no secret store that pull request, QA or deploy jobs read, and in no
 * stored plan, where it would outlive a changed password.
 *
 * A version of the app brings its `migrate` command along in its plan, and its host runs
 * that before any of its containers (`finalize/runner-agent-production.ts`). A version
 * whose migration failed is never live, so whoever switches traffic to live versions
 * only (`makeProductionInstanceCurrent`) leaves visitors with the old one.
 */
import { randomUUID } from 'crypto';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { secondaryHubReason } from '../second-hub.js';
import type { Project } from '../types.js';
import {
  databaseTime,
  type ProductionDatabaseWire,
} from '../../shared/utils/productionDatabase.js';
import type { ProductionAppPlan } from './production-app-plan.js';
import { copyId } from './production-database-cloud.js';
import { productionDatabaseSettings } from './production-database-settings.js';
import { loginName, newCopyName, newDatabaseName, newPassword } from './production-database-sql.js';
import {
  assignMigration,
  databaseInUseAt,
  existingDatabaseInUse,
  databasePassword,
  getDatabase,
  getMigration,
  getProjectDatabase,
  insertCopy,
  insertDatabase,
  insertRestore,
  insertTemporary,
  isMigrated,
  isUsableCopy,
  listCopies,
  listDatabases,
  listDrillResults,
  listHandouts,
  listOpenRestores,
  listRestores,
  openDatabasePasswords,
  patchDatabase,
  readService,
  recordDatabaseUse,
  requestCopyRemoval,
  reserveMigration,
  saveHandout,
  setNextDatabasePassword,
  type AppDatabase,
  type DatabaseMigration,
} from './production-database-store.js';

export const DATABASE_URL = 'DATABASE_URL';
/** `.invalid` never resolves, so a build that tries to use it fails at once. */
export const DATABASE_URL_PLACEHOLDER =
  'postgresql://placeholder:placeholder@database.invalid:5432/placeholder';

/** For whoever plans or writes an app that has to run in production. */
export const DATABASE_RULE = `Data that has to last lives in the PostgreSQL database Agent Hub gives the live app. Its address arrives as the variable \`${DATABASE_URL}\`, which the compose file has to pass on, with the app's own database service as the default for previews and tests: \`${DATABASE_URL}: \${${DATABASE_URL}:-postgres://app:app@db:5432/app}\`. A database service, a named volume or a file inside a container keeps nothing in production. Do not list the variable under \`secrets\`.`;

const DAY = 24 * 60 * 60_000;
/** Databases an app may have besides the one it uses. */
export const MAX_SPARE_DATABASES = 2;
/** Temporary instances for restores at one time. Each is billed by the hour. */
const MAX_OPEN_RESTORES = 3;
const SHOWN_RESTORES = 5;

export type DatabaseRefusal =
  | 'project_not_self_running'
  | 'production_database_not_on_this_hub'
  | 'production_database_not_set_up'
  | 'production_hosting_off'
  | 'production_databases_full'
  | 'production_database_not_ready'
  | 'restore_time_not_covered'
  | 'restore_under_way'
  | 'too_many_databases'
  | 'too_many_restores'
  | 'database_not_found'
  | 'database_in_use'
  | 'password_change_under_way';

export type DatabaseResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; reason: DatabaseRefusal; message: string };

const refuse = (reason: DatabaseRefusal, message: string) => ({
  ok: false as const,
  reason,
  message,
});

let wake: () => void = () => {};
/** Called after a change the supervisor should act on now rather than at its next tick. */
export function onProductionDatabaseChange(fn: () => void): void {
  wake = fn;
}

const NOT_READY = refuse(
  'production_database_not_ready',
  'This app has no database that is ready.',
);

function notHere(): ReturnType<typeof refuse> | null {
  const second = secondaryHubReason();
  if (second) {
    return refuse(
      'production_database_not_on_this_hub',
      `The database service belongs to the live Hub, and ${second}.`,
    );
  }
  return productionDatabaseSettings().service
    ? null
    : refuse(
        'production_database_not_set_up',
        'The database service has not been set up with Terraform.',
      );
}

const isFull = (maxApps: number): boolean =>
  listDatabases().filter((d) => d.removedAt === null).length >= maxApps;

/** Give a project's app a database of its own. The one it has is returned as it is. */
export function ensureProductionDatabase(args: {
  project: Project;
  orgId?: string;
  now?: number;
}): DatabaseResult<{ database: AppDatabase }> {
  const { project, now = Date.now() } = args;
  const orgId = args.orgId ?? getActiveOrgId();
  // Present only on a project created with the option, on or off right now.
  if (!project.autonomy) {
    return refuse(
      'project_not_self_running',
      'Only a project created with the self-running option can have a production database.',
    );
  }
  const refused = notHere();
  if (refused) return refused;
  const { enabled, service } = productionDatabaseSettings();
  const db = getOrgsDb();
  const result = db
    .transaction((): DatabaseResult<{ database: AppDatabase; made: boolean }> => {
      const existing = getProjectDatabase(orgId, project.id);
      if (existing) return { ok: true, database: existing, made: false };
      if (!enabled) {
        return refuse('production_hosting_off', 'Production hosting is turned off on this Hub.');
      }
      if (isFull(service!.maxApps)) {
        return refuse(
          'production_databases_full',
          `The database service is at its limit of ${service!.maxApps} apps.`,
        );
      }
      const id = randomUUID();
      insertDatabase({
        ...{ id, orgId, projectId: project.id, now },
        name: newDatabaseName(),
        password: newPassword(),
        limitBytes: service!.appStorageBytes,
      });
      return { ok: true, database: getDatabase(id)!, made: true };
    })
    .immediate();
  if (result.ok && result.made) wake();
  return result;
}

/**
 * The project is gone: its app is shut out, a last backup is made, then its databases
 * and roles are dropped. False when it had none.
 */
export function removeProductionDatabase(
  projectId: string,
  orgId = getActiveOrgId(),
  now = Date.now(),
): boolean {
  const database = getProjectDatabase(orgId, projectId);
  if (!database) return false;
  patchDatabase(database.id, {
    removalRequestedAt: now,
    detail: null,
    failures: 0,
    retryAt: 0,
  });
  wake();
  return true;
}

// The connection string

/**
 * The variables of a production build. A `DATABASE_URL` somebody set in the production
 * environment's secrets stays: the app then uses that database.
 */
export function withBuildPlaceholder(
  orgId: string,
  projectId: string,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  return getProjectDatabase(orgId, projectId)
    ? { [DATABASE_URL]: DATABASE_URL_PLACEHOLDER, ...env }
    : { ...env };
}

export function connectionString(database: AppDatabase): string {
  const service = readService();
  if (database.state !== 'ready' || database.removalRequestedAt !== null || !service) {
    throw new Error(NOT_READY.message);
  }
  const user = loginName(database.name, database.login);
  return `postgresql://${user}:${databasePassword(database.id)}@${service.host}:${service.port}/${database.activeName}`;
}

const usesDatabase = (plan: ProductionAppPlan): boolean =>
  plan.services.some((s) => Object.values(s.env).some((v) => v.includes(DATABASE_URL_PLACEHOLDER)));

/** Whether an app has to wait for its database before it can be started. */
export function waitsForDatabase(
  orgId: string,
  projectId: string,
  plan: ProductionAppPlan,
): boolean {
  return usesDatabase(plan) && getProjectDatabase(orgId, projectId)?.state !== 'ready';
}

/**
 * The database a version has to migrate before it starts, as migrations are recorded by.
 * Null when it brings none, or that of this commit went through already.
 */
export function migrationToRun(args: {
  orgId: string;
  projectId: string;
  commitSha: string;
  plan: ProductionAppPlan;
}): string | null {
  const { orgId, projectId, commitSha, plan } = args;
  if (!plan.migrate) return null;
  const database = usesDatabase(plan) ? getProjectDatabase(orgId, projectId) : null;
  // An app with a database from elsewhere can bring a migration too.
  const name = database?.activeName ?? `elsewhere:${orgId}/${projectId}`;
  return isMigrated(name, commitSha) ? null : name;
}

/**
 * Visitors get this version now, so the database it was started with is the one in use.
 * Call it when the current version went live, and when a live one becomes current.
 *
 * Not when it is started: a start that fails has used nothing, and a restore has to find
 * the database the app last worked with. Once live, `fromItsStart` counts what it wrote
 * on the way there too.
 */
export function noteDatabaseInUse(
  orgId: string,
  projectId: string,
  instanceId: string,
  { now = Date.now(), fromItsStart = false } = {},
): void {
  const database = getProjectDatabase(orgId, projectId);
  const handout = database && listHandouts(database.id).find((h) => h.instanceId === instanceId);
  if (!handout || databaseInUseAt(database, now) === handout.name) return;
  recordDatabaseUse(database, handout.name, fromItsStart ? handout.at : now);
}

/**
 * The plan one copy of the app is started from: the placeholder of the build is
 * replaced by the connection string in the variables of its services, also inside a
 * longer value. Only for the production host that takes the start job.
 *
 * Remembers which login the copy got, so that a changed password is only closed once
 * no running copy uses it. Leaves the migration out when that of this commit already
 * went through on the database: moving to another host does not run it again.
 *
 * Throws while the database is not ready: started without it, the app would crash.
 */
export function startPlan(args: {
  orgId: string;
  projectId: string;
  /** The production instance that is being started. */
  instanceId: string;
  commitSha: string;
  /** The machine that takes the job. */
  hostInstanceId: string;
  plan: ProductionAppPlan;
  now?: number;
}): ProductionAppPlan {
  const { orgId, projectId, instanceId, commitSha, hostInstanceId, plan, now = Date.now() } = args;
  const uses = usesDatabase(plan);
  const database = uses ? getProjectDatabase(orgId, projectId) : null;
  if (uses && !database) throw new Error(NOT_READY.message);
  const url = database ? connectionString(database) : '';
  const { migrate, ...rest } = plan;
  const name = migrationToRun(args);
  getOrgsDb().transaction(() => {
    // Reserved before the job was queued. Another database may have been selected since.
    if (name !== null) {
      const about = { instanceId, name, commitSha, hostInstanceId, startedAt: now };
      if (!reserveMigration(about)) throw new Error('Another version is migrating the database.');
      assignMigration(instanceId, hostInstanceId);
    }
    if (database) {
      saveHandout({
        ...{ instanceId, databaseId: database.id, now },
        ...{ login: database.login, name: database.activeName },
      });
    }
  })();
  return {
    ...rest,
    ...(name !== null && migrate ? { migrate } : {}),
    services: plan.services.map((s) => ({
      ...s,
      env: Object.fromEntries(
        Object.entries(s.env).map(([k, v]) => [
          k,
          v.replaceAll(DATABASE_URL_PLACEHOLDER, () => url),
        ]),
      ),
    })),
  };
}

/** How the migration a version was started with went. Null when it had none to run. */
export const productionMigrationOf = (instanceId: string): DatabaseMigration | null =>
  getMigration(instanceId);

/** What must be masked in anything the app or its migration prints. */
export function databaseSecretsToMask(orgId: string, projectId: string): string[] {
  const database = getProjectDatabase(orgId, projectId);
  return database ? openDatabasePasswords(database.id) : [];
}

// What a person asks for in the project's settings

/** The span of time a restore can go to, or null before the first backup. */
export function restorableSpan(database: AppDatabase): { from: number; to: number } | null {
  const to = readService()?.latestRestorableAt ?? null;
  const { service } = productionDatabaseSettings();
  if (to === null || database.readyAt === null || to <= database.readyAt) return null;
  return {
    from: service ? Math.max(database.readyAt, to - service.retentionDays * DAY) : database.readyAt,
    to,
  };
}

/** Start a restore into a new database. The one in use is not touched. */
export function requestRestore(args: {
  projectId: string;
  orgId?: string;
  restoreTime: number;
  userId: string | null;
  now?: number;
}): DatabaseResult<{ restoreId: string }> {
  const { projectId, restoreTime, userId, now = Date.now() } = args;
  const refused = notHere();
  if (refused) return refused;
  const database = getProjectDatabase(args.orgId ?? getActiveOrgId(), projectId);
  if (database?.state !== 'ready') return NOT_READY;
  const span = restorableSpan(database);
  if (!span || restoreTime < span.from || restoreTime > span.to) {
    return refuse(
      'restore_time_not_covered',
      span
        ? `The backups cover ${databaseTime(iso(span.from))} to ${databaseTime(iso(span.to))}.`
        : 'There is no backup of this database yet.',
    );
  }
  const open = listOpenRestores();
  if (open.some((r) => r.databaseId === database.id)) {
    return refuse('restore_under_way', 'A restore of this database is under way.');
  }
  if (listCopies(database.id).filter(isUsableCopy).length > MAX_SPARE_DATABASES) {
    return refuse(
      'too_many_databases',
      `This app already has ${MAX_SPARE_DATABASES} databases it does not use. Delete one first.`,
    );
  }
  if (open.length >= MAX_OPEN_RESTORES) {
    return refuse('too_many_restores', 'Other restores are under way. Try again later.');
  }
  const restoreId = randomUUID();
  const temporaryId = copyId(productionDatabaseSettings().service!.instance, restoreId);
  const targetName = newCopyName(database.name);
  getOrgsDb().transaction(() => {
    insertTemporary({ id: temporaryId, restoreTime, password: newPassword(), now });
    insertCopy({
      ...{ id: restoreId, databaseId: database.id, name: targetName },
      ...{ restoredTo: restoreTime, ready: false, now },
    });
    insertRestore({
      ...{ id: restoreId, databaseId: database.id, temporaryId, restoreTime, userId },
      sourceName: existingDatabaseInUse(database, restoreTime),
      targetName,
      createdAt: now,
    });
  })();
  wake();
  return { ok: true, restoreId };
}

type OwnCopy = DatabaseResult<{ database: AppDatabase; name: string }>;

function ownCopy(orgId: string, projectId: string, id: string): OwnCopy {
  const database = getProjectDatabase(orgId, projectId);
  if (database?.state !== 'ready') return NOT_READY;
  const copy = listCopies(database.id).find((c) => c.id === id && isUsableCopy(c));
  return copy
    ? { ok: true, database, name: copy.name }
    : refuse('database_not_found', 'This app has no such database.');
}

/**
 * Point the app at another of its databases, from its next start on. For a person's
 * own action only: rows written since the restore time are not in it.
 */
export function switchToDatabase(args: {
  projectId: string;
  orgId?: string;
  id: string;
  userId: string | null;
}): DatabaseResult {
  const refused = notHere();
  if (refused) return refused;
  const found = ownCopy(args.orgId ?? getActiveOrgId(), args.projectId, args.id);
  if (!found.ok) return found;
  if (found.name !== found.database.activeName) {
    patchDatabase(found.database.id, { activeName: found.name });
    console.log(
      `[production-database] ${args.projectId}: ${args.userId ?? 'someone'} selected ${found.name} for the next start`,
    );
    wake();
  }
  return { ok: true };
}

/** Delete a database the app does not use. For a person's own action only. */
export function removeSpareDatabase(args: {
  projectId: string;
  orgId?: string;
  id: string;
  now?: number;
}): DatabaseResult {
  const refused = notHere();
  if (refused) return refused;
  const found = ownCopy(args.orgId ?? getActiveOrgId(), args.projectId, args.id);
  if (!found.ok) return found;
  if (found.name === found.database.activeName) {
    return refuse('database_in_use', 'The app uses this database. Switch to another one first.');
  }
  if (listHandouts(found.database.id).some((h) => h.name === found.name)) {
    return refuse(
      'database_in_use',
      'A running copy of the app still uses this database. Start the app again first.',
    );
  }
  requestCopyRemoval(args.id, args.now ?? Date.now());
  wake();
  return { ok: true };
}

/** Give the app another login with a new password. The old one works until no copy of the app uses it. */
export function requestPasswordChange(args: { projectId: string; orgId?: string }): DatabaseResult {
  const refused = notHere();
  if (refused) return refused;
  const database = getProjectDatabase(args.orgId ?? getActiveOrgId(), args.projectId);
  if (database?.state !== 'ready') return NOT_READY;
  if (database.changingPassword || database.oldLoginOpen) {
    return refuse(
      'password_change_under_way',
      'The last change is not over: a running copy of the app may still use the old password. Start the app again first.',
    );
  }
  setNextDatabasePassword(database.id, newPassword());
  wake();
  return { ok: true };
}

// Reading

const iso = (at: number): string => new Date(at).toISOString();

function whyNone(): string {
  const { enabled, service } = productionDatabaseSettings();
  if (!enabled || !service) return "The Hub's database service is not available.";
  return isFull(service.maxApps)
    ? 'The database service of this Hub has no room for another app.'
    : 'It is created together with the production app.';
}

/** What settings show. Holds no address, name or password. */
export function readProductionDatabase(
  projectId: string,
  orgId = getActiveOrgId(),
): Omit<ProductionDatabaseWire, 'canManage'> {
  const d = getProjectDatabase(orgId, projectId);
  if (!d) {
    return {
      ...{ state: 'none', sizeBytes: null, limitBytes: null, measuredAt: null },
      ...{ backup: null, drill: null, databases: [], restores: [], password: null },
      detail: whyNone(),
    };
  }
  const span = restorableSpan(d);
  const inUse = existingDatabaseInUse(d, Date.now());
  const [drill] = listDrillResults({ databaseId: d.id });
  const ready = d.state === 'ready';
  return {
    state: ready ? 'ready' : d.failures > 0 ? 'failed' : 'waiting',
    detail: ready ? null : d.detail,
    sizeBytes: d.sizeBytes,
    limitBytes: d.limitBytes,
    measuredAt: d.measuredAt === null ? null : iso(d.measuredAt),
    backup: span && {
      from: iso(span.from),
      to: iso(span.to),
      retentionDays:
        productionDatabaseSettings().service?.retentionDays ??
        Math.max(1, Math.round((span.to - span.from) / DAY)),
    },
    drill: drill ? { ok: drill.ok, detail: drill.detail, at: iso(drill.checkedAt) } : null,
    databases: ready
      ? listCopies(d.id)
          .filter(isUsableCopy)
          .map((c) => ({
            id: c.id,
            active: c.name === d.activeName,
            inUse: c.name === inUse,
            restoredTo: c.restoredTo === null ? null : iso(c.restoredTo),
            createdAt: iso(c.createdAt),
          }))
      : [],
    restores: listRestores(d.id, SHOWN_RESTORES).map((r) => ({
      id: r.id,
      state: r.state,
      restoreTo: iso(r.restoreTime),
      detail: r.detail,
      startedAt: iso(r.createdAt),
      finishedAt: r.finishedAt === null ? null : iso(r.finishedAt),
    })),
    password: ready
      ? {
          changedAt: iso(d.passwordChangedAt),
          state: d.changingPassword ? 'changing' : d.oldLoginOpen ? 'old_still_works' : 'settled',
        }
      : null,
  };
}

export interface ProductionDatabaseUsage {
  orgId: string;
  projectId: string;
  /** Last measured, restored databases included. Null before the first measurement. */
  storedBytes: number | null;
  limitBytes: number;
  /** Hours of the asked period it existed. */
  hours: number;
  createdAt: number;
}

/** Databases of every organization that existed in [from, to), deleted ones included. */
export function listProductionDatabaseUsage(
  from: number,
  to: number,
  now = Date.now(),
): ProductionDatabaseUsage[] {
  const end = Math.min(to, now);
  return listDatabases()
    .filter((d) => d.readyAt !== null && d.readyAt < end && (d.removedAt ?? end) > from)
    .map((d) => ({
      orgId: d.orgId,
      projectId: d.projectId,
      storedBytes: d.storedBytes,
      limitBytes: d.limitBytes,
      hours: (Math.min(d.removedAt ?? end, end) - Math.max(d.readyAt!, from)) / 3_600_000,
      createdAt: d.createdAt,
    }));
}

export interface RestoreDrillResult {
  ok: boolean;
  /** What was read, or what went wrong, in a sentence. */
  detail: string;
  checkedAt: number;
}

/** How the restore drills of a project's database went in [from, to), newest first. */
export function listRestoreDrillResults(
  projectId: string,
  from: number,
  to: number,
  orgId = getActiveOrgId(),
): RestoreDrillResult[] {
  const database = getProjectDatabase(orgId, projectId);
  if (!database) return [];
  return listDrillResults({ databaseId: database.id })
    .filter((r) => r.checkedAt >= from && r.checkedAt < to)
    .map(({ ok, detail, checkedAt }) => ({ ok, detail, checkedAt }));
}
