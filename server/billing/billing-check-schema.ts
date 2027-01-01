/**
 * `billing_site_checks`: what the last look at the pricing page of a live app (`live`) and
 * at the checkout of a test environment (`sandbox`) saw, and the card each filed
 * (`billing-check-store.ts`). `version_at` is when that deployment or environment was made.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
export const BILLING_CHECK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS billing_site_checks (
    project_id    TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('live', 'sandbox')),
    deployment_id TEXT NOT NULL,
    version       TEXT NOT NULL,
    version_at    INTEGER NOT NULL,
    checked_at    INTEGER NOT NULL,
    faults        TEXT NOT NULL CHECK (json_valid(faults)),
    unknown       TEXT NOT NULL CHECK (json_valid(unknown)),
    card_id       TEXT,
    card_faults   TEXT,
    card_body     TEXT,
    PRIMARY KEY (project_id, kind)
  );
`;
