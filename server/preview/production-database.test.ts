/** Databases of production apps, their restores, drills and removal. The service is a fake. */
import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { currentDbHandle } from '../db.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { getStmts } from '../db.js';
import { resolvePreviewSecretEnv } from '../deploy/deploy-preview-secrets.js';
import {
  loadEnvironmentSecretsForDeploy,
  replaceEnvironmentSecrets,
} from '../deploy/deployment-env-secrets-store.js';
import { loadProjectEnvForSpawn, replacePreviewSecrets } from './preview-secrets-store.js';
import { mapBroadcastToNotification } from '../notification-fanout.js';
import { autonomy, PAUSED, withEverythingRefused } from '../test/autonomy.js';
import { FakeDatabaseService } from '../test/fake-database-service.js';
import type { Project } from '../types.js';
import { checkProductionDatabase } from '../setup-status/production-database.js';
import type { ProductionAppPlan } from './production-app-plan.js';
import { reserveProductionSlot } from './production-host-pool.js';
import {
  DATABASE_URL_PLACEHOLDER,
  connectionString,
  databaseSecretsToMask,
  ensureProductionDatabase,
  listProductionDatabaseUsage,
  listRestoreDrillResults,
  noteDatabaseInUse,
  readProductionDatabase,
  removeProductionDatabase,
  removeSpareDatabase,
  requestPasswordChange,
  requestRestore,
  startPlan,
  switchToDatabase,
  withBuildPlaceholder,
} from './production-database.js';
import { contentSql } from './production-database-sql.js';
import {
  databasePassword,
  endMigration,
  getMigration,
  getProjectDatabase,
  isMigrated,
  listDatabases,
  noteMigrationFailure,
  releaseMigration,
  reserveMigration,
} from './production-database-store.js';
import {
  DRILL_EVERY_MS,
  MEASURE_EVERY_MS,
  TEMPORARY_LIMIT_MS,
  createProductionDatabaseSupervisor,
} from './production-database-supervisor.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let dir: string;
let clock: number;
let service: FakeDatabaseService;
let projects: Map<string, Project>;
let notices: Array<{ title: string; message: string; notifyUserIds: string[] }>;
let running: string[] | null;
let supervisor: ReturnType<typeof createProductionDatabaseSupervisor>;
let logged: string[];

const ORG = () => getActiveOrgId();

function app(id: string, over: Partial<Project> = {}): Project {
  const project = { id, name: `App ${id}`, agents: [], autonomy: autonomy(), ...over } as Project;
  projects.set(id, project);
  return project;
}

/** One round, and all it started. */
async function tick(times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    await supervisor.tick();
    await supervisor.settled();
  }
  // Notices raised by that work go out with the next round.
  await supervisor.tick();
  await supervisor.settled();
}

async function appWithDatabase(id: string): Promise<Project> {
  const project = app(id);
  expect(ensureProductionDatabase({ project, now: clock }).ok).toBe(true);
  await tick();
  expect(readProductionDatabase(id).state).toBe('ready');
  return project;
}

/** The address in a connection string, as an app's client reads it. */
function parse(url: string) {
  const u = new URL(url);
  return {
    ...{ host: u.hostname, port: Number(u.port), database: u.pathname.slice(1) },
    ...{ user: u.username, password: u.password },
  };
}
const urlOf = (id: string) => connectionString(getProjectDatabase(ORG(), id)!);
const addressOf = (id: string) => parse(urlOf(id));

/** The variables a copy of the app is started with. */
function startedWith(
  id: string,
  instanceId: string,
  env = withBuildPlaceholder(ORG(), id, {}),
): Record<string, string> {
  const plan = { services: [{ name: 'web', env }] } as unknown as ProductionAppPlan;
  return startPlan({
    ...{ orgId: ORG(), projectId: id, instanceId, commitSha: 'abc', plan, now: clock },
    hostInstanceId: 'i-1',
  }).services[0]!.env;
}

/** Start the app, as the version visitors get. */
function startCurrent(id: string, instanceId = `current-${id}`): void {
  startedWith(id, instanceId);
  noteDatabaseInUse(ORG(), id, instanceId, { now: clock });
}

const POOL = {
  ASG: 'pool',
  REGION: 'us-east-2',
  MAX_HOSTS: '1',
  HOST_CPUS: '4',
  HOST_MEMORY_MIB: '8192',
  HOST_DISK_GIB: '100',
};
const SERVICE = {
  INSTANCE: 'hub-production-db',
  REGION: 'us-east-2',
  ADMIN_ARN: 'arn:secret',
  SUBNET_GROUP: 'g',
  SECURITY_GROUP: 'sg-1',
  PARAMETER_GROUP: 'p',
  BACKUP_BUCKET: 'backups',
  MAX_APPS: '3',
  APP_STORAGE_GIB: '1',
  RETENTION_DAYS: '14',
  FINAL_BACKUP_DAYS: '30',
};

const hosting = (on: boolean) =>
  Object.defineProperty(config, 'productionPoolEnabled', {
    ...{ value: on, writable: true, configurable: true },
  });

function newSupervisor() {
  return createProductionDatabaseSupervisor({
    findProject: (id) => projects.get(id) ?? null,
    notify: async (event) => {
      expect(mapBroadcastToNotification(event as never)).toMatchObject({ category: 'escalation' });
      notices.push(event as never);
      return { settled: event.notifyUserIds as string[] };
    },
    projectViewers: () => ['viewer'],
    runningInstances: () => running,
    cloud: () => service,
    server: () => service,
    orgs: () => [{ orgId: ORG(), handle: currentDbHandle(), error: null }],
    now: () => clock,
    log: (m) => logged.push(m),
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'production-database-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  for (const [k, v] of Object.entries(POOL)) vi.stubEnv(`AGENT_HUB_PRODUCTION_POOL_${k}`, v);
  for (const [k, v] of Object.entries(SERVICE)) {
    vi.stubEnv(`AGENT_HUB_PRODUCTION_DATABASE_${k}`, v);
  }
  // The suite runs from a session's folder, which makes this a second Hub.
  vi.stubEnv('AGENT_HUB_SECOND_HUB', '');
  hosting(true);
  clock = Date.parse('2026-12-01T00:00:00Z');
  service = new FakeDatabaseService(() => clock);
  projects = new Map();
  notices = [];
  running = null;
  logged = [];
  supervisor = newSupervisor();
});

afterEach(() => {
  vi.unstubAllEnvs();
  hosting(false);
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('a new production app', () => {
  it('gets a database it can write and read, once it has a place on a host', async () => {
    const project = app('shop');
    expect(reserveProductionSlot({ project, now: clock }).ok).toBe(true);
    await tick();
    const db = addressOf('shop');
    service.live_.write(db, 'orders', 'first');
    expect(service.live_.read(db, 'orders')).toEqual(['first']);
    await tick();
    expect(listDatabases()).toHaveLength(1);
  });

  it("is refused on another app's database, and on the shared one", async () => {
    await appWithDatabase('a');
    await appWithDatabase('b');
    const [a, b] = [addressOf('a'), addressOf('b')];
    for (const database of [b.database, 'postgres']) {
      expect(() => service.live_.connect({ ...a, database })).toThrow(/permission denied/);
    }
    expect(() => service.live_.connect({ ...b, database: a.database })).toThrow(
      /permission denied/,
    );
  });

  it('cannot become the admin that restores and tests backups, nor another app', async () => {
    await appWithDatabase('a');
    await appWithDatabase('b');
    const { database, name } = { ...addressOf('a'), name: getProjectDatabase(ORG(), 'a')!.name };
    service.live_.write(addressOf('a'), 'notes', 'private');
    service.live_.state.databases[database]!.forced = ['notes'];
    clock += HOUR;
    await tick(6);
    const become = (role: string) =>
      service.session(addressOf('a'), (sql) => sql.query(`SET ROLE "${role}"`));
    await become(name);
    for (const role of ['hub_admin', getProjectDatabase(ORG(), 'b')!.name]) {
      await expect(become(role)).rejects.toThrow(/permission denied to set role/);
    }
    // Tables that hide rows are backed up without a role that sees through policies.
    expect(Object.keys(service.live_.state.roles).every((r) => r.startsWith('app_'))).toBe(true);
    expect(service.live_.log.join()).not.toMatch(/ BYPASSRLS|pg_read_all_data/);
  });

  it('can create no roles or databases, and cannot lift its connection limit', async () => {
    await appWithDatabase('a');
    const a = addressOf('a');
    for (const text of ['CREATE ROLE evil', 'CREATE DATABASE evil']) {
      await expect(service.session(a, (sql) => sql.query(text))).rejects.toThrow(
        /permission denied to create/,
      );
    }
    const { databases, roles } = service.live_.state;
    // An owner could change the limit and let others in.
    expect(databases[a.database]).toMatchObject({ owner: 'hub_admin', limit: 35 });
    expect(roles[a.user]).toMatchObject({
      limit: 15,
      settings: { statement_timeout: '60s', idle_in_transaction_session_timeout: '60s' },
    });
  });

  it('gets no connection string when the server says that it is not separated', async () => {
    await appWithDatabase('a');
    const project = app('b');
    const real = service.live_.query.bind(service.live_);
    // A server on which revoking the default rights had no effect.
    service.live_.query = (at, text, values) =>
      /^REVOKE ALL ON DATABASE/.test(text) ? [] : real(at, text, values);
    ensureProductionDatabase({ project, now: clock });
    await tick();
    expect(readProductionDatabase('b')).toMatchObject({
      state: 'failed',
      detail: expect.stringMatching(/not separated from other apps: its database is open to app_/),
    });
    expect(() => urlOf('b')).toThrow(/no database that is ready/);

    service.live_.query = real;
    clock += HOUR;
    await tick();
    expect(readProductionDatabase('b').state).toBe('ready');
  });

  it('is finished after the Hub stopped half way', async () => {
    const real = service.live_.query.bind(service.live_);
    service.live_.query = (at, text, values) => {
      if (/^ALTER SCHEMA/.test(text)) throw new Error('connection lost');
      return real(at, text, values);
    };
    ensureProductionDatabase({ project: app('a'), now: clock });
    await tick();
    service.live_.query = real;
    supervisor = newSupervisor();
    clock += HOUR;
    await tick();
    service.live_.write(addressOf('a'), 'orders', 'first');
  });

  it('sends no password to the server, where a log could keep it', async () => {
    await appWithDatabase('a');
    requestPasswordChange({ projectId: 'a' });
    const first = addressOf('a').password;
    await tick();
    const log = service.live_.log.join('\n');
    expect(log).toContain('SCRAM-SHA-256$');
    expect(log).not.toContain(first);
    expect(log).not.toContain(addressOf('a').password);
    expect(logged.join('\n')).not.toContain(first);
  });

  it('is refused past the number of apps the service holds, and the owners of the Hub are told', async () => {
    for (const id of ['a', 'b', 'c']) await appWithDatabase(id);
    const project = app('d');
    expect(ensureProductionDatabase({ project })).toMatchObject({
      reason: 'production_databases_full',
    });
    expect(readProductionDatabase('d').detail).toContain('no room');
    reserveProductionSlot({ project, now: clock });
    await tick();
    const full = () =>
      getOrgsDb()
        .prepare("SELECT COUNT(*) AS n FROM production_pool_notices WHERE key = 'databases_full'")
        .get();
    expect(full()).toEqual({ n: 1 });
    removeProductionDatabase('a', ORG(), clock);
    projects.delete('a');
    await tick();
    expect(readProductionDatabase('d').state).toBe('ready');
    expect(full()).toEqual({ n: 0 });
  });
});

describe('the connection string', () => {
  it('is in no variables of a pull request environment, a session, a deploy or a build', async () => {
    replacePreviewSecrets('shop', [{ key: 'PREVIEW_KEY', value: 'preview-value' }]);
    replaceEnvironmentSecrets('shop', 'production', [{ key: 'STRIPE', value: 'stripe-value' }]);
    await appWithDatabase('shop');
    const { password, host, database } = addressOf('shop');

    const production = loadEnvironmentSecretsForDeploy('shop', 'production');
    // An environment made with a copy of production's variables gets what is stored.
    replaceEnvironmentSecrets(
      'shop',
      'staging',
      Object.entries(production.env).map(([key, value]) => ({ key, value })),
    );
    const seen = JSON.stringify([
      resolvePreviewSecretEnv({ secrets: ['PREVIEW_KEY'] } as never, 'shop'),
      loadProjectEnvForSpawn('shop'),
      production,
      loadEnvironmentSecretsForDeploy('shop', 'staging'),
      withBuildPlaceholder(ORG(), 'shop', production.env),
      readProductionDatabase('shop'),
      process.env,
    ]);
    expect(seen).toContain('preview-value');
    for (const secret of [password, host, database]) expect(seen).not.toContain(secret);
  });

  it('is put in only where a production host starts the app, also inside a longer value', async () => {
    await appWithDatabase('shop');
    const env = withBuildPlaceholder(ORG(), 'shop', { A: '1' });
    expect(env).toEqual({ DATABASE_URL: DATABASE_URL_PLACEHOLDER, A: '1' });
    expect(
      startedWith('shop', 'i1', { ...env, DIRECT: `${env.DATABASE_URL}?schema=public` }),
    ).toEqual({ DATABASE_URL: urlOf('shop'), DIRECT: `${urlOf('shop')}?schema=public`, A: '1' });
    expect(startedWith('shop', 'i1', { A: '1' })).toEqual({ A: '1' });
  });

  it('gives way to a DATABASE_URL somebody set for production', async () => {
    await appWithDatabase('shop');
    const own = { DATABASE_URL: 'postgresql://elsewhere' };
    expect(startedWith('shop', 'i1', withBuildPlaceholder(ORG(), 'shop', own))).toEqual(own);
  });

  it('is refused before the database is ready, rather than starting the app without it', () => {
    ensureProductionDatabase({ project: app('shop'), now: clock });
    expect(() => startedWith('shop', 'i1')).toThrow(/no database that is ready/);
  });

  it('is stored encrypted', async () => {
    await appWithDatabase('shop');
    const rows = JSON.stringify(getOrgsDb().prepare('SELECT * FROM production_databases').all());
    expect(rows).not.toContain(addressOf('shop').password);
  });
});

describe('a changed password', () => {
  const start = (instanceId: string) => parse(startedWith('shop', instanceId).DATABASE_URL!);

  it('lets the running copy of the app go on until none uses the old one', async () => {
    await appWithDatabase('shop');
    const old = start('i1');
    running = ['i1'];
    expect(requestPasswordChange({ projectId: 'shop' }).ok).toBe(true);
    await tick();
    expect(readProductionDatabase('shop').password!.state).toBe('old_still_works');
    expect(requestPasswordChange({ projectId: 'shop' })).toMatchObject({
      reason: 'password_change_under_way',
    });

    // What either copy prints is masked.
    const next = start('i2');
    expect(databaseSecretsToMask(ORG(), 'shop').sort()).toEqual(
      [old.password, next.password].sort(),
    );
    running = ['i1', 'i2'];
    await tick(2);
    // Both work during the deploy, and what one writes the other can read.
    service.live_.write(old, 'orders', 'from the old');
    service.live_.write(next, 'orders', 'from the new');
    expect(service.live_.read(old, 'orders')).toEqual(['from the old', 'from the new']);

    running = ['i2'];
    await tick();
    expect(() => service.live_.connect(old)).toThrow(/authentication failed/);
    service.live_.connect(next);
    expect(readProductionDatabase('shop').password!.state).toBe('settled');
  });

  it('leaves the old one open while it is not known what runs', async () => {
    await appWithDatabase('shop');
    const old = start('i1');
    requestPasswordChange({ projectId: 'shop' });
    for (const known of [null, ['i1'], ['i1', 'being-built']]) {
      running = known;
      await tick();
      service.live_.connect(old);
    }
  });
});

describe('a restore', () => {
  it('to a point in time has the rows that existed then, in a new database', async () => {
    await appWithDatabase('shop');
    const live = addressOf('shop');
    clock += HOUR;
    service.live_.write(live, 'orders', 'kept');
    const then = clock + MINUTE;
    clock += 2 * MINUTE;
    service.live_.write(live, 'orders', 'too late');
    clock += HOUR;
    await tick();
    expect(
      requestRestore({ projectId: 'shop', restoreTime: then, userId: 'u', now: clock }).ok,
    ).toBe(true);
    await tick(6);

    const { databases, restores } = readProductionDatabase('shop');
    expect(restores[0]).toMatchObject({ state: 'ready', restoreTo: new Date(then).toISOString() });
    expect(databases.map((d) => d.active)).toEqual([true, false]);
    // The app goes on with the live one, which is as it was.
    expect(addressOf('shop')).toEqual(live);
    expect(service.live_.read(live, 'orders')).toEqual(['kept', 'too late']);

    const restored = databases[1]!;
    expect(switchToDatabase({ projectId: 'shop', id: restored.id, userId: 'u' }).ok).toBe(true);
    const after = addressOf('shop');
    expect(after.database).not.toBe(live.database);
    expect(service.live_.read(after, 'orders')).toEqual(['kept']);
    service.live_.write(after, 'orders', 'new');
    expect(notices.map((n) => n.title)).toContain('The database of App shop is restored');
    // The temporary instance is gone, and it was the only thing deleted.
    expect(service.copies.size).toBe(0);
    expect(service.calls.every((c) => /hub-production-db-restore-/.test(c))).toBe(true);
  });

  it('reads the database that was in use at that time, also after a switch', async () => {
    await appWithDatabase('shop');
    const first = addressOf('shop');
    service.live_.write(first, 'orders', 'first');
    clock += HOUR;
    const early = clock;
    clock += HOUR;
    await tick();
    const restore = async (restoreTime: number) => {
      expect(requestRestore({ projectId: 'shop', restoreTime, userId: null, now: clock }).ok).toBe(
        true,
      );
      await tick(6);
      return readProductionDatabase('shop').databases.at(-1)!.id;
    };
    const id = await restore(early);
    switchToDatabase({ projectId: 'shop', id, userId: null });
    startCurrent('shop');
    service.live_.write(addressOf('shop'), 'orders', 'second');
    clock += HOUR;
    await tick();
    switchToDatabase({
      ...{ projectId: 'shop', userId: null },
      id: await restore(clock - 30 * MINUTE),
    });
    expect(service.live_.read(addressOf('shop'), 'orders')).toEqual(['first', 'second']);
  });

  it('to a time between the selection of a database and the next start has what the app wrote then', async () => {
    await appWithDatabase('shop');
    startCurrent('shop');
    const running = addressOf('shop');
    service.live_.write(running, 'orders', 'first');
    clock += HOUR;
    const restore = async (restoreTime: number) => {
      await tick();
      requestRestore({ projectId: 'shop', restoreTime, userId: null, now: clock });
      await tick(6);
      return readProductionDatabase('shop').databases.at(-1)!;
    };
    const spare = await restore(clock - 30 * MINUTE);
    switchToDatabase({ projectId: 'shop', id: spare.id, userId: null });
    clock += MINUTE;
    // Its containers still have the old address.
    service.live_.write(running, 'orders', 'after the selection');
    const between = clock + MINUTE;
    expect(readProductionDatabase('shop').databases).toMatchObject([
      { active: false, inUse: true },
      { active: true, inUse: false },
    ]);
    clock += HOUR;
    startCurrent('shop', 'next');
    expect(readProductionDatabase('shop').databases[1]).toMatchObject({ inUse: true });
    clock += HOUR;

    const id = (await restore(between)).id;
    switchToDatabase({ projectId: 'shop', id, userId: null });
    expect(service.live_.read(addressOf('shop'), 'orders')).toEqual([
      'first',
      'after the selection',
    ]);
  });

  it('has every row of a table whose policies hide them from its owner, and the policies back', async () => {
    await appWithDatabase('shop');
    const live = addressOf('shop');
    service.live_.write(live, 'notes', 'private');
    service.live_.state.databases[live.database]!.forced = ['notes'];
    service.live_.keep();
    clock += HOUR;
    await tick(6);
    expect(readProductionDatabase('shop').drill).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^Read 1 row in 1 table/),
    });
    requestRestore({
      ...{ projectId: 'shop', userId: null, now: clock },
      restoreTime: clock - 30 * MINUTE,
    });
    await tick(6);
    const { databases } = service.live_.state;
    const restored = Object.keys(databases).find((d) => /_r/.test(d))!;
    expect(databases[restored]).toMatchObject({
      tables: { notes: ['private'] },
      forced: ['notes'],
    });
    // Never taken off where the app works.
    expect(databases[live.database]!.forced).toEqual(['notes']);
    expect(service.live_.log.join()).not.toContain('NO FORCE');

    // The last backup has them too, also after a try that was cut short.
    service.fail.putBackup = 'no bucket';
    removeProductionDatabase('shop', ORG(), clock);
    await tick();
    const put = service.putBackup.bind(service);
    service.fail = {};
    service.putBackup = (key, content) =>
      key.endsWith('.dump') ? Promise.reject(new Error('cut short')) : put(key, content);
    clock += HOUR;
    await tick();
    service.putBackup = put;
    clock += HOUR;
    await tick();
    expect(
      Object.fromEntries([...service.backups].map(([k, v]) => [k.split('.dump')[1], v])),
    ).toEqual({
      '': '{"notes":["private"]}',
      '.after.sql': 'ALTER TABLE public.notes FORCE ROW LEVEL SECURITY;\n',
    });
    clock += 31 * DAY;
    await tick();
    expect(service.backups.size).toBe(0);
  });

  it('that fails and cannot be cleaned up at once is cleaned up later, and blocks no other', async () => {
    await appWithDatabase('shop');
    const live = addressOf('shop');
    service.live_.write(live, 'orders', 'one');
    clock += HOUR;
    await tick(6);
    const restore = () =>
      requestRestore({
        ...{ projectId: 'shop', userId: null, now: clock },
        restoreTime: clock - 30 * MINUTE,
      });
    const onServer = () => Object.keys(service.live_.state.databases).filter((d) => /_r/.test(d));

    service.fail.copy = 'connection lost';
    const real = service.live_.query.bind(service.live_);
    let stuck: string | null = null;
    let drops = 0;
    service.live_.query = (at, text, values) => {
      if (/^DROP DATABASE/.test(text) && onServer().some((d) => text.includes(d))) {
        // The first restore's, however many follow.
        stuck ??= onServer()[0]!;
        if (text.includes(stuck)) {
          drops++;
          throw new Error('server unavailable');
        }
      }
      return real(at, text, values);
    };
    expect(restore().ok).toBe(true);
    await tick(6);
    expect(readProductionDatabase('shop')).toMatchObject({
      databases: [{ active: true }],
      restores: [{ state: 'failed', detail: 'connection lost' }],
    });
    expect(onServer()).toEqual([stuck]);
    expect(drops).toBeGreaterThan(0);

    // Known to the Hub, so the next one is not taken for a way into another app.
    service.fail = {};
    supervisor = newSupervisor();
    expect(restore().ok).toBe(true);
    await tick(6);
    expect(readProductionDatabase('shop')).toMatchObject({
      databases: [{ active: true }, { active: false }],
      restores: [{ state: 'ready' }, { state: 'failed' }],
    });
    expect(onServer()).toHaveLength(2);

    service.live_.query = real;
    clock += HOUR;
    await tick(2);
    expect(onServer()).toHaveLength(1);
    expect(onServer()).not.toContain(stuck);
    expect(readProductionDatabase('shop').databases).toHaveLength(2);
  });

  describe('that a stop of the Hub interrupts', () => {
    async function restoring() {
      await appWithDatabase('shop');
      const live = addressOf('shop');
      service.live_.write(live, 'notes', 'private');
      service.live_.state.databases[live.database]!.forced = ['notes'];
      service.live_.keep();
      clock += HOUR;
      await tick(6);
      requestRestore({
        ...{ projectId: 'shop', userId: null, now: clock },
        restoreTime: clock - 30 * MINUTE,
      });
    }
    const restored = () => {
      const { databases, restores } = readProductionDatabase('shop');
      expect(restores[0]!.state).toBe('ready');
      expect(databases).toHaveLength(2);
      expect(service.copies.size).toBe(0);
      expect(notices.filter((n) => n.title.endsWith('is restored'))).toHaveLength(1);
      const { databases: onServer } = service.live_.state;
      return onServer[Object.keys(onServer).find((d) => /_r/.test(d))!];
    };

    it('while it copies puts the forced policies back all the same', async () => {
      await restoring();
      const copy = service.copy.bind(service);
      const reached = new Promise<void>((resolve) => {
        service.copy = () => new Promise(() => resolve());
      });
      for (let i = 0; i < 5; i++) {
        await supervisor.tick();
        await new Promise((r) => setImmediate(r));
      }
      await reached;
      // Taken off on the temporary instance by now, and the Hub stops.
      expect([...service.copies.values()][0]!.pg!.log.join()).toContain('NO FORCE');
      service.copy = copy;
      supervisor = newSupervisor();
      await tick(4);
      expect(restored()).toMatchObject({ tables: { notes: ['private'] }, forced: ['notes'] });
    });

    it.each(['production_database_temporaries', 'production_database_notices'])(
      'at its end leaves nothing half done (%s)',
      async (table) => {
        await restoring();
        const event = table.endsWith('notices') ? 'INSERT' : 'UPDATE OF done_at';
        getOrgsDb().exec(
          `CREATE TRIGGER stop BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'stopped'); END`,
        );
        await tick(5);
        expect(readProductionDatabase('shop')).toMatchObject({
          databases: [{ active: true }],
          restores: [{ state: 'copying' }],
        });
        getOrgsDb().exec('DROP TRIGGER stop');
        supervisor = newSupervisor();
        clock += HOUR;
        await tick(4);
        expect(restored()).toMatchObject({ forced: ['notes'] });
      },
    );
  });

  it('is refused outside the time the backups cover', async () => {
    await appWithDatabase('shop');
    const at = (restoreTime: number) =>
      requestRestore({ projectId: 'shop', restoreTime, userId: null, now: clock });
    expect(at(clock)).toMatchObject({ reason: 'restore_time_not_covered' });
    clock += 20 * DAY;
    await tick();
    expect(at(clock - 15 * DAY)).toMatchObject({ reason: 'restore_time_not_covered' });
    expect(at(clock)).toMatchObject({ reason: 'restore_time_not_covered' });
    expect(at(clock - 13 * DAY).ok).toBe(true);
    expect(at(clock - 13 * DAY)).toMatchObject({ reason: 'restore_under_way' });
  });

  it.each([
    ['the copy fails', 'exit code 1', () => (service.fail.copy = 'pg_restore: exit code 1')],
    ['AWS gives up', 'incompatible', () => (service.copyStatus = 'incompatible-restore')],
    ['it takes too long', 'within 4 hours', () => (service.fail.createCopy = 'AccessDenied')],
  ])(
    'that does not work because %s leaves nothing behind and tells the owner',
    async (_what, why, breakIt) => {
      await appWithDatabase('shop');
      const live = addressOf('shop');
      clock += HOUR;
      await tick(5);
      breakIt();
      requestRestore({
        projectId: 'shop',
        restoreTime: clock - 30 * MINUTE,
        userId: null,
        now: clock,
      });
      await tick(3);
      clock += TEMPORARY_LIMIT_MS + MINUTE;
      await tick(4);
      expect(readProductionDatabase('shop').restores[0]!.state).toBe('failed');
      expect(notices.filter((n) => /restore of/.test(n.title))).toEqual([
        expect.objectContaining({
          title: 'A restore of App shop failed',
          message: expect.stringContaining(why),
          notifyUserIds: ['owner-1'],
        }),
      ]);
      expect(addressOf('shop')).toEqual(live);
      expect(Object.keys(service.live_.state.databases)).toEqual(['postgres', live.database]);
      expect(service.copies.size).toBe(0);
    },
  );

  it('keeps a database that a running copy of the app uses', async () => {
    await appWithDatabase('shop');
    clock += HOUR;
    await tick();
    running = ['i1'];
    startedWith('shop', 'i1');
    requestRestore({
      projectId: 'shop',
      restoreTime: clock - 30 * MINUTE,
      userId: null,
      now: clock,
    });
    await tick(6);
    const [old, restored] = readProductionDatabase('shop').databases;
    const remove = (id: string) => removeSpareDatabase({ projectId: 'shop', id, now: clock });
    expect(remove(old!.id)).toMatchObject({ reason: 'database_in_use' });
    switchToDatabase({ projectId: 'shop', id: restored!.id, userId: null });
    expect(remove(old!.id)).toMatchObject({ reason: 'database_in_use' });
    running = [];
    await tick();
    expect(remove(old!.id).ok).toBe(true);
    await tick();
    expect(readProductionDatabase('shop').databases.map((d) => d.id)).toEqual([restored!.id]);
  });
});

describe('the restore drill', () => {
  /** Two apps with data, an hour before the first drill ends. */
  async function twoApps() {
    for (const id of ['a', 'b']) {
      await appWithDatabase(id);
      service.live_.write(addressOf(id), 'orders', `order of ${id}`);
    }
    clock += HOUR;
    await tick(6);
  }

  it('restores one temporary instance a week for every app, reads their rows and deletes it', async () => {
    await twoApps();
    for (const id of ['a', 'b']) {
      expect(readProductionDatabase(id).drill).toMatchObject({
        ok: true,
        detail: expect.stringMatching(
          /^Read 1 row in 1 table from the backup of 2026-12-01 00:54:59/,
        ),
      });
    }
    expect(service.made).toBe(1);
    expect(service.copies.size).toBe(0);
    clock += DRILL_EVERY_MS - 2 * HOUR;
    await tick(6);
    expect(service.made).toBe(1);
    clock += 2 * HOUR;
    await tick(6);
    expect(service.made).toBe(2);
    expect(notices).toEqual([]);
  });

  it('that fails tells each owner, shows in the setup status and is there for the report', async () => {
    service.copyStatus = 'incompatible-restore';
    await twoApps();
    expect(notices.map((n) => [n.title, n.notifyUserIds])).toEqual([
      ['The backup of App a failed its restore test', ['owner-1']],
      ['The backup of App b failed its restore test', ['owner-1']],
    ]);
    expect(listRestoreDrillResults('a', 0, clock + 1)).toEqual([
      expect.objectContaining({
        ok: false,
        detail: expect.stringContaining('incompatible-restore'),
      }),
    ]);
    expect(checkProductionDatabase('a').state).toBe('failing');

    // Tried again after a day, not a week.
    service.copyStatus = 'available';
    clock += DAY + MINUTE;
    await tick(6);
    expect(readProductionDatabase('a').drill!.ok).toBe(true);
    expect(checkProductionDatabase('a').state).toBe('ready');
    expect(listRestoreDrillResults('a', 0, clock + 1)).toHaveLength(2);
  });

  it('fails for an app whose tables are not in the backup, however long the restore takes', async () => {
    await twoApps();
    const { database } = addressOf('a');
    service.copyStatus = 'creating';
    service.onCopy = (copy) => (copy.state.databases[database]!.tables = {});
    clock += DRILL_EVERY_MS;
    await tick();
    // Sizes go on being measured meanwhile, after the time of the backup.
    for (let i = 0; i < 3; i++) {
      clock += MEASURE_EVERY_MS;
      await tick();
      expect(getProjectDatabase(ORG(), 'a')).toMatchObject({ measuredAt: clock, tableCount: 1 });
    }
    service.copyStatus = 'available';
    await tick(6);
    expect(readProductionDatabase('a').drill).toMatchObject({
      ok: false,
      detail: expect.stringContaining('is empty, and the app had 1 table'),
    });
    expect(readProductionDatabase('b').drill!.ok).toBe(true);
  });

  it('passes for an app that had no table yet at the time of the backup', async () => {
    await appWithDatabase('a');
    clock += HOUR;
    service.live_.write(addressOf('a'), 'orders', 'after the backup');
    await tick(6);
    expect(readProductionDatabase('a').drill).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^Read 0 rows in 0 tables/),
    });
  });

  it('looks for the database the backup has, not for one the app was switched to since', async () => {
    await twoApps();
    startCurrent('a');
    service.copyStatus = 'creating';
    clock += DRILL_EVERY_MS;
    await tick();
    expect(service.copies.size).toBe(1);
    // A restore made and taken into use after the drill began.
    const restoreTime = clock - DAY;
    requestRestore({ projectId: 'a', restoreTime, userId: null, now: clock });
    const drills = [...service.copies.keys()];
    const describe = service.describeCopy.bind(service);
    service.describeCopy = async (id) => {
      service.copyStatus = drills.includes(id) ? 'creating' : 'available';
      return describe(id);
    };
    await tick(6);
    const id = readProductionDatabase('a').databases[1]!.id;
    switchToDatabase({ projectId: 'a', id, userId: null });
    startCurrent('a', 'next');
    service.describeCopy = describe;
    service.copyStatus = 'available';
    clock += MINUTE;
    await tick(6);
    expect(readProductionDatabase('a').drill).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^Read 1 row in 1 table/),
      at: new Date(clock).toISOString(),
    });
  });

  it.each([
    [
      'loses a row',
      'table public.orders has 0 of 1 rows',
      () => (service.onPut = (t) => (t.orders = [])),
    ],
    [
      'changes a row',
      'table public.orders has other content',
      () => (service.onPut = (t) => (t.orders = ['another'])),
    ],
    [
      'loses a table',
      'table public.orders is missing',
      () => (service.onPut = (t) => delete t.orders),
    ],
    [
      'is refused by pg_dump, though every row can be read',
      'permission denied for large object',
      () => (service.fail.copy = 'pg_dump: permission denied for large object 1'),
    ],
  ])('fails when the restore %s', async (_what, why, breakIt) => {
    breakIt();
    await twoApps();
    expect(readProductionDatabase('a').drill).toMatchObject({
      ok: false,
      detail: expect.stringContaining(why),
    });
    expect(notices.map((n) => n.title)).toContain('The backup of App a failed its restore test');
  });

  it('reads whole rows, also of a table with a column named like the alias', () => {
    const sql = contentSql('public.t');
    const alias = / AS (\w+)$/.exec(sql)![1]!;
    // PostgreSQL takes a bare name for a column first, and would leave out the others.
    const uses = sql.slice(0, sql.lastIndexOf(' FROM ')).split(alias).slice(1);
    expect(uses.length).toBeGreaterThan(0);
    for (const after of uses) expect(after).toMatch(/^\.\*/);
    expect(sql).toContain(`ROW(${alias}.*)::text`);
  });

  it('fails when a row stays hidden from it, also when the restore hides the same', async () => {
    await appWithDatabase('a');
    const live = addressOf('a');
    service.live_.write(live, 'notes', 'private');
    service.live_.state.databases[live.database]!.forced = ['notes'];
    service.live_.keep();
    // A server on which the setting cannot be taken off.
    service.onCopy = (copy) => {
      const real = copy.query.bind(copy);
      copy.query = (at, text, values) => (/ NO FORCE /.test(text) ? [] : real(at, text, values));
    };
    clock += HOUR;
    await tick(6);
    expect(readProductionDatabase('a').drill).toMatchObject({
      ok: false,
      detail: expect.stringContaining('row-level security'),
    });
  });

  it('restores on the temporary instance only, and drops each new database there', async () => {
    let temporary: string[] = [];
    let log: string[] = [];
    const remove = service.deleteCopy.bind(service);
    service.deleteCopy = async (id) => {
      const { pg } = service.copies.get(id)!;
      temporary = Object.keys(pg!.state.databases);
      log = pg!.log;
      return remove(id);
    };
    await twoApps();
    expect(log.filter((s) => s.startsWith('CREATE DATABASE'))).toHaveLength(2);
    const live = Object.keys(service.live_.state.databases);
    expect(temporary).toEqual(live);
    expect(live).toHaveLength(3);
  });

  it('that ends while the Hub stops leaves no instance behind, and no failure untold', async () => {
    service.onCopy = (copy) => {
      for (const d of Object.values(copy.state.databases)) d.tables = {};
    };
    for (const id of ['a', 'b']) {
      await appWithDatabase(id);
      service.live_.write(addressOf(id), 'orders', 'one');
    }
    clock += MEASURE_EVERY_MS;
    getOrgsDb().exec(
      `UPDATE production_databases SET table_count = 1, tables_since = ready_at + 1`,
    );
    for (const [event, table] of [
      ['INSERT', 'production_database_notices'],
      ['UPDATE OF done_at', 'production_database_temporaries'],
    ]) {
      getOrgsDb().exec(
        `CREATE TRIGGER stop BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'stopped'); END`,
      );
      await tick(4);
      expect(service.copies.size).toBe(1);
      getOrgsDb().exec('DROP TRIGGER stop');
      supervisor = newSupervisor();
    }
    await tick(4);
    expect(service.copies.size).toBe(0);
    expect(service.made).toBe(1);
    expect(notices.map((n) => n.title).sort()).toEqual([
      'The backup of App a failed its restore test',
      'The backup of App b failed its restore test',
    ]);
  });

  it('reports that backups are no longer made', async () => {
    await twoApps();
    service.lagMs = 3 * DAY;
    clock += DRILL_EVERY_MS;
    await tick(6);
    expect(readProductionDatabase('a').drill).toMatchObject({
      ok: false,
      detail: expect.stringContaining('minutes old'),
    });
  });

  it('goes on after a restart of the Hub, and for a paused project', async () => {
    await appWithDatabase('a');
    projects.get('a')!.autonomy = PAUSED;
    clock += HOUR;
    await withEverythingRefused(async () => {
      await supervisor.tick();
      supervisor = newSupervisor();
      await tick(6);
    });
    expect(service.made).toBe(1);
    expect(readProductionDatabase('a').drill!.ok).toBe(true);
    expect(service.copies.size).toBe(0);
  });
});

describe('the migrations a database has had', () => {
  const migrate = (instanceId: string, name: string, commitSha: string, ok = true) => {
    expect(
      reserveMigration({ instanceId, name, commitSha, hostInstanceId: 'i-1', startedAt: clock }),
    ).toBe(true);
    endMigration(instanceId, ok, ok ? null : 'exit code 1', clock);
  };
  /** Restore, and give the name of the new database. */
  async function restored(restoreTime: number): Promise<string> {
    await tick();
    expect(requestRestore({ projectId: 'shop', restoreTime, userId: null, now: clock }).ok).toBe(
      true,
    );
    await tick(6);
    const { id } = readProductionDatabase('shop').databases.at(-1)!;
    switchToDatabase({ projectId: 'shop', id, userId: null });
    return addressOf('shop').database;
  }

  it('are kept for each database, whatever the same version migrates later', async () => {
    await appWithDatabase('shop');
    const a = addressOf('shop').database;
    migrate('i', a, 'c1');
    migrate('i', `${a}_r000001`, 'c1');
    migrate('i', `${a}_r000001`, 'c2', false);
    expect(isMigrated(a, 'c1')).toBe(true);
    expect(isMigrated(`${a}_r000001`, 'c1')).toBe(true);
    expect(isMigrated(`${a}_r000001`, 'c2')).toBe(false);
  });

  it('come along with a restore as far as the time it goes to, also from a restored one', async () => {
    await appWithDatabase('shop');
    const a = addressOf('shop').database;
    clock += HOUR;
    migrate('i1', a, 'early');
    migrate('i2', a, 'broken', false);
    clock += HOUR;
    const between = clock;
    clock += HOUR;
    migrate('i3', a, 'late');
    clock += HOUR;
    const b = await restored(between);
    const had = (name: string) => ['early', 'broken', 'late'].filter((c) => isMigrated(name, c));
    expect(had(b)).toEqual(['early']);
    expect(had(a)).toEqual(['early', 'late']);

    startCurrent('shop');
    clock += HOUR;
    migrate('i3', b, 'late');
    clock += HOUR;
    expect(had(await restored(clock - 30 * MINUTE))).toEqual(['early', 'late']);
  });

  it('go with a deleted database once no restore can reach it, and with the project', async () => {
    await appWithDatabase('shop');
    const a = addressOf('shop').database;
    startCurrent('shop');
    migrate('i1', a, 'c1');
    clock += HOUR;
    const whileInUse = clock;
    clock += HOUR;
    const b = await restored(clock - 30 * MINUTE);
    startCurrent('shop', 'next');
    running = ['next'];
    clock += HOUR;
    await tick();
    const [old] = readProductionDatabase('shop').databases;
    expect(removeSpareDatabase({ projectId: 'shop', id: old!.id, now: clock }).ok).toBe(true);
    await tick(2);
    expect(Object.keys(service.live_.state.databases)).not.toContain(a);
    // Its backups can still be restored, and have had the migration.
    expect(isMigrated(await restored(whileInUse), 'c1')).toBe(true);
    clock += 16 * DAY;
    await tick(2);
    expect([isMigrated(a, 'c1'), isMigrated(b, 'c1')]).toEqual([false, true]);

    removeProductionDatabase('shop', ORG(), clock);
    projects.delete('shop');
    await tick(2);
    expect(isMigrated(b, 'c1')).toBe(false);
  });

  it('do not lose a failure while something of it may still run', () => {
    const about = { instanceId: 'i', name: 'app_x', commitSha: 'c', hostInstanceId: 'h' };
    reserveMigration({ ...about, startedAt: clock });
    noteMigrationFailure('i', 'exit code 1');
    expect(reserveMigration({ ...about, instanceId: 'other', startedAt: clock })).toBe(false);
    releaseMigration('i', clock);
    expect(getMigration('i')).toMatchObject({
      ok: false,
      detail: 'exit code 1',
      finishedAt: clock,
    });
    expect(isMigrated('app_x', 'c')).toBe(false);
    expect(reserveMigration({ ...about, instanceId: 'other', startedAt: clock })).toBe(true);
    releaseMigration('other', clock);
    expect(getMigration('other')).toBeNull();
  });
});

describe('the storage limit', () => {
  it('tells the owner once at 80% and once at the limit', async () => {
    await appWithDatabase('shop');
    getOrgsDb().prepare('UPDATE production_databases SET limit_bytes = 2000').run();
    const grow = async (bytes: number) => {
      service.live_.write(addressOf('shop'), 'blobs', 'x'.repeat(bytes));
      clock += MEASURE_EVERY_MS;
      await tick();
      return notices.map((n) => n.title);
    };
    expect(await grow(500)).toEqual([]);
    expect(await grow(200)).toEqual(['The database of App shop is 80% full']);
    expect(await grow(1)).toHaveLength(1);
    expect(await grow(500)).toEqual([
      'The database of App shop is 80% full',
      'The database of App shop is over its limit',
    ]);
    expect(readProductionDatabase('shop')).toMatchObject({ sizeBytes: 2201, limitBytes: 2000 });
  });
});

describe('a deleted project', () => {
  it('is backed up and removed at once, and the backup is deleted after its time', async () => {
    const project = await appWithDatabase('shop');
    const db = addressOf('shop');
    service.live_.write(db, 'orders', 'last');
    deleteProjectScopedRows(getStmts(), project);
    projects.delete('shop');
    await tick();

    expect([...service.backups.values()]).toEqual(['{"orders":["last"]}']);
    expect(Object.keys(service.live_.state.databases)).toEqual(['postgres']);
    expect(service.live_.state.roles).toEqual({});
    expect(service.live_.ended).toContain(db.user);

    // The same id is another project now.
    await appWithDatabase('shop');
    expect(service.live_.read(addressOf('shop'), 'orders')).toEqual([]);
    clock += 30 * DAY - HOUR;
    await tick();
    expect(service.backups.size).toBe(1);
    clock += 2 * HOUR;
    await tick();
    expect(service.backups.size).toBe(0);
  });

  it('is backed up from the database the app wrote to, not from one only selected', async () => {
    await appWithDatabase('shop');
    startCurrent('shop');
    const db = addressOf('shop');
    clock += HOUR;
    await tick();
    requestRestore({
      ...{ projectId: 'shop', userId: null, now: clock },
      restoreTime: clock - 30 * MINUTE,
    });
    await tick(6);
    const id = readProductionDatabase('shop').databases[1]!.id;
    switchToDatabase({ projectId: 'shop', id, userId: null });
    service.live_.write(db, 'orders', 'last');
    removeProductionDatabase('shop', ORG(), clock);
    await tick();
    expect([...service.backups.values()]).toEqual(['{"orders":["last"]}']);
  });

  it('keeps its database until the backup is made, and the owners of the Hub are told', async () => {
    await appWithDatabase('shop');
    const { database } = addressOf('shop');
    service.fail.putBackup = 'the bucket is gone';
    removeProductionDatabase('shop', ORG(), clock);
    for (let i = 0; i < 8; i++) {
      clock += HOUR;
      await tick();
    }
    expect(service.live_.state.databases).toHaveProperty(database);
    const told = () =>
      getOrgsDb()
        .prepare("SELECT body FROM production_pool_notices WHERE key LIKE 'database_removal:%'")
        .all();
    expect(told()).toEqual([{ body: expect.stringContaining('the bucket is gone') }]);
    service.fail = {};
    clock += HOUR;
    await tick();
    expect(service.live_.state.databases).not.toHaveProperty(database);
    expect(service.backups.size).toBe(1);
    expect(told()).toEqual([]);
  });

  it('counts for costs until it was removed', async () => {
    const from = clock;
    await appWithDatabase('shop');
    clock += 3 * HOUR;
    await tick();
    removeProductionDatabase('shop', ORG(), clock);
    await tick();
    clock += 5 * HOUR;
    expect(listProductionDatabaseUsage(from + HOUR, clock, clock)).toEqual([
      expect.objectContaining({ projectId: 'shop', hours: 2, storedBytes: 1000 }),
    ]);
    expect(listProductionDatabaseUsage(from + 4 * HOUR, clock, clock)).toEqual([]);
  });
});

describe('what stays as it is', () => {
  it('gives a project created without the option nothing', async () => {
    const plain = app('plain', { autonomy: undefined });
    expect(ensureProductionDatabase({ project: plain })).toMatchObject({
      reason: 'project_not_self_running',
    });
    deleteProjectScopedRows(getStmts(), plain);
    await tick();
    expect(listDatabases()).toEqual([]);
    expect(service.calls).toEqual([]);
  });

  it('makes nothing and asks AWS nothing while hosting is off or not set up', async () => {
    const project = app('shop');
    const spy = vi.spyOn(service, 'live');
    hosting(false);
    expect(ensureProductionDatabase({ project })).toMatchObject({
      reason: 'production_hosting_off',
    });
    await tick();
    hosting(true);
    // On, with no app that has a database.
    await tick();
    vi.stubEnv('AGENT_HUB_PRODUCTION_DATABASE_INSTANCE', '');
    expect(ensureProductionDatabase({ project })).toMatchObject({
      reason: 'production_database_not_set_up',
    });
    await tick();
    expect(spy).not.toHaveBeenCalled();
    expect(listDatabases()).toEqual([]);
  });

  it('goes on looking after databases when hosting is turned off', async () => {
    await appWithDatabase('shop');
    hosting(false);
    clock += HOUR;
    await tick(6);
    expect(readProductionDatabase('shop').drill!.ok).toBe(true);
  });

  it('does nothing in a second Hub', async () => {
    const project = await appWithDatabase('shop');
    vi.stubEnv('AGENT_HUB_SECOND_HUB', '1');
    const calls = service.live_.log.length;
    clock += DAY;
    await tick(3);
    expect(service.live_.log).toHaveLength(calls);
    expect(ensureProductionDatabase({ project })).toMatchObject({
      reason: 'production_database_not_on_this_hub',
    });
    expect(requestPasswordChange({ projectId: 'shop' })).toMatchObject({
      reason: 'production_database_not_on_this_hub',
    });
  });

  it('knows its password only from the record', async () => {
    await appWithDatabase('shop');
    expect(databasePassword(getProjectDatabase(ORG(), 'shop')!.id)).toBe(
      addressOf('shop').password,
    );
  });
});
