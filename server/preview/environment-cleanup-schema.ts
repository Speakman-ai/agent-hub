/**
 * Tables in orgs.db behind environment cleanup. Leaf module so `orgs.ts` can
 * apply it.
 *
 * `environment_cleanups` holds what the sweep did recently, one row per
 * resource: `removed`, `failed` (still there, retried on the next sweep), or
 * `kept` (looks like an environment but carries no owner, so it is left alone).
 */
export const ENVIRONMENT_CLEANUP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hub_instance (
    key TEXT PRIMARY KEY CHECK(key = 'hub'),
    id  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS environment_cleanups (
    kind     TEXT NOT NULL CHECK(kind IN ('local','runner_job')),
    ref      TEXT NOT NULL,
    org_id   TEXT,
    outcome  TEXT NOT NULL CHECK(outcome IN ('removed','failed','kept')),
    reason   TEXT NOT NULL,
    detail   TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at  INTEGER NOT NULL,
    PRIMARY KEY (kind, ref)
  );
  CREATE INDEX IF NOT EXISTS idx_environment_cleanups_last ON environment_cleanups(last_at);
`;
