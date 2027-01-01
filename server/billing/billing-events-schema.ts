/**
 * What the Hub did about the billing events of a self-running project, in the database of
 * its organization beside its board. The events themselves are the records of
 * `revenue-schema.ts` in orgs.db. Leaf module so `db.ts` can apply it.
 *
 *   billing_disputes_noted  disputes the owner was told of, or that need no notice
 *   billing_rate_signals    a rate that is above its level, until it was seen not to be
 *   billing_rate_levels     levels a person set. Without a row the defaults count
 */
export const BILLING_EVENT_TABLES = [
  ...['billing_disputes_noted', 'billing_rate_signals', 'billing_rate_levels'],
] as const;

export const BILLING_EVENTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS billing_disputes_noted (
    project_id  TEXT NOT NULL,
    dispute_id  TEXT NOT NULL,
    PRIMARY KEY (project_id, dispute_id)
  );
  CREATE TABLE IF NOT EXISTS billing_rate_signals (
    project_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    -- Whose payments it is about. It says nothing about an account that took its place.
    account_id  TEXT NOT NULL,
    since       INTEGER NOT NULL,
    -- The one card of this crossing. A person who closes it does not get another.
    card_id     TEXT,
    PRIMARY KEY (project_id, kind)
  );
  CREATE TABLE IF NOT EXISTS billing_rate_levels (
    project_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    percent     REAL NOT NULL,
    PRIMARY KEY (project_id, kind)
  );
`;
