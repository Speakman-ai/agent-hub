/**
 * What the Hub keeps of the income of self-running projects, in orgs.db beside the
 * connections. Leaf module so `orgs.ts` can apply it.
 *
 * Rows are Stripe's objects by their ids, per project and Stripe account, so reading the
 * same object again changes its row and never adds one. Only ids, amounts, dates, statuses
 * and prices are stored: nothing that names a buyer.
 *
 *   revenue_sync             how far an account was read, and how the last try went
 *   revenue_ledger           balance transactions, which every money figure is summed from
 *   revenue_subscriptions    each subscription as it was last read
 *   revenue_trials           each trial that is over, and whether the subscription went on
 *   revenue_snapshots        what the running subscriptions came to, by UTC day: Stripe does
 *                            not say what they were on an earlier day
 *   revenue_refunds          \
 *   revenue_disputes          > records to look at one by one, not to sum
 *   revenue_failed_renewals  /
 *
 * Amounts are integers in the smallest unit of the currency. Times are epoch ms.
 */
const KEY = `
    org_id      TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    account_id  TEXT NOT NULL`;

export const REVENUE_TABLES = [
  ...['revenue_sync', 'revenue_ledger', 'revenue_subscriptions', 'revenue_snapshots'],
  ...['revenue_trials', 'revenue_refunds', 'revenue_disputes', 'revenue_failed_renewals'],
] as const;

export const REVENUE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS revenue_sync (${KEY},
    connection_id  TEXT NOT NULL,
    -- The first day whose payments are read.
    read_from      INTEGER NOT NULL,
    -- The ledger is stored up to here, where a round that was cut short goes on.
    ledger_until   INTEGER NOT NULL,
    -- When the last round that read everything began. Null before the first one.
    read_until     INTEGER,
    -- Unused. Which account was connected when is in stripe_account_history.
    since          INTEGER NOT NULL,
    currencies     TEXT NOT NULL DEFAULT '[]',
    failures       INTEGER NOT NULL DEFAULT 0,
    problem        TEXT,
    next_at        INTEGER NOT NULL,
    -- Refunds and disputes are as the ledger has them up to here (revenue-sync.ts). Null
    -- when that is not known, and then all of them are read again.
    records_until  INTEGER,
    PRIMARY KEY (org_id, project_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS revenue_ledger (${KEY},
    id          TEXT NOT NULL,
    kind        TEXT NOT NULL,
    type        TEXT NOT NULL,
    source_id   TEXT,
    currency    TEXT NOT NULL,
    amount      INTEGER NOT NULL,
    -- All that Stripe kept, the tax included.
    fee         INTEGER NOT NULL,
    tax         INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id, account_id, id)
  );
  CREATE INDEX IF NOT EXISTS idx_revenue_ledger_time
    ON revenue_ledger(org_id, project_id, account_id, created_at);
  CREATE TABLE IF NOT EXISTS revenue_subscriptions (${KEY},
    id              TEXT NOT NULL,
    customer_id     TEXT NOT NULL,
    status          TEXT NOT NULL,
    currency        TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    trial_end       INTEGER,
    period_start    INTEGER,
    -- It is to end, by a cancellation that was made already.
    ends_at         INTEGER,
    ended_at        INTEGER,
    cancel_reason   TEXT,
    collecting      INTEGER NOT NULL,
    discounted      INTEGER NOT NULL,
    tax_inclusive   INTEGER NOT NULL,
    latest_invoice  TEXT,
    -- [{ priceId, interval, intervalCount, amount, quantity }]
    items           TEXT NOT NULL,
    -- Per month, in fractions of the smallest unit. Null when its price is no fixed amount.
    monthly         REAL,
    PRIMARY KEY (org_id, project_id, account_id, id)
  );
  CREATE TABLE IF NOT EXISTS revenue_trials (${KEY},
    -- The subscription and the end of the trial: it can get another trial later, and
    -- Stripe then shows that one only.
    id               TEXT NOT NULL,
    ended_at         INTEGER NOT NULL,
    -- A period after the trial began. Not that anything was paid.
    went_on          INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id, account_id, id)
  );
  CREATE TABLE IF NOT EXISTS revenue_snapshots (${KEY},
    day      TEXT NOT NULL,
    at       INTEGER NOT NULL,
    figures  TEXT NOT NULL,
    PRIMARY KEY (org_id, project_id, account_id, day)
  );
  CREATE TABLE IF NOT EXISTS revenue_refunds (${KEY},
    id          TEXT NOT NULL,
    charge_id   TEXT,
    amount      INTEGER NOT NULL,
    currency    TEXT NOT NULL,
    status      TEXT NOT NULL,
    reason      TEXT,
    created_at  INTEGER NOT NULL,
    customer_id TEXT,
    paid_at     INTEGER,
    PRIMARY KEY (org_id, project_id, account_id, id)
  );
  CREATE TABLE IF NOT EXISTS revenue_disputes (${KEY},
    id          TEXT NOT NULL,
    charge_id   TEXT,
    amount      INTEGER NOT NULL,
    currency    TEXT NOT NULL,
    status      TEXT NOT NULL,
    reason      TEXT,
    due_by      INTEGER,
    created_at  INTEGER NOT NULL,
    customer_id TEXT,
    paid_at     INTEGER,
    PRIMARY KEY (org_id, project_id, account_id, id)
  );
  CREATE TABLE IF NOT EXISTS revenue_failed_renewals (${KEY},
    -- The invoice that was not paid, or the subscription and its period without one.
    id               TEXT NOT NULL,
    subscription_id  TEXT NOT NULL,
    -- When the period it was for began, and when the Hub saw that it was not paid.
    due_at           INTEGER,
    seen_at          INTEGER NOT NULL,
    state            TEXT NOT NULL CHECK(state IN ('open','recovered','ended')),
    settled_at       INTEGER,
    PRIMARY KEY (org_id, project_id, account_id, id)
  );
`;
