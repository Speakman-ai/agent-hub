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
`;
