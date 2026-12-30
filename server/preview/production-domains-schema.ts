/**
 * Where production apps are reached, in orgs.db beside the apps: one edge serves
 * every organization, and a hostname belongs to one project of all of them. Leaf
 * module so `orgs.ts` can apply it.
 *
 * `production_domains` has at most two rows per project: the domain that is live, and
 * one that is to take its place or did not work out. `production_domain_names` holds
 * the hostnames of a domain: its own, and the `www` or bare name that redirects to it.
 * `claimed` is 0 once a domain is no longer served, so another project can take it.
 *
 * `production_domain_records` are DNS records other parts of the Hub want on the
 * domain (`setDomainRecords`). Those for the address itself are worked out.
 */
export const PRODUCTION_DOMAINS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS production_addresses (
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    label      TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS production_domains (
    id            TEXT PRIMARY KEY,
    org_id        TEXT NOT NULL,
    project_id    TEXT NOT NULL,
    hostname      TEXT NOT NULL,
    state         TEXT NOT NULL CHECK(state IN ('checking','issuing','live','gave_up','moved_away')),
    detail        TEXT,
    since         INTEGER NOT NULL,
    checked_at    INTEGER,
    next_check_at INTEGER NOT NULL,
    wrong_since   INTEGER,
    live_since    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_production_domains_project
    ON production_domains(org_id, project_id);
  CREATE TABLE IF NOT EXISTS production_domain_names (
    domain_id TEXT NOT NULL,
    hostname  TEXT NOT NULL,
    redirects INTEGER NOT NULL,
    claimed   INTEGER NOT NULL DEFAULT 1,
    ok        INTEGER NOT NULL DEFAULT 0,
    detail    TEXT,
    PRIMARY KEY (domain_id, hostname)
  );
  CREATE INDEX IF NOT EXISTS idx_production_domain_names_claimed
    ON production_domain_names(hostname) WHERE claimed = 1;
  CREATE TABLE IF NOT EXISTS production_domain_records (
    domain_id TEXT NOT NULL,
    source    TEXT NOT NULL,
    type      TEXT NOT NULL CHECK(type IN ('A','AAAA','CNAME','TXT','MX')),
    name      TEXT NOT NULL,
    value     TEXT NOT NULL,
    purpose   TEXT NOT NULL,
    ok        INTEGER NOT NULL DEFAULT 0,
    detail    TEXT,
    PRIMARY KEY (domain_id, source, type, name, value)
  );
  CREATE TABLE IF NOT EXISTS production_domain_requests (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    action     TEXT NOT NULL CHECK(action IN ('set','remove')),
    hostname   TEXT NOT NULL,
    asked_by   TEXT NOT NULL,
    state      TEXT NOT NULL CHECK(state IN ('waiting','done','denied','failed')),
    detail     TEXT,
    created_at INTEGER NOT NULL,
    ended_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_production_domain_requests_project
    ON production_domain_requests(org_id, project_id, created_at);
  CREATE TABLE IF NOT EXISTS production_edge_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;
