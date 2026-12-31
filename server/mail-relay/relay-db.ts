/**
 * What the relay keeps on its own disk: its configuration, so it works while the Hub
 * is away; the queue; each app's list; and what may not be mailed any more.
 *
 * `messages` is also the record the limits and rates are counted from. Subject and
 * body are there only until the mail service took the mail. `reported` is 0 while the
 * Hub has not heard of the row's present state.
 *
 * Once a subscriber was sent a link (`has_link`), the row is never deleted while the app
 * exists. It holds the token in every link that was sent, and says who left by the link
 * (`unsubscribed_at`) and whom the app took off (`removed_at`). `additions` is what the
 * limit on new subscribers is counted from. It names nobody, and the app cannot undo one.
 *
 * `messages.not_sent_as` is the sender a mail was accepted with, when the app could not
 * use it any more at the last try and the built-in address took its place.
 *
 * `apps.token_hash` tells an app from a later one whose project has the same id.
 */
import type { DatabaseSync } from 'node:sqlite';

// Not an import: bundlers and test runners do not all know this built-in yet.
const sqlite = process.getBuiltinModule('node:sqlite');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    id              TEXT PRIMARY KEY,
    app             TEXT NOT NULL,
    kind            TEXT NOT NULL,
    recipient       TEXT NOT NULL,
    state           TEXT NOT NULL,
    detail          TEXT,
    sender          TEXT,
    subject         TEXT,
    text            TEXT,
    html            TEXT,
    fingerprint     TEXT,
    announcement_id TEXT,
    tries           INTEGER NOT NULL DEFAULT 0,
    next_try_at     INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    sent_at         INTEGER,
    updated_at      INTEGER NOT NULL,
    reported        INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_messages_app ON messages(app, kind, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_sent ON messages(sent_at) WHERE sent_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_messages_queue ON messages(next_try_at) WHERE state = 'queued';
  CREATE INDEX IF NOT EXISTS idx_messages_news ON messages(updated_at) WHERE reported = 0;
  CREATE INDEX IF NOT EXISTS idx_messages_announcement ON messages(announcement_id);
  CREATE TABLE IF NOT EXISTS subscribers (
    app             TEXT NOT NULL,
    email           TEXT NOT NULL,
    consented_at    INTEGER NOT NULL,
    added_at        INTEGER NOT NULL,
    token           TEXT NOT NULL UNIQUE,
    unsubscribed_at INTEGER,
    removed_at      INTEGER,
    PRIMARY KEY (app, email)
  );
  CREATE TABLE IF NOT EXISTS additions (app TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_additions ON additions(app, at);
  CREATE TABLE IF NOT EXISTS suppressed (
    app    TEXT NOT NULL,
    email  TEXT NOT NULL,
    reason TEXT NOT NULL,
    at     INTEGER NOT NULL,
    PRIMARY KEY (app, email)
  );
  CREATE TABLE IF NOT EXISTS announcements (
    id         TEXT PRIMARY KEY,
    app        TEXT NOT NULL,
    subject    TEXT NOT NULL,
    text       TEXT NOT NULL,
    state      TEXT NOT NULL,
    recipients INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    reported   INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS apps (
    key           TEXT PRIMARY KEY,
    token_hash    TEXT NOT NULL,
    gone_since    INTEGER,
    limit_hit_day TEXT,
    stop_reason   TEXT,
    stop_at       INTEGER,
    stop_rate     REAL
  );
  CREATE TABLE IF NOT EXISTS domains (
    hostname TEXT PRIMARY KEY,
    app      TEXT NOT NULL,
    report   TEXT NOT NULL
  );
`;

/** Columns a database from before them gets too. Who was on a list then may have a link. */
const ADDED_COLUMNS = [
  ['messages', 'not_sent_as', 'TEXT'],
  ['subscribers', 'has_link', 'INTEGER NOT NULL DEFAULT 1'],
] as const;

function setUp(db: DatabaseSync): void {
  const counted = db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'additions'`).get();
  db.exec(SCHEMA);
  for (const [table, column, type] of ADDED_COLUMNS) {
    const known = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`);
    if (!known.get(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  if (!counted) db.exec('INSERT INTO additions (app, at) SELECT app, added_at FROM subscribers');
}

export type Value = string | number | null;
export type Row = Record<string, Value>;

export interface RelayDb {
  run(sql: string, ...params: Value[]): number;
  one(sql: string, ...params: Value[]): Row | undefined;
  all(sql: string, ...params: Value[]): Row[];
  together<T>(fn: () => T): T;
  close(): void;
}

export function openRelayDb(file: string): RelayDb {
  const db: DatabaseSync = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  db.exec('BEGIN IMMEDIATE');
  setUp(db);
  db.exec('COMMIT');
  let depth = 0;
  return {
    run: (sql, ...params) => Number(db.prepare(sql).run(...params).changes),
    one: (sql, ...params) => db.prepare(sql).get(...params) as Row | undefined,
    all: (sql, ...params) => db.prepare(sql).all(...params) as Row[],
    together(fn) {
      if (depth) return fn();
      db.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
}
