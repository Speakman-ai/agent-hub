/**
 * What the Hub asks of PostgreSQL, so that apps can share one server without
 * reaching each other. Nothing here connects: `production-database-server.ts` does.
 *
 * Where PostgreSQL's defaults are open, and what closes them:
 *
 *   - Every role may connect to every new database, through `PUBLIC`. A database is
 *     made closed to connections, its `PUBLIC` rights are revoked, then it is opened.
 *   - Whoever owns a database may lift its connection limit and let others in. So the
 *     Hub's admin role owns the database, and the app's role only the schema `public`.
 *   - Names of databases and roles are readable by everyone and cannot be hidden. They
 *     are random and say nothing about the project.
 *
 * {@link isolationProblems} asks the server itself afterwards, and an app gets no
 * connection string before the answer is empty.
 *
 * The timeouts are defaults of the role: an app can change them for its own sessions.
 * The connection limits it cannot change.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'crypto';

export type AppLogin = 'a' | 'b';

/** Connections one login may hold. */
export const LOGIN_CONNECTIONS = 15;
/** Both logins together, plus some for the Hub: during a deploy two versions run. */
export const DATABASE_CONNECTIONS = 35;
export const STATEMENT_TIMEOUT = '60s';
export const IDLE_TRANSACTION_TIMEOUT = '60s';
/**
 * A statement goes on when its client is gone, unless the server looks. So a migration
 * that was killed ends in the database too, also when its machine went without a word.
 */
export const DEAD_CLIENT = {
  client_connection_check_interval: '2s',
  tcp_keepalives_idle: '30',
  tcp_keepalives_interval: '10',
  tcp_keepalives_count: '3',
};

/** Every name of an app on the server starts with this, and nothing else does. */
const NAME = /^app_[0-9a-f]{12}(_r[0-9a-f]{6}|_[ab])?$/;

export const newDatabaseName = (): string => `app_${randomBytes(6).toString('hex')}`;
export const newCopyName = (base: string): string => `${base}_r${randomBytes(3).toString('hex')}`;
export const loginName = (base: string, login: AppLogin): string => `${base}_${login}`;
export const otherLogin = (login: AppLogin): AppLogin => (login === 'a' ? 'b' : 'a');
/** Only characters that need no escaping in a URL or in SQL. */
export const newPassword = (): string => randomBytes(24).toString('base64url');

/** The name, quoted. Throws on anything but a name made here. */
function q(name: string): string {
  if (!NAME.test(name)) throw new Error(`not an app database or role: ${JSON.stringify(name)}`);
  return `"${name}"`;
}

/**
 * What the server stores for a password. Sent in its place, so the password itself is
 * in no statement and cannot turn up in the server's log.
 */
export function scramVerifier(password: string, salt = randomBytes(16)): string {
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (text: string) => createHmac('sha256', salted).update(text).digest();
  const storedKey = createHash('sha256').update(hmac('Client Key')).digest('base64');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey}:${hmac('Server Key').toString('base64')}`;
}

const verifier = (password: string): string => `'${scramVerifier(password)}'`;

/** One connection to one database. */
export interface SqlSession {
  query(text: string, values?: unknown[]): Promise<Array<Record<string, unknown>>>;
}

/** Whoever has a grant on them stays out of the databases no app belongs in. */
export async function closeSharedDatabases(admin: SqlSession): Promise<void> {
  await admin.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
}

/** Make an app's roles where they are missing, and give login `a` this password. */
export async function createRoles(
  admin: SqlSession,
  base: string,
  password: string,
): Promise<void> {
  const logins = [loginName(base, 'a'), loginName(base, 'b')];
  const rows = await admin.query(
    'SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])',
    [[base, ...logins]],
  );
  const there = new Set(rows.map((r) => r.rolname));
  if (!there.has(base)) {
    await admin.query(`CREATE ROLE ${q(base)} NOLOGIN NOCREATEDB NOCREATEROLE`);
  }
  // The admin of a managed server is no superuser: to hand something to a role it has
  // to be able to become it.
  await admin.query(`GRANT ${q(base)} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
  for (const login of logins) {
    if (!there.has(login)) {
      await admin.query(
        `CREATE ROLE ${q(login)} NOLOGIN NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${LOGIN_CONNECTIONS} IN ROLE ${q(base)}`,
      );
    }
    // What the app creates belongs to the role both logins share.
    await admin.query(`ALTER ROLE ${q(login)} SET role TO ${q(base)}`);
    await admin.query(`ALTER ROLE ${q(login)} SET statement_timeout TO '${STATEMENT_TIMEOUT}'`);
    for (const [setting, value] of Object.entries(DEAD_CLIENT)) {
      await admin.query(`ALTER ROLE ${q(login)} SET ${setting} TO '${value}'`);
    }
    await admin.query(
      `ALTER ROLE ${q(login)} SET idle_in_transaction_session_timeout TO '${IDLE_TRANSACTION_TIMEOUT}'`,
    );
  }
  await openLogin(admin, base, 'a', password);
}

export async function openLogin(
  admin: SqlSession,
  base: string,
  login: AppLogin,
  password: string,
): Promise<void> {
  await admin.query(`ALTER ROLE ${q(loginName(base, login))} LOGIN PASSWORD ${verifier(password)}`);
}

/** Nobody can sign in with it any more, and whoever is signed in is put out. */
export async function closeLogin(admin: SqlSession, base: string, login: AppLogin): Promise<void> {
  await admin.query(`ALTER ROLE ${q(loginName(base, login))} NOLOGIN PASSWORD NULL`);
  await endSessions(admin, base, login);
}

export async function endSessions(admin: SqlSession, base: string, login: AppLogin): Promise<void> {
  await admin.query(
    'SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename = $1',
    [loginName(base, login)],
  );
}

/**
 * Make an empty database for an app. One of the same name is dropped first: it is
 * left from a try that ended half way.
 */
export async function createDatabase(admin: SqlSession, base: string, name: string): Promise<void> {
  await dropDatabase(admin, name);
  // template0 has no connections, which would make this fail, and nothing in it.
  await admin.query(
    `CREATE DATABASE ${q(name)} TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false CONNECTION LIMIT ${DATABASE_CONNECTIONS}`,
  );
  await admin.query(`REVOKE ALL ON DATABASE ${q(name)} FROM PUBLIC`);
  await admin.query(`GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${q(name)} TO ${q(base)}`);
  await admin.query(`ALTER DATABASE ${q(name)} WITH ALLOW_CONNECTIONS true`);
}

/** The second half of {@link createDatabase}, connected to the new database. */
export async function handOverSchema(inDatabase: SqlSession, base: string): Promise<void> {
  await inDatabase.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
  await inDatabase.query(`ALTER SCHEMA public OWNER TO ${q(base)}`);
}

export async function dropDatabase(admin: SqlSession, name: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${q(name)} WITH (FORCE)`);
}

/** After its databases are gone. */
export async function dropRoles(admin: SqlSession, base: string): Promise<void> {
  for (const role of [loginName(base, 'a'), loginName(base, 'b'), base]) {
    await admin.query(`DROP ROLE IF EXISTS ${q(role)}`);
  }
}

export const ISOLATION_SQL = {
  /** Databases that are not the app's and that one of its roles can connect to. */
  outward: `SELECT DISTINCT d.datname AS name
    FROM pg_catalog.pg_database d, pg_catalog.pg_roles r
   WHERE r.rolname = ANY($1::text[]) AND NOT d.datname = ANY($2::text[])
     AND (d.datname = 'postgres' OR pg_catalog.starts_with(d.datname, 'app_'))
     AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT')`,
  /** Other apps' roles that can connect to one of the app's databases. */
  inward: `SELECT DISTINCT r.rolname AS name
    FROM pg_catalog.pg_database d, pg_catalog.pg_roles r
   WHERE d.datname = ANY($2::text[]) AND NOT r.rolname = ANY($1::text[])
     AND pg_catalog.starts_with(r.rolname, 'app_')
     AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT')`,
  /** Roles of the app that may make roles or databases, or go around the rules. */
  powers: `SELECT rolname AS name FROM pg_catalog.pg_roles
   WHERE rolname = ANY($1::text[])
     AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)`,
  /** Roles outside the app that one of its roles is a member of. */
  memberships: `SELECT DISTINCT g.rolname AS name
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
    JOIN pg_catalog.pg_roles r ON r.oid = m.member
   WHERE r.rolname = ANY($1::text[]) AND NOT g.rolname = ANY($1::text[])`,
} as const;

/** What lets this app reach another one, or another one this app. Empty when nothing does. */
export async function isolationProblems(
  admin: SqlSession,
  base: string,
  databases: readonly string[],
): Promise<string[]> {
  const roles = [base, loginName(base, 'a'), loginName(base, 'b')];
  const problems: string[] = [];
  const ask = async (sql: string, values: unknown[], says: string) => {
    const names = (await admin.query(sql, values)).map((r) => String(r.name));
    if (names.length) problems.push(`${says} ${names.join(', ')}`);
  };
  await ask(ISOLATION_SQL.outward, [roles, databases], 'its roles can connect to');
  await ask(ISOLATION_SQL.inward, [roles, databases], 'its database is open to');
  await ask(ISOLATION_SQL.powers, [roles], 'too much is allowed to');
  await ask(ISOLATION_SQL.memberships, [roles], 'its roles are members of');
  return problems;
}

/** Bytes per database of any app. */
export const SIZES_SQL = `SELECT datname AS name, pg_catalog.pg_database_size(oid)::text AS bytes
  FROM pg_catalog.pg_database WHERE pg_catalog.starts_with(datname, 'app_')`;

/** Tables the app made, ready to be put in a statement. */
export const TABLES_SQL = `SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND n.nspname <> 'information_schema'
   AND NOT pg_catalog.starts_with(n.nspname, 'pg_')
 ORDER BY 1`;

/** Tables whose policies hide rows from the role that owns them, too. */
export const FORCED_SQL = `SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relforcerowsecurity AND c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema'
   AND NOT pg_catalog.starts_with(n.nspname, 'pg_')
 ORDER BY 1`;

/**
 * `FORCE ROW LEVEL SECURITY` keeps rows from the owner of a table, whom `pg_dump` signs
 * in as, and it then refuses to go on. No role gets around that: only this setting is
 * taken off, by the owner, on a database nobody else uses (a restored copy, or one whose
 * app is shut out). The policies themselves stay, also for every other role.
 */
export const forcedTables = async (app: SqlSession): Promise<string[]> =>
  (await app.query(FORCED_SQL)).map((r) => String(r.name));

export const forceStatements = (tables: readonly string[], on: boolean): string[] =>
  tables.map((t) => `ALTER TABLE ${t} ${on ? 'FORCE' : 'NO FORCE'} ROW LEVEL SECURITY`);

/** All of the tables, or none. */
export async function setForced(
  app: SqlSession,
  tables: readonly string[],
  on: boolean,
): Promise<void> {
  if (!tables.length) return;
  await app.query('BEGIN');
  for (const statement of forceStatements(tables, on)) await app.query(statement);
  await app.query('COMMIT');
}

/**
 * Values print the same in every database. An app can set these for its login in one
 * database, which a copy of that database does not have.
 */
const PRINT_ALIKE = [
  "SET TimeZone TO 'UTC'",
  "SET DateStyle TO 'ISO'",
  "SET IntervalStyle TO 'postgres'",
  "SET lc_monetary TO 'C'",
  'SET extra_float_digits TO 1',
  "SET bytea_output TO 'hex'",
];

/**
 * `ONLY`, as `pg_dump` reads: rows of a table that inherits belong to that one. The row is
 * `alias.*`, because an alias on its own means the column of that name where there is one.
 */
export const contentSql = (table: string): string =>
  `SELECT count(*)::text AS n, COALESCE(sum(hashtextextended(ROW(agent_hub_row.*)::text, 0)::numeric), 0)::text AS sum FROM ONLY ${table} AS agent_hub_row`;

export interface TableContent {
  name: string;
  rows: number;
  /** Of all rows, whatever order they are in: a restore does not keep that. */
  checksum: string;
}

/**
 * Read every row of every table, as the app. Fails, as `pg_dump` would, where a policy
 * would hide some.
 */
export async function readEverything(app: SqlSession): Promise<TableContent[]> {
  await setForced(app, await forcedTables(app), false);
  await app.query('SET row_security TO off');
  await app.query("SET statement_timeout TO '30min'");
  for (const statement of PRINT_ALIKE) await app.query(statement);
  const read: TableContent[] = [];
  for (const row of await app.query(TABLES_SQL)) {
    const name = String(row.name);
    const [found] = await app.query(contentSql(name));
    // Never taken for an empty table.
    if (!found) throw new Error(`table ${name} could not be read`);
    read.push({ name, rows: Number(found.n), checksum: String(found.sum) });
  }
  return read;
}

/** The first table that is not the same in both, in words, or null. */
export function contentDifference(
  source: readonly TableContent[],
  restored: readonly TableContent[],
): string | null {
  const copies = new Map(restored.map((t) => [t.name, t]));
  for (const t of source) {
    const copy = copies.get(t.name);
    if (!copy) return `table ${t.name} is missing`;
    if (copy.rows !== t.rows) return `table ${t.name} has ${copy.rows} of ${t.rows} rows`;
    if (copy.checksum !== t.checksum) return `table ${t.name} has other content`;
    copies.delete(t.name);
  }
  const [extra] = copies.keys();
  return extra === undefined ? null : `table ${extra} was not in the backup`;
}
