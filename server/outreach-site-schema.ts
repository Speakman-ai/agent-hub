/**
 * `outreach_site_checks`: what the last check of a self-running project's live site saw of
 * the outreach baseline, and the card it filed (`outreach-site-store.ts`).
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
export const OUTREACH_SITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS outreach_site_checks (
    project_id    TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    checked_at    INTEGER NOT NULL,
    faults        TEXT NOT NULL CHECK (json_valid(faults)),
    unknown       TEXT NOT NULL CHECK (json_valid(unknown)),
    card_id       TEXT,
    card_faults   TEXT,
    card_body     TEXT
  );
`;
