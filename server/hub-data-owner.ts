/**
 * Whose data is this?
 *
 * Two questions, both answered with the inode of the file or folder, which a copy
 * does not share:
 *
 *   - Is this data folder the live Hub's? The live Hub leaves a note in its folder
 *     at boot, and a second Hub refuses to open a folder with a valid note.
 *   - Was this database copied from another Hub? Then the processes, runs and
 *     environments it lists as running are the other Hub's. They are closed in the
 *     copy, once, without acting on any of them. A second Hub that cannot tell a
 *     copy from the original refuses to open it.
 */
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { secondaryHubReason } from './second-hub.js';
import { FINALIZE_SETTLED_STATUSES_SQL } from './finalize/terminal-statuses.js';

const NOTE = '.live-hub.json';
const DB_FILE = 'agent-hub.db';

const inodeOf = (p: string): string => String(statSync(p, { bigint: true }).ino);

/** Leave the note that makes second Hubs refuse this folder. Only the live Hub calls this. */
export function markLiveHubDataDir(dataDir: string): void {
  try {
    writeFileSync(
      path.join(dataDir, NOTE),
      `${JSON.stringify({ folder: inodeOf(dataDir), about: 'A Hub started in a session or as a preview refuses to open this folder.' })}\n`,
    );
  } catch (err) {
    console.error(
      `[hub] could not mark ${dataDir} as the live Hub's data folder; a Hub started in a session could open it: ${(err as Error).message}`,
    );
  }
}

function isMarkedLive(dataDir: string): boolean {
  try {
    const note = JSON.parse(readFileSync(path.join(dataDir, NOTE), 'utf8')) as {
      folder?: unknown;
    };
    return note.folder === inodeOf(dataDir);
  } catch {
    return false;
  }
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const OWN_FOLDER_ADVICE =
  'Start this Hub with a folder and a port of its own, for example ' +
  'AGENT_HUB_DATA_DIR="$(mktemp -d)" AGENT_HUB_PORT=3151 AGENT_HUB_DISABLE_DOCKER_FEATURES=1 npm run dev:server. ' +
  'If this is the live Hub itself, it was restarted from a session: start it without AGENT_HUB_SESSION_ID and AGENT_HUB_SECOND_HUB.';

export class LiveHubDataDirError extends Error {
  constructor(dataDir: string, reason: string) {
    super(
      `Refusing to open ${dataDir}: it is the data folder of the Hub that is already running, and ${reason}. ${OWN_FOLDER_ADVICE}`,
    );
    this.name = 'LiveHubDataDirError';
  }
}

/** A second Hub found a database that may be another Hub's original. */
export class UnclearDatabaseOriginError extends Error {
  constructor(file: string, reason: string, why: string) {
    super(
      `Refusing to open ${file}: ${why}, and ${reason}. Nothing in it was changed. ${OWN_FOLDER_ADVICE} ` +
        'If it is left from an earlier preview or test, delete that data folder. ' +
        'To work on a copy, let the live Hub open the original once, copy it to another folder, and leave the original in place.',
    );
    this.name = 'UnclearDatabaseOriginError';
  }
}

/** Throws when a second Hub is about to open the live Hub's data folder, or one that may be. */
export function assertOwnDataDir(
  dataDir: string,
  env: Record<string, string | undefined> = process.env,
  reason: string | null = secondaryHubReason(env),
): void {
  if (!reason) return;
  // The running Hub tells a session where its API token is: inside its data folder.
  // One from before that variable says nothing, and may not have left a note either.
  const parentCreds = env.AGENT_HUB_SPAWN_CREDS_DIR?.trim();
  const isParents = !!parentCreds && real(path.dirname(parentCreds)) === real(dataDir);
  if (isParents || isMarkedLive(dataDir)) throw new LiveHubDataDirError(dataDir, reason);
  assertClearOrigin(path.join(dataDir, DB_FILE), reason);
}

/** Looks at the database without writing to it: opening it normally would migrate it. */
function assertClearOrigin(file: string, reason: string): void {
  if (!existsSync(file)) return;
  let origin: DatabaseOrigin;
  try {
    const db = new Database(file, { readonly: true });
    try {
      origin = judgeOrigin(db, reason);
    } finally {
      db.close();
    }
  } catch (err) {
    const why = `it cannot be read to see whose it is (${(err as Error).message})`;
    throw new UnclearDatabaseOriginError(file, reason, why);
  }
  if (origin === 'unclear') throw new UnclearDatabaseOriginError(file, reason, UNCLEAR);
}

export const HUB_DATABASE_FILE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hub_database_file (
    key         TEXT PRIMARY KEY CHECK(key = 'file'),
    file        TEXT NOT NULL,
    copied      INTEGER NOT NULL DEFAULT 0,
    second_hub  INTEGER,
    copied_from TEXT
  );
`;

/**
 * `second_hub` says which kind of Hub uses the database: 1 for a second one, 0 for
 * the live one, null when it was recorded before this was kept. `copied_from` is
 * the file a copy was recorded as before, null when that is not known.
 */
interface DatabaseFileRecord {
  file: string;
  copied: number;
  second_hub?: number | null;
  copied_from?: string | null;
}

/** Works on a database from before some of the columns, which it may not change. */
const recordOf = (db: Database.Database): DatabaseFileRecord | undefined =>
  db.prepare(`SELECT * FROM hub_database_file`).get() as DatabaseFileRecord | undefined;

function ensureRecordTable(db: Database.Database): void {
  db.exec(HUB_DATABASE_FILE_SCHEMA);
  const columns = db.prepare(`SELECT name FROM pragma_table_info('hub_database_file')`).pluck();
  const present = columns.all();
  if (!present.includes('second_hub')) {
    db.exec('ALTER TABLE hub_database_file ADD COLUMN second_hub INTEGER');
  }
  if (!present.includes('copied_from')) {
    db.exec('ALTER TABLE hub_database_file ADD COLUMN copied_from TEXT');
  }
}

/** Owner recorded for sessions that came with a copied database. Matches no Hub. */
export const COPIED_SESSION_OWNER = 'copied-from-another-hub';

export const COPIED_RUN_REASON = 'This run belongs to the Hub this database was copied from';

/**
 * Close everything the database lists as running. Nothing here signals, stops or
 * deletes the thing itself: it belongs to the Hub the copy was taken from.
 */
function closeCopiedWork(db: Database.Database): void {
  db.exec(`
    UPDATE background_shells SET status = 'failed', pid = NULL WHERE status = 'running';
    DELETE FROM worktree_preview_groups;
    DELETE FROM worktree_previews;
    DELETE FROM active_tasks;
    DELETE FROM restart_resumes;
    UPDATE finalize_run_steps SET state = 'skipped' WHERE state IN ('queued','running');
    UPDATE finalize_runs
       SET status = 'infra_error', phase = NULL,
           failure_reason = '${COPIED_RUN_REASON}',
           ended_at = COALESCE(ended_at, unixepoch() * 1000)
     WHERE status NOT IN ${FINALIZE_SETTLED_STATUSES_SQL};
    UPDATE finalize_qa_environments
       SET status = CASE WHEN status IN ('failed','lost') THEN status ELSE 'stopped' END,
           cleanup = 'done'
     WHERE cleanup != 'done';
    UPDATE pr_environments
       SET status = CASE WHEN status = 'failed' THEN status ELSE 'stopped' END,
           cleanup_pending = 0
     WHERE status IN ('queued','building','ready') OR cleanup_pending = 1;
    UPDATE ios_builds
       SET status = 'error', vm_instance_id = NULL,
           error_message = 'This build belongs to the Hub this database was copied from'
     WHERE status NOT IN ('ready','error','cancelled');
    UPDATE deployments
       SET status = 'cancelled', completed_at = datetime('now'),
           error = 'This deployment belongs to the Hub this database was copied from'
     WHERE status IN ('pending','awaiting_approval','running');
  `);
  db.prepare(
    `INSERT OR IGNORE INTO session_docker_owners (session_id, hub) SELECT id, ? FROM sessions`,
  ).run(COPIED_SESSION_OWNER);
}

type DatabaseOrigin =
  | 'own'
  /** Recorded as a copy when it was first opened here. */
  | 'known-copy'
  /** A copy that nobody has opened here yet. */
  | 'new-copy'
  /** Only for a second Hub: it may be another Hub's original. */
  | 'unclear';

const UNCLEAR = "it may be another Hub's own database rather than a copy";

const fileOf = (db: Database.Database) => ({ inode: inodeOf(db.name), path: real(db.name) });

/** The file a database is in, as `hub_database_file` records it. */
export function databaseFileId(db: Database.Database): string {
  const { inode, path: at } = fileOf(db);
  return `${inode}:${at}`;
}

/**
 * Reads only, and copes with a database that has no tables yet.
 *
 * A second Hub may write to a database only with proof that it is not another
 * Hub's original. Where the file is, or that a record is missing or different, is
 * no proof: a link or a mount shows an original anywhere. There are three:
 *
 *   - the file is empty (`claimDatabase` records it before it gets tables);
 *   - a second Hub recorded it as this very file;
 *   - the recorded original can be seen in its place, and is another file.
 */
function judgeOrigin(db: Database.Database, secondary: string | null): DatabaseOrigin {
  const has = (table: string): boolean =>
    !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
  const file = fileOf(db);
  const known = has('hub_database_file') ? recordOf(db) : undefined;
  if (known?.file === databaseFileId(db)) {
    if (secondary && known.second_hub !== 1) return 'unclear';
    return known.copied ? 'known-copy' : 'own';
  }
  // Without a record it is from before there was one, and the live Hub's own.
  if (!secondary) return known ? 'new-copy' : 'own';
  if (!known) return isEmpty(db) ? 'own' : 'unclear';
  const split = known.file.indexOf(':');
  const original = { inode: known.file.slice(0, split), path: known.file.slice(split + 1) };
  const inPlace = existsSync(original.path) && inodeOf(original.path) === original.inode;
  return inPlace && file.inode !== original.inode ? 'new-copy' : 'unclear';
}

const isEmpty = (db: Database.Database): boolean =>
  !db.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get();

function recordFile(
  db: Database.Database,
  secondary: string | null,
  copy: { from: string | null } | null,
): void {
  db.prepare(
    `INSERT INTO hub_database_file (key, file, copied, second_hub, copied_from)
     VALUES ('file', @file, @copied, @secondHub, @from)
     ON CONFLICT(key) DO UPDATE SET file = excluded.file, copied = excluded.copied,
       second_hub = excluded.second_hub, copied_from = excluded.copied_from`,
  ).run({
    file: databaseFileId(db),
    copied: copy ? 1 : 0,
    secondHub: secondary ? 1 : 0,
    from: copy?.from ?? null,
  });
}

/** The note may have been written after `assertOwnDataDir` looked. */
function assertStillUnmarked(db: Database.Database, secondary: string | null): void {
  const folder = path.dirname(db.name);
  if (secondary && isMarkedLive(folder)) throw new LiveHubDataDirError(folder, secondary);
}

/**
 * Called on a database that was just opened, before anything is written to it.
 * What was true of the file before it was opened may not be any more: another Hub
 * can have created or filled it since. So this decides under the write lock, and
 * records a new database as this Hub's in the same transaction. Once it has tables
 * nobody can tell that it was new, not even this Hub after an interrupted start.
 *
 * `seeded` says that the caller made the file itself and put a schema in it: the
 * test template, or the released one for a preview with generated data.
 */
export function claimDatabase(
  db: Database.Database,
  seeded: boolean,
  secondary: string | null = secondaryHubReason(),
): void {
  if (db.memory) return;
  db.transaction(() => {
    assertStillUnmarked(db, secondary);
    if (seeded || isEmpty(db)) {
      ensureRecordTable(db);
      recordFile(db, secondary, null);
    } else if (judgeOrigin(db, secondary) === 'unclear') {
      throw new UnclearDatabaseOriginError(db.name, secondary!, UNCLEAR);
    }
  }).immediate();
}

/**
 * Called whenever a database is opened, before anything reads it. A second Hub
 * closes work only in what is certainly a copy; `assertOwnDataDir` and
 * `claimDatabase` have already refused the rest, before the schema was applied.
 */
export function settleDatabaseOrigin(
  db: Database.Database,
  secondary: string | null = secondaryHubReason(),
): 'own' | 'copied' {
  if (db.memory || !existsSync(db.name)) {
    ensureRecordTable(db);
    return 'own';
  }
  const copied = db.transaction(() => settle(db, secondary)).immediate();
  if (copied) {
    console.warn(
      `[hub] ${db.name} is a copy or was moved. Whatever it listed as running was closed in it, without touching the processes, containers or runners themselves.`,
    );
  }
  return copied || isCopiedDatabase(db) ? 'copied' : 'own';
}

/** Returns whether it closed the work of a new copy. */
function settle(db: Database.Database, secondary: string | null): boolean {
  assertStillUnmarked(db, secondary);
  const origin = judgeOrigin(db, secondary);
  if (origin === 'unclear') throw new UnclearDatabaseOriginError(db.name, secondary!, UNCLEAR);
  ensureRecordTable(db);
  const known = recordOf(db);
  if (origin === 'new-copy') {
    closeCopiedWork(db);
    recordFile(db, secondary, { from: known?.file ?? null });
    return true;
  }
  if (!known) recordFile(db, secondary, null);
  // The live Hub takes over what it opens, also from a second Hub.
  if (!secondary) {
    db.prepare(`UPDATE hub_database_file SET second_hub = 0 WHERE second_hub IS NOT 0`).run();
  }
  return false;
}

/** Whether this database came from another file. Unreadable counts as copied. */
export function isCopiedDatabase(db: Database.Database): boolean {
  try {
    const row = db.prepare(`SELECT copied FROM hub_database_file`).get() as
      | { copied: number }
      | undefined;
    return !!row?.copied;
  } catch {
    return true;
  }
}
