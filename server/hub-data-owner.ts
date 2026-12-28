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
 *     copy, once, without acting on any of them.
 */
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { secondaryHubReason } from './second-hub.js';
import { FINALIZE_SETTLED_STATUSES_SQL } from './finalize/terminal-statuses.js';

const NOTE = '.live-hub.json';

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

export class LiveHubDataDirError extends Error {
  constructor(dataDir: string, reason: string) {
    super(
      `Refusing to open ${dataDir}: it is the data folder of the Hub that is already running, and ${reason}. ` +
        'Start this Hub with a folder and a port of its own, for example ' +
        'AGENT_HUB_DATA_DIR="$(mktemp -d)" AGENT_HUB_PORT=3151 AGENT_HUB_DISABLE_DOCKER_FEATURES=1 npm run dev:server. ' +
        'If this is the live Hub itself, it was restarted from a session: start it without AGENT_HUB_SESSION_ID and AGENT_HUB_SECOND_HUB.',
    );
    this.name = 'LiveHubDataDirError';
  }
}

/** Throws when a second Hub is about to open the live Hub's data folder. */
export function assertOwnDataDir(
  dataDir: string,
  env: Record<string, string | undefined> = process.env,
  reason: string | null = secondaryHubReason(env),
): void {
  if (!reason) return;
  // The running Hub tells a session where its API token is: inside its data folder.
  const parentCreds = env.AGENT_HUB_SPAWN_CREDS_DIR?.trim();
  const isParents = !!parentCreds && real(path.dirname(parentCreds)) === real(dataDir);
  if (isParents || isMarkedLive(dataDir)) throw new LiveHubDataDirError(dataDir, reason);
}

export const HUB_DATABASE_FILE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hub_database_file (
    key    TEXT PRIMARY KEY CHECK(key = 'file'),
    file   TEXT NOT NULL,
    copied INTEGER NOT NULL DEFAULT 0
  );
`;

/** Owner recorded for sessions that came with a copied database. Matches no Hub. */
export const COPIED_SESSION_OWNER = 'copied-from-another-hub';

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
    UPDATE finalize_run_steps SET state = 'skipped' WHERE state IN ('queued','running');
    UPDATE finalize_runs
       SET status = 'infra_error', phase = NULL,
           failure_reason = 'This run belongs to the Hub this database was copied from',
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

/**
 * Called whenever a database is opened, before anything reads it. A database from
 * before this record existed is taken as this Hub's own, except by a second Hub:
 * the sessions in it can only have come from elsewhere.
 */
export function settleDatabaseOrigin(
  db: Database.Database,
  secondary: string | null = secondaryHubReason(),
): 'own' | 'copied' {
  db.exec(HUB_DATABASE_FILE_SCHEMA);
  if (db.memory || !existsSync(db.name)) return 'own';
  const file = `${inodeOf(db.name)}:${real(db.name)}`;
  const known = db.prepare(`SELECT file, copied FROM hub_database_file`).get() as
    | { file: string; copied: number }
    | undefined;
  if (known?.file === file) return known.copied ? 'copied' : 'own';
  const copied = known ? true : !!secondary && !!db.prepare(`SELECT 1 FROM sessions LIMIT 1`).get();
  db.transaction(() => {
    if (copied) closeCopiedWork(db);
    db.prepare(
      `INSERT INTO hub_database_file (key, file, copied) VALUES ('file', ?, ?)
       ON CONFLICT(key) DO UPDATE SET file = excluded.file, copied = excluded.copied`,
    ).run(file, copied ? 1 : 0);
  })();
  if (copied) {
    console.warn(
      `[hub] ${db.name} is a copy or was moved. Whatever it listed as running was closed in it, without touching the processes, containers or runners themselves.`,
    );
  }
  return copied ? 'copied' : 'own';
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
