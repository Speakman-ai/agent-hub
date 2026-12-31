/**
 * The database service without a server: a PostgreSQL that knows roles, grants and
 * passwords, and an RDS that restores it to a point in time.
 *
 * It starts from PostgreSQL's own defaults, such as every role being allowed into a new
 * database, so what the Hub forgets to revoke stays open. A statement it does not know
 * is an error.
 */
import { createHash, createHmac, pbkdf2Sync } from 'crypto';
import { PassThrough, type Readable } from 'stream';
import type { DatabaseCloud, InstanceStatus } from '../preview/production-database-cloud.js';
import type {
  AppDatabaseAddress,
  DatabaseAddress,
  DatabaseServer,
} from '../preview/production-database-server.js';
import {
  FORCED_SQL,
  ISOLATION_SQL,
  SIZES_SQL,
  TABLES_SQL,
  contentSql,
} from '../preview/production-database-sql.js';

const ADMIN = 'hub_admin';

interface Role {
  login: boolean;
  verifier: string | null;
  createdb: boolean;
  createrole: boolean;
  limit: number;
  memberOf: string[];
  settings: Record<string, string>;
}
interface Database {
  owner: string;
  open: boolean;
  limit: number;
  /** Grantee to rights. */
  grants: Record<string, string[]>;
  schemaOwner: string;
  tables: Record<string, string[]>;
  /** Tables with FORCE ROW LEVEL SECURITY, whose policies show the app's role nothing. */
  forced: string[];
}
interface State {
  adminPassword: string;
  roles: Record<string, Role>;
  databases: Record<string, Database>;
}

function matches(password: string, verifier: string | null): boolean {
  const m = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(verifier ?? '');
  if (!m) return false;
  const salted = pbkdf2Sync(password, Buffer.from(m[2]!, 'base64'), Number(m[1]), 32, 'sha256');
  const key = createHmac('sha256', salted).update('Client Key').digest();
  return createHash('sha256').update(key).digest('base64') === m[3];
}

export class FakePostgres {
  state: State;
  history: Array<{ at: number; state: State }> = [];
  /** Every statement, as the server's log would show it. */
  log: string[] = [];
  ended: string[] = [];
  /** Sessions with `row_security = off`: an error instead of hidden rows. */
  private strict = new WeakSet<DatabaseAddress>();

  constructor(
    private readonly now: () => number,
    state?: State,
  ) {
    this.state = state ?? { adminPassword: 'admin-pw', roles: {}, databases: {} };
    if (!state) this.addDatabase('postgres', ADMIN);
    this.keep();
  }

  keep(): void {
    this.history.push({ at: this.now(), state: structuredClone(this.state) });
  }

  asOf(at: number): FakePostgres {
    const past = this.history.filter((h) => h.at <= at).at(-1);
    if (!past) throw new Error('no backup is that old');
    return new FakePostgres(this.now, structuredClone(past.state));
  }

  private addDatabase(name: string, owner: string): Database {
    return (this.state.databases[name] = {
      ...{ owner, open: true, limit: -1, schemaOwner: owner, tables: {}, forced: [] },
      grants: { PUBLIC: ['CONNECT', 'TEMPORARY'] },
    });
  }

  may(role: string, right: string, name: string): boolean {
    const db = this.state.databases[name]!;
    const own = [role, ...(this.state.roles[role]?.memberOf ?? []), 'PUBLIC'];
    return role === db.owner || own.some((r) => db.grants[r]?.includes(right));
  }

  /** Sign in, as PostgreSQL would decide it. */
  connect(at: DatabaseAddress): void {
    const role = this.state.roles[at.user];
    const known =
      at.user === ADMIN
        ? at.password === this.state.adminPassword
        : role?.login && matches(at.password, role.verifier);
    if (!known) throw new Error(`password authentication failed for user "${at.user}"`);
    const db = this.state.databases[at.database];
    if (!db) throw new Error(`database "${at.database}" does not exist`);
    if (!db.open)
      throw new Error(`database "${at.database}" is not currently accepting connections`);
    if (!this.may(at.user, 'CONNECT', at.database)) {
      throw new Error(`permission denied for database "${at.database}"`);
    }
  }

  query(at: DatabaseAddress, text: string, values: unknown[] = []): Array<Record<string, unknown>> {
    this.log.push(`${text} ${JSON.stringify(values)}`);
    const rows = this.run(at, text, values);
    if (!/^\s*SELECT/.test(text)) this.keep();
    return rows;
  }

  private run(
    at: DatabaseAddress,
    text: string,
    values: unknown[],
  ): Array<Record<string, unknown>> {
    const { roles, databases } = this.state;
    const here = databases[at.database]!;
    const admin = at.user === ADMIN;
    const names = (list: string[]) => list.map((name) => ({ name }));
    const own = (values[0] ?? []) as string[];
    const mine = (values[1] ?? []) as string[];
    const apps = Object.keys(databases).filter((d) => d.startsWith('app_'));

    // What an app or the Hub reads.
    if (text === 'SELECT 1') return [{ n: 1 }];
    if (text === TABLES_SQL) return names(Object.keys(here.tables).map((t) => `public.${t}`));
    const read = Object.keys(here.tables).find((t) => text === contentSql(`public.${t}`));
    if (read) {
      const hides = here.forced.includes(read);
      if (hides && this.strict.has(at)) this.hidden(read);
      const rows = hides ? [] : here.tables[read]!;
      return [{ n: String(rows.length), sum: JSON.stringify([...rows].sort()) }];
    }
    let m: RegExpExecArray | null;
    if (text === FORCED_SQL) return names(here.forced.map((t) => `public.${t}`));
    if (/^(BEGIN|COMMIT)$/.test(text)) return [];
    if (text === 'SET row_security TO off') {
      this.strict.add(at);
      return [];
    }
    if ((m = /^ALTER TABLE public\.(\w+) (NO )?FORCE ROW LEVEL SECURITY$/.exec(text))) {
      if (admin || roles[at.user]!.settings.role !== here.schemaOwner) {
        throw new Error(`must be owner of table ${m[1]}`);
      }
      const table = m[1]!;
      here.forced = here.forced.filter((t) => t !== table);
      if (!m[2]) here.forced.push(table);
      return [];
    }
    if (/^SET (statement_timeout|TimeZone|DateStyle|IntervalStyle) TO/.test(text)) return [];
    if (/^SET (lc_monetary|extra_float_digits|bytea_output) TO/.test(text)) return [];
    if (!admin && (m = /^SET ROLE "?(\w+)"?$/.exec(text))) {
      if (m[1] === at.user || roles[at.user]!.memberOf.includes(m[1]!)) return [];
      throw new Error(`permission denied to set role "${m[1]}"`);
    }

    // Needs rights the app's roles do not have.
    if (!admin) {
      if (/^CREATE ROLE/.test(text) && !roles[at.user]!.createrole) {
        throw new Error('permission denied to create role');
      }
      if (/^CREATE DATABASE/.test(text) && !roles[at.user]!.createdb) {
        throw new Error('permission denied to create database');
      }
      throw new Error(`not modelled for an app: ${text}`);
    }

    if (text === SIZES_SQL) {
      return apps.map((name) => ({ name, bytes: String(this.size(name)) }));
    }
    if (text === ISOLATION_SQL.outward) {
      return names(
        [...apps, 'postgres'].filter(
          (d) => !mine.includes(d) && own.some((r) => this.may(r, 'CONNECT', d)),
        ),
      );
    }
    if (text === ISOLATION_SQL.inward) {
      return names(
        Object.keys(roles).filter(
          (r) => !own.includes(r) && mine.some((d) => this.may(r, 'CONNECT', d)),
        ),
      );
    }
    if (text === ISOLATION_SQL.powers) {
      return names(own.filter((r) => roles[r]?.createdb || roles[r]?.createrole));
    }
    if (text === ISOLATION_SQL.memberships) {
      return names(own.flatMap((r) => roles[r]?.memberOf ?? []).filter((r) => !own.includes(r)));
    }
    if (/^SELECT rolname FROM pg_catalog\.pg_roles/.test(text)) {
      return own.filter((r) => roles[r]).map((rolname) => ({ rolname }));
    }
    if (/pg_terminate_backend/.test(text)) {
      this.ended.push(String(values[0]));
      return [];
    }

    if ((m = /^REVOKE ALL ON DATABASE "?(\w+)"? FROM PUBLIC$/.exec(text))) {
      delete databases[m[1]!]!.grants.PUBLIC;
      return [];
    }
    if (
      (m =
        /^CREATE ROLE "(\w+)" NOLOGIN NOCREATEDB NOCREATEROLE(?: CONNECTION LIMIT (\d+) IN ROLE "(\w+)")?$/.exec(
          text,
        ))
    ) {
      if (roles[m[1]!]) throw new Error(`role "${m[1]}" already exists`);
      roles[m[1]!] = {
        ...{ login: false, verifier: null, createdb: false, createrole: false, settings: {} },
        limit: Number(m[2] ?? -1),
        memberOf: m[3] ? [m[3]] : [],
      };
      return [];
    }
    if (/^GRANT "\w+" TO CURRENT_USER WITH INHERIT FALSE, SET TRUE$/.test(text)) return [];
    if ((m = /^ALTER ROLE "(\w+)" SET (\w+) TO '?"?(\w+)"?'?$/.exec(text))) {
      roles[m[1]!]!.settings[m[2]!] = m[3]!;
      return [];
    }
    if ((m = /^ALTER ROLE "(\w+)" LOGIN PASSWORD '([^']+)'$/.exec(text))) {
      Object.assign(roles[m[1]!]!, { login: true, verifier: m[2] });
      return [];
    }
    if ((m = /^ALTER ROLE "(\w+)" NOLOGIN PASSWORD NULL$/.exec(text))) {
      Object.assign(roles[m[1]!]!, { login: false, verifier: null });
      return [];
    }
    if (
      (m =
        /^CREATE DATABASE "(\w+)" TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false CONNECTION LIMIT (\d+)$/.exec(
          text,
        ))
    ) {
      if (databases[m[1]!]) throw new Error(`database "${m[1]}" already exists`);
      Object.assign(this.addDatabase(m[1]!, ADMIN), { open: false, limit: Number(m[2]) });
      return [];
    }
    if ((m = /^GRANT CONNECT, CREATE, TEMPORARY ON DATABASE "(\w+)" TO "(\w+)"$/.exec(text))) {
      databases[m[1]!]!.grants[m[2]!] = ['CONNECT', 'CREATE', 'TEMPORARY'];
      return [];
    }
    if ((m = /^ALTER DATABASE "(\w+)" WITH ALLOW_CONNECTIONS true$/.exec(text))) {
      databases[m[1]!]!.open = true;
      return [];
    }
    if (text === 'REVOKE ALL ON SCHEMA public FROM PUBLIC') return [];
    if ((m = /^ALTER SCHEMA public OWNER TO "(\w+)"$/.exec(text))) {
      here.schemaOwner = m[1]!;
      return [];
    }
    if ((m = /^DROP DATABASE IF EXISTS "(\w+)" WITH \(FORCE\)$/.exec(text))) {
      delete databases[m[1]!];
      return [];
    }
    if ((m = /^DROP ROLE IF EXISTS "(\w+)"$/.exec(text))) {
      const role = m[1]!;
      if (Object.values(databases).some((d) => d.grants[role])) {
        throw new Error(`role "${role}" cannot be dropped because some objects depend on it`);
      }
      delete roles[role];
      return [];
    }
    throw new Error(`the fake server does not know: ${text}`);
  }

  private hidden(table: string): never {
    throw new Error(`query would be affected by row-level security policy for table "${table}"`);
  }

  /** What `pg_dump` gets as the app: everything, or an error. */
  dumped(name: string): Record<string, string[]> {
    const { tables, forced } = this.state.databases[name]!;
    if (forced[0]) this.hidden(forced[0]);
    return structuredClone(tables);
  }

  size(name: string): number {
    const { tables } = this.state.databases[name]!;
    return 1000 + Object.values(tables).flat().join('').length;
  }

  /** As the app: it has to be let in, and to own the schema. */
  write(at: DatabaseAddress, table: string, row: string): void {
    this.connect(at);
    const db = this.state.databases[at.database]!;
    if (this.state.roles[at.user]!.settings.role !== db.schemaOwner) {
      throw new Error('permission denied for schema public');
    }
    (db.tables[table] ??= []).push(row);
    this.keep();
  }

  read(at: DatabaseAddress, table: string): string[] {
    this.connect(at);
    return [...(this.state.databases[at.database]!.tables[table] ?? [])];
  }
}

const HOST = 'live.db.example';

export class FakeDatabaseService implements DatabaseCloud, DatabaseServer {
  live_: FakePostgres;
  copies = new Map<string, { pg: FakePostgres | null; at: number; status: string }>();
  backups = new Map<string, string>();
  calls: string[] = [];
  made = 0;
  /** How old the newest backup is. */
  lagMs = 5 * 60_000;
  /** Throw this from the next call of the named method. */
  fail: Partial<Record<'copy' | 'putBackup' | 'createCopy' | 'session', string>> = {};
  /** The status new copies end up in. */
  copyStatus = 'available';
  /** What restoring does to the data, such as losing it. */
  onCopy: (copy: FakePostgres) => void = () => {};
  /** What `pg_restore` puts in the new database, for one that loses something. */
  onPut: (tables: Record<string, string[]>) => void = () => {};

  constructor(private readonly now: () => number) {
    this.live_ = new FakePostgres(now);
  }

  private instance(host: string): FakePostgres {
    const pg = host === HOST ? this.live_ : this.copies.get(host.split('.')[0]!)?.pg;
    if (!pg) throw new Error(`getaddrinfo ENOTFOUND ${host}`);
    return pg;
  }

  private failing(what: keyof FakeDatabaseService['fail']): void {
    if (this.fail[what]) throw new Error(this.fail[what]);
  }

  // RDS

  live = async (): Promise<InstanceStatus> => ({
    ...{ available: true, status: 'available', host: HOST, port: 5432 },
    latestRestorableAt: this.now() - this.lagMs,
  });

  admin = async () => ({ user: ADMIN, password: this.live_.state.adminPassword });

  async createCopy(id: string, at: number | null): Promise<void> {
    this.calls.push(`create ${id}`);
    this.failing('createCopy');
    this.made++;
    this.copies.set(id, { pg: null, at: at ?? this.now() - this.lagMs, status: 'creating' });
  }

  async describeCopy(id: string): Promise<InstanceStatus | null> {
    const copy = this.copies.get(id);
    if (!copy) return null;
    const { status } = copy;
    // One step further each time it is looked at.
    if (status === 'deleting') this.copies.delete(id);
    if (status === 'creating') {
      copy.status = this.copyStatus;
      copy.pg = this.live_.asOf(copy.at);
      this.onCopy(copy.pg);
      // RDS has changed the admin password since that time.
      copy.pg.state.adminPassword = 'an-older-password';
    }
    return {
      ...{ available: status === 'available', status, port: 5432, latestRestorableAt: null },
      host: `${id}.db.example`,
    };
  }

  async setCopyPassword(id: string, password: string): Promise<void> {
    this.copies.get(id)!.pg!.state.adminPassword = password;
  }

  async deleteCopy(id: string): Promise<void> {
    this.calls.push(`delete ${id}`);
    this.copies.get(id)!.status = 'deleting';
  }

  async putBackup(key: string, content: Readable): Promise<void> {
    this.failing('putBackup');
    let text = '';
    for await (const chunk of content) text += String(chunk);
    this.backups.set(key, text);
  }

  async deleteBackup(key: string): Promise<void> {
    this.backups.delete(key);
  }

  // PostgreSQL

  async session<T>(
    at: DatabaseAddress,
    work: (sql: {
      query(text: string, values?: unknown[]): Promise<Array<Record<string, unknown>>>;
    }) => Promise<T>,
  ): Promise<T> {
    this.failing('session');
    const pg = this.instance(at.host);
    pg.connect(at);
    return work({ query: async (text, values) => pg.query(at, text, values) });
  }

  async copy(from: AppDatabaseAddress, to: AppDatabaseAddress): Promise<void> {
    this.failing('copy');
    const source = this.instance(from.host);
    const target = this.instance(to.host);
    source.connect(from);
    target.connect(to);
    const tables = source.dumped(from.database);
    this.onPut(tables);
    target.state.databases[to.database]!.tables = tables;
    target.keep();
  }

  dump(from: AppDatabaseAddress): Readable {
    const pg = this.instance(from.host);
    pg.connect(from);
    const out = new PassThrough();
    out.end(JSON.stringify(pg.dumped(from.database)));
    return out;
  }
}
