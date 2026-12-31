/**
 * The databases of self-running projects' apps, in orgs.db because one service holds
 * them for every organization. Leaf module so `orgs.ts` can apply it.
 *
 * `production_databases` has one row per app that has or had one. It stays after the
 * project was deleted: it says when the last backup is to be removed, and costs are
 * split by the hours it existed. Everything else hangs on its id, never on the project
 * id, which can be used again.
 *
 * `name` is also the name of the role that owns what is in it. The app signs in as
 * `<name>_a` or `<name>_b` (`login`), so a password can change while the old one works.
 *
 * `production_database_migrations` has one row per version of the app that brought its
 * migration along, by the database it was run on.
 *
 * `host_instance_id` is the machine that took that start. An unfinished row holds the
 * right to migrate until that machine says that it runs nothing of it, or is gone:
 * silence proves nothing.
 *
 * `production_database_migrated` keeps which commits went through on which database,
 * whatever that version of the app is started with later. A restored database gets those
 * its source had at the time. They go with their database, not with a version.
 *
 * `production_database_copies` lists the actual databases: the first, and one per
 * restore. A row is there before its database is created and ends (`removed_at`) only
 * after it was dropped, so none is left on the server that nobody knows of. It can be
 * used from `ready_at` on. `production_database_uses` says which the app used from when,
 * because a restore has to read the one in use at that time.
 *
 * `active_name` is the database the app gets at its next start. Until then it goes on
 * with the one before, which `production_database_uses` says.
 *
 * `production_database_drill_apps` is what a drill looks for in the backup, fixed when
 * it is started: both the database in use and its size go on changing meanwhile.
 *
 * `size_bytes` is the database in use, `stored_bytes` all of the app's databases.
 *
 * `forced_tables` of a restore are those whose FORCE ROW LEVEL SECURITY has to be put
 * back, as a JSON list. Null until they were looked up on the untouched copy.
 *
 * `production_database_temporaries` are instances restored from a backup. A row is
 * written before the instance is asked for, so none is ever forgotten.
 */
export const PRODUCTION_DATABASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS production_database_service (
    id                   INTEGER PRIMARY KEY CHECK(id = 1),
    host                 TEXT NOT NULL,
    port                 INTEGER NOT NULL,
    latest_restorable_at INTEGER,
    checked_at           INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS production_databases (
    id                    TEXT PRIMARY KEY,
    org_id                TEXT NOT NULL,
    project_id            TEXT NOT NULL,
    name                  TEXT NOT NULL UNIQUE,
    state                 TEXT NOT NULL CHECK(state IN ('creating','ready','removed')),
    detail                TEXT,
    failures              INTEGER NOT NULL DEFAULT 0,
    retry_at              INTEGER NOT NULL DEFAULT 0,
    active_name           TEXT NOT NULL,
    login                 TEXT NOT NULL DEFAULT 'a' CHECK(login IN ('a','b')),
    password_ciphertext   TEXT NOT NULL,
    password_changed_at   INTEGER NOT NULL,
    next_password_ciphertext TEXT,
    old_password_ciphertext TEXT,
    old_login_open        INTEGER NOT NULL DEFAULT 0,
    limit_bytes           INTEGER NOT NULL,
    size_bytes            INTEGER,
    stored_bytes          INTEGER,
    table_count           INTEGER,
    tables_since          INTEGER,
    measured_at           INTEGER,
    warned_percent        INTEGER NOT NULL DEFAULT 0,
    created_at            INTEGER NOT NULL,
    ready_at              INTEGER,
    removal_requested_at  INTEGER,
    removed_at            INTEGER,
    backup_key            TEXT,
    backup_at             INTEGER,
    backup_expires_at     INTEGER,
    backup_removed_at     INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_production_databases_project
    ON production_databases(org_id, project_id) WHERE removal_requested_at IS NULL;
  CREATE TABLE IF NOT EXISTS production_database_copies (
    id          TEXT PRIMARY KEY,
    database_id TEXT NOT NULL,
    name        TEXT NOT NULL UNIQUE,
    restored_to INTEGER,
    created_at  INTEGER NOT NULL,
    ready_at    INTEGER,
    removal_requested_at INTEGER,
    removed_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_production_database_copies
    ON production_database_copies(database_id);
  CREATE TABLE IF NOT EXISTS production_database_uses (
    database_id TEXT NOT NULL,
    name        TEXT NOT NULL,
    at          INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_production_database_uses
    ON production_database_uses(database_id, at);
  CREATE TABLE IF NOT EXISTS production_database_drill_apps (
    drill_id    TEXT NOT NULL,
    database_id TEXT NOT NULL,
    name        TEXT NOT NULL,
    table_count INTEGER NOT NULL,
    PRIMARY KEY (drill_id, database_id)
  );
  CREATE TABLE IF NOT EXISTS production_database_temporaries (
    id                  TEXT PRIMARY KEY,
    restore_time        INTEGER,
    state               TEXT NOT NULL CHECK(state IN ('creating','securing','ready','failed')),
    detail              TEXT,
    host                TEXT,
    port                INTEGER,
    password_ciphertext TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    done_at             INTEGER,
    gone_at             INTEGER
  );
  CREATE TABLE IF NOT EXISTS production_database_restores (
    id           TEXT PRIMARY KEY,
    database_id  TEXT NOT NULL,
    temporary_id TEXT NOT NULL,
    source_name  TEXT NOT NULL,
    target_name  TEXT NOT NULL,
    restore_time INTEGER NOT NULL,
    forced_tables TEXT,
    state        TEXT NOT NULL CHECK(state IN ('restoring','copying','ready','failed')),
    detail       TEXT,
    user_id      TEXT,
    created_at   INTEGER NOT NULL,
    finished_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_production_database_restores
    ON production_database_restores(database_id, created_at);
  CREATE TABLE IF NOT EXISTS production_database_drills (
    id           TEXT PRIMARY KEY,
    temporary_id TEXT NOT NULL,
    restore_time INTEGER NOT NULL,
    started_at   INTEGER NOT NULL,
    finished_at  INTEGER,
    ok           INTEGER
  );
  CREATE TABLE IF NOT EXISTS production_database_drill_results (
    drill_id    TEXT NOT NULL,
    database_id TEXT NOT NULL,
    ok          INTEGER NOT NULL,
    detail      TEXT NOT NULL,
    checked_at  INTEGER NOT NULL,
    PRIMARY KEY (drill_id, database_id)
  );
  CREATE INDEX IF NOT EXISTS idx_production_database_drill_results
    ON production_database_drill_results(database_id, checked_at);
  CREATE TABLE IF NOT EXISTS production_database_handouts (
    instance_id TEXT PRIMARY KEY,
    database_id TEXT NOT NULL,
    login       TEXT NOT NULL,
    name        TEXT NOT NULL,
    at          INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS production_database_migrations (
    instance_id TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    commit_sha  TEXT NOT NULL,
    host_instance_id TEXT,
    host_gone_since  INTEGER,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    ok          INTEGER,
    detail      TEXT
  );
  CREATE TABLE IF NOT EXISTS production_database_migrated (
    name       TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    at         INTEGER NOT NULL,
    PRIMARY KEY (name, commit_sha)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_production_database_migrations_open
    ON production_database_migrations(name) WHERE finished_at IS NULL;
  CREATE TABLE IF NOT EXISTS production_database_notices (
    source_key TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sent_at    INTEGER
  );
`;
