/**
 * What the Hub keeps of a production app over time, in orgs.db beside its instances.
 * Leaf module so `orgs.ts` can apply it.
 *
 * `production_minutes` has at most one row per app and minute, for seven days
 * (`production-health-history.ts`). `up` is 0 when the app was seen down at any moment of
 * that minute, and null when nothing says whether it was up, which counts neither way. The figures are of all its containers together, null when no host sent any.
 */
export const PRODUCTION_HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS production_minutes (
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    minute     INTEGER NOT NULL,
    up         INTEGER,
    restarts   INTEGER NOT NULL DEFAULT 0,
    cpus       REAL,
    memory_mib REAL,
    disk_mib   REAL,
    PRIMARY KEY (org_id, project_id, minute)
  ) WITHOUT ROWID;
`;
