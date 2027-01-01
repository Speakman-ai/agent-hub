/**
 * Visits of production apps by source, in orgs.db beside the apps: one edge counts for
 * every organization. Leaf module so `orgs.ts` can apply it.
 *
 * Only counts per UTC day. No row stands for a visitor or a visit, and no column may be
 * added that does. `name` is a host or a campaign, `page` the first part of a path.
 * `sign_ups` is null when some of the row's visits came while the app had no sign-up page
 * that can be counted.
 *
 * `visit_batches` are the reports of the edge that were counted, so that one that is sent
 * twice counts once. `visit_apps` has what the edge needs to know of an app, and since
 * when it was visited.
 */
export const PROJECT_ACQUISITION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS visit_counts (
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    day        TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK(kind IN ('referrer','campaign','direct','other')),
    name       TEXT NOT NULL,
    visits     INTEGER NOT NULL,
    sign_ups   INTEGER,
    PRIMARY KEY (org_id, project_id, day, kind, name)
  );
  CREATE INDEX IF NOT EXISTS idx_visit_counts_day ON visit_counts(day);
  CREATE TABLE IF NOT EXISTS visit_landings (
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    day        TEXT NOT NULL,
    page       TEXT NOT NULL,
    visits     INTEGER NOT NULL,
    PRIMARY KEY (org_id, project_id, day, page)
  );
  CREATE INDEX IF NOT EXISTS idx_visit_landings_day ON visit_landings(day);
  CREATE TABLE IF NOT EXISTS visit_batches (
    id          TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS visit_apps (
    org_id          TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    sign_up_path    TEXT,
    sign_up_problem TEXT,
    counted_until   INTEGER,
    PRIMARY KEY (org_id, project_id)
  );
`;
