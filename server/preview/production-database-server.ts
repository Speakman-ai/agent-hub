/**
 * Connections to the database service, and PostgreSQL's own tools for moving one
 * database. The only module that signs in to it.
 *
 * Every connection is encrypted and checks the server against Amazon's certificates.
 * Passwords reach the tools through their environment, never as an argument.
 */
import { spawn, type ChildProcess } from 'child_process';
import { readFileSync } from 'fs';
import { PassThrough, type Readable } from 'stream';
import pg from 'pg';
import { assertLiveHub } from '../second-hub.js';
import type { SqlSession } from './production-database-sql.js';

/** Put there by `server/Dockerfile`, as are `pg_dump` and `pg_restore`. */
const CA_FILE = '/usr/local/share/agent-hub/rds-global-bundle.pem';
const CONNECT_TIMEOUT_MS = 15_000;
const TOOL_LIMIT_MS = 6 * 60 * 60_000;
const ERROR_MAX = 500;

export interface DatabaseAddress {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** A database, and the role that owns what is in it. */
export interface AppDatabaseAddress extends DatabaseAddress {
  role: string;
}

export interface DatabaseServer {
  /** Run `work` on one connection, and close it. */
  session<T>(at: DatabaseAddress, work: (sql: SqlSession) => Promise<T>): Promise<T>;
  /** Copy what is in one database into an empty one. */
  copy(from: AppDatabaseAddress, to: AppDatabaseAddress): Promise<void>;
  /** A backup file of one database. The stream fails when the backup did. */
  dump(from: AppDatabaseAddress): Readable;
}

/** What went wrong, without the password. */
export function databaseError(err: unknown, secrets: readonly string[] = []): string {
  let text = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '***');
  return text.trim().slice(0, ERROR_MAX) || 'unknown error';
}

export function toolEnvironment(at: DatabaseAddress): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    PGHOST: at.host,
    PGPORT: String(at.port),
    PGUSER: at.user,
    PGPASSWORD: at.password,
    PGDATABASE: at.database,
    PGSSLMODE: 'verify-full',
    PGSSLROOTCERT: CA_FILE,
    PGCONNECT_TIMEOUT: String(CONNECT_TIMEOUT_MS / 1000),
  };
}

export const dumpArgs = (role: string): string[] => [
  ...['--format=custom', '--no-owner', '--no-privileges'],
  ...['--lock-wait-timeout=60000', `--role=${role}`],
];

/** As the app's role, never the admin: a backup can hold code that runs when restored. */
export const restoreArgs = (role: string, database: string): string[] => [
  ...['--no-owner', '--no-privileges', '--exit-on-error'],
  ...[`--role=${role}`, `--dbname=${database}`],
];

type Spawn = typeof spawn;

function ended(tool: string, child: ChildProcess, secrets: string[]): Promise<void> {
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    if (stderr.length < 4 * ERROR_MAX) stderr += d.toString();
  });
  return new Promise((resolve, reject) => {
    child.once('error', (err) => reject(new Error(`${tool} did not start: ${err.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0) return resolve();
      const why = databaseError(stderr, secrets);
      reject(
        new Error(`${tool} ended with ${code === null ? signal : `exit code ${code}`}: ${why}`),
      );
    });
  });
}

export function createDatabaseServer(run: Spawn = spawn): DatabaseServer {
  assertLiveHub('The database service');

  const start = (tool: string, args: string[], at: DatabaseAddress, reads: boolean) =>
    run(tool, args, {
      env: toolEnvironment(at),
      stdio: [reads ? 'pipe' : 'ignore', reads ? 'ignore' : 'pipe', 'pipe'],
      timeout: TOOL_LIMIT_MS,
    });

  return {
    async session(at, work) {
      const client = new pg.Client({
        host: at.host,
        port: at.port,
        database: at.database,
        user: at.user,
        password: at.password,
        ssl: { ca: readFileSync(CA_FILE, 'utf8'), rejectUnauthorized: true },
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        application_name: 'agent-hub',
        // An app can put a function of its own in front of a built-in one.
        options: '-c search_path=pg_catalog',
      });
      // Without a listener a dropped connection would end the Hub.
      client.on('error', () => {});
      try {
        await client.connect();
        return await work({
          query: async (text, values) =>
            (await client.query<Record<string, unknown>>(text, values)).rows,
        });
      } catch (err) {
        throw new Error(databaseError(err, [at.password]));
      } finally {
        await client.end().catch(() => {});
      }
    },

    async copy(from, to) {
      const secrets = [from.password, to.password];
      const dump = start('pg_dump', dumpArgs(from.role), from, false);
      const restore = start('pg_restore', restoreArgs(to.role, to.database), to, true);
      // The restore ending early breaks the pipe; what it said is the reason to report.
      restore.stdin!.on('error', () => {});
      const dumped = ended('pg_dump', dump, secrets).catch((err: unknown) => {
        restore.kill();
        throw err;
      });
      const restored = ended('pg_restore', restore, secrets).catch((err: unknown) => {
        dump.kill();
        throw err;
      });
      dump.stdout!.pipe(restore.stdin!);
      const [first, second] = await Promise.allSettled([dumped, restored]);
      // Whichever was killed for the other says only that.
      const reasons = [first, second].flatMap((r) =>
        r.status === 'rejected' ? [(r.reason as Error).message] : [],
      );
      if (reasons.length) {
        throw new Error(reasons.find((r) => !r.includes('SIGTERM')) ?? reasons[0]);
      }
    },

    dump(from) {
      const child = start('pg_dump', dumpArgs(from.role), from, false);
      const out = new PassThrough();
      // The end of the output is not yet success: that is what the exit code says.
      child.stdout!.pipe(out, { end: false });
      ended('pg_dump', child, [from.password]).then(
        () => out.end(),
        (err: Error) => out.destroy(err),
      );
      out.once('close', () => child.kill());
      return out;
    },
  };
}
