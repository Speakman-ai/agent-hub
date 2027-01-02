/**
 * Stripe accounts of self-running projects, in orgs.db: two projects can share an account
 * across organizations, and the daily check goes through all of them. Leaf module so
 * `orgs.ts` can apply it.
 *
 * `stripe_connections` has one row per project and mode. `id` is new with every change of
 * the keys, so that a check that was under way cannot write about keys that are gone.
 * `state` and `problems` are from the last check that gave an answer, `check_*` from the
 * last try. `notified` lists the faults the owner was told about and that still stand.
 * `refusals` lists what the running app reported Stripe to refuse (`stripe-refusals.ts`).
 * `writes_confirmed` lists the permissions a real write went through with, for these keys.
 *
 * `stripe_app_keys` has a hash of the app key each production instance was started with,
 * since a running app keeps the one it has when a person enters another.
 *
 * `stripe_account_history` says which account was connected when
 * (`stripe-account-history.ts`). Ids are never used again, also not for a later project.
 */
export const STRIPE_CONNECTION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS stripe_connections (
    org_id            TEXT NOT NULL,
    project_id        TEXT NOT NULL,
    mode              TEXT NOT NULL CHECK(mode IN ('live','sandbox')),
    id                TEXT NOT NULL UNIQUE,
    account_id        TEXT NOT NULL,
    account_from      TEXT NOT NULL CHECK(account_from IN ('stripe','person')),
    hub_key           TEXT NOT NULL,
    app_key           TEXT NOT NULL,
    hub_key_last4     TEXT NOT NULL,
    app_key_last4     TEXT NOT NULL,
    webhook_secret    TEXT,
    managed_expected  INTEGER NOT NULL,
    managed_state     TEXT NOT NULL CHECK(managed_state IN ('active','off','unknown')),
    managed_from      TEXT CHECK(managed_from IN ('stripe','person')),
    managed_at        INTEGER,
    state             TEXT NOT NULL CHECK(state IN ('working','broken')),
    problems          TEXT NOT NULL DEFAULT '[]',
    check_result      TEXT NOT NULL CHECK(check_result IN ('working','broken','unknown')),
    check_detail      TEXT,
    checked_at        INTEGER NOT NULL,
    next_check_at     INTEGER NOT NULL,
    notified          TEXT NOT NULL DEFAULT '[]',
    writes_confirmed  TEXT NOT NULL DEFAULT '[]',
    refusals          TEXT NOT NULL DEFAULT '[]',
    connected_by      TEXT,
    connected_at      INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id, mode)
  );
  CREATE INDEX IF NOT EXISTS idx_stripe_connections_account
    ON stripe_connections(mode, account_id);
  CREATE TABLE IF NOT EXISTS stripe_connection_requests (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    mode       TEXT NOT NULL CHECK(mode IN ('live','sandbox')),
    action     TEXT NOT NULL CHECK(action IN ('connect','replace','disconnect')),
    asked_by   TEXT NOT NULL,
    state      TEXT NOT NULL CHECK(state IN ('waiting','allowed','done','denied','failed')),
    detail     TEXT,
    created_at INTEGER NOT NULL,
    ended_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_stripe_connection_requests_project
    ON stripe_connection_requests(org_id, project_id, created_at);
  CREATE TABLE IF NOT EXISTS stripe_connection_notices (
    source_key TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sent_at    INTEGER
  );
  CREATE TABLE IF NOT EXISTS stripe_app_keys (
    instance_id TEXT PRIMARY KEY,
    org_id      TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    key_hash    TEXT NOT NULL,
    given_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stripe_account_history (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id          TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    mode            TEXT NOT NULL CHECK(mode IN ('live','sandbox')),
    account_id      TEXT NOT NULL,
    connected_at    INTEGER NOT NULL,
    disconnected_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_stripe_account_history_project
    ON stripe_account_history(org_id, project_id, mode, id);
`;

/**
 * Begins the history of connections it does not know: those from before it was kept, or
 * made while an earlier version of the Hub ran. They begin when their present keys were
 * entered, since nothing says which account the keys before were of.
 */
export const STRIPE_ACCOUNT_HISTORY_BACKFILL = `
  UPDATE stripe_account_history AS h
     SET disconnected_at = COALESCE(
           (SELECT c.connected_at FROM stripe_connections c WHERE c.org_id = h.org_id
               AND c.project_id = h.project_id AND c.mode = h.mode), unixepoch() * 1000)
   WHERE h.disconnected_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM stripe_connections c WHERE c.org_id = h.org_id
            AND c.project_id = h.project_id AND c.mode = h.mode AND c.account_id = h.account_id);
  INSERT INTO stripe_account_history (org_id, project_id, mode, account_id, connected_at)
  SELECT c.org_id, c.project_id, c.mode, c.account_id, c.connected_at FROM stripe_connections c
   WHERE NOT EXISTS (
         SELECT 1 FROM stripe_account_history h WHERE h.org_id = c.org_id
            AND h.project_id = c.project_id AND h.mode = c.mode AND h.disconnected_at IS NULL);
`;
