/**
 * Plans and prices of self-running projects, in orgs.db beside their Stripe accounts.
 * Leaf module so `orgs.ts` can apply it.
 *
 * `billing_plans` holds only what Stripe confirmed (or needs no Stripe, as a free plan): a
 * change that waits, is pending or failed is a row of `billing_plan_changes` and nothing
 * else. Plans and ended changes are never deleted while the project exists, since the
 * evidence log reads them.
 *
 * `billing_plan_refs`: what stands for a plan in one Stripe account. `product_has` is the
 * name and tax code Stripe was last known to have, null while that is not certain.
 * `product_writes` counts the writes of it and is part of their idempotency keys: one key
 * used twice would get the first answer again and change nothing.
 *
 * `billing_plan_prices`: every price ever made for a plan, so that a subscription to an old
 * one still leads to its plan. `current` is 0 once another took its place, `retired_at` is
 * set once it is archived in Stripe.
 *
 * `billing_price_writes`: prices that were asked for and may or may not exist in Stripe,
 * which is read before they are written again. `tag` names the mode, the account and the
 * change; one that is a change alone can be about any account. `round` is part of the
 * idempotency key and goes up after Stripe stored a server error under the last one.
 *
 * `billing_plan_changes`: `live_at` is when a running app was first seen with the change,
 * `superseded_at` when one was seen that got a later change instead. `account_id` is the
 * account that confirmed it, or whose subscribers a `move_subscribers` is about, and null
 * when Stripe had no part in it. `asked_about` is what the person was shown for such a move:
 * how many pay which earlier price.
 *
 * `billing_app_catalogs`: the list each production instance was started with.
 * `billing_catalog_deploys`: the list a deploy was asked for, once each.
 */
export const PLAN_CATALOG_SCHEMA = `
  CREATE TABLE IF NOT EXISTS billing_plans (
    id               TEXT PRIMARY KEY,
    org_id           TEXT NOT NULL,
    project_id       TEXT NOT NULL,
    key              TEXT NOT NULL,
    plan_values      TEXT NOT NULL CHECK(json_valid(plan_values)),
    last_change_id   TEXT NOT NULL,
    price_changed_at INTEGER,
    created_at       INTEGER NOT NULL,
    archived_at      INTEGER,
    retired_at       INTEGER,
    UNIQUE (org_id, project_id, key)
  );
  CREATE TABLE IF NOT EXISTS billing_plan_refs (
    plan_id     TEXT NOT NULL,
    mode        TEXT NOT NULL CHECK(mode IN ('live','sandbox')),
    account_id  TEXT NOT NULL,
    product_id  TEXT,
    product_has TEXT,
    product_writes INTEGER NOT NULL DEFAULT 0,
    problem     TEXT,
    retry_at    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (plan_id, mode, account_id)
  );
  CREATE TABLE IF NOT EXISTS billing_plan_prices (
    price_id    TEXT NOT NULL,
    mode        TEXT NOT NULL CHECK(mode IN ('live','sandbox')),
    account_id  TEXT NOT NULL,
    plan_id     TEXT NOT NULL,
    amount      INTEGER NOT NULL,
    currency    TEXT NOT NULL,
    billing     TEXT NOT NULL,
    current     INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    retired_at  INTEGER,
    subscribers INTEGER,
    counted_at  INTEGER,
    PRIMARY KEY (mode, price_id)
  );
  CREATE INDEX IF NOT EXISTS idx_billing_plan_prices_plan ON billing_plan_prices(plan_id);
  CREATE TABLE IF NOT EXISTS billing_price_writes (
    tag        TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL,
    round      INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS billing_plan_changes (
    id              TEXT PRIMARY KEY,
    org_id          TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    plan_id         TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK(kind IN
                      ('create','price','details','limits','archive','move_subscribers')),
    before_values   TEXT,
    after_values    TEXT NOT NULL,
    reason          TEXT,
    by_kind         TEXT NOT NULL CHECK(by_kind IN ('person','product_owner','agent')),
    by_user         TEXT,
    by_name         TEXT NOT NULL,
    allowed_by      TEXT,
    state           TEXT NOT NULL CHECK(state IN
                      ('waiting','pending','allowed','applied','denied','failed','withdrawn')),
    detail          TEXT,
    retry_at        INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    ended_at        INTEGER,
    live_at         INTEGER,
    superseded_at   INTEGER,
    account_id      TEXT,
    asked_about     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_billing_plan_changes_project
    ON billing_plan_changes(org_id, project_id, created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_plan_changes_open
    ON billing_plan_changes(plan_id) WHERE state IN ('waiting','pending','allowed');
  CREATE TABLE IF NOT EXISTS billing_app_catalogs (
    instance_id TEXT PRIMARY KEY,
    org_id      TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    catalog     TEXT NOT NULL,
    given_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS billing_catalog_deploys (
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    catalog    TEXT NOT NULL,
    asked_at   INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id)
  );
`;
