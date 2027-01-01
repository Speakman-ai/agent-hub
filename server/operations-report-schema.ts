/**
 * `operations_reports`: the reports of self-running projects as they were made
 * (`operations-report.ts`). `content` never changes. One per project and period end.
 *
 *   - `facts`: the sentences the summary may be made of (`operations-report-summary.ts`).
 *   - `summary_state` `writing` and `email_state` `sending` are set before the call. Found
 *     by a later look, the Hub stopped in between, and the call is not repeated.
 *   - `settled_users`: who has the inbox item. `told_at`: nobody is left to tell.
 *
 * `operations_report_settings`: when a project's reports go out. `covered_to` is the end of
 * the latest period a report was made for, or that needs none. A period that should have
 * been sent before `changed_at` waits for the next one.
 *
 * Times are epoch ms. Leaf module (no imports) so `db.ts` can apply it.
 */
export const OPERATIONS_REPORT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS operations_report_settings (
    project_id TEXT PRIMARY KEY,
    every      TEXT NOT NULL CHECK (every IN ('day','week','month')),
    weekday    INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    hour       INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23),
    covered_to INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS operations_reports (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    period_start   INTEGER NOT NULL,
    period_end     INTEGER NOT NULL,
    created_at     INTEGER NOT NULL,
    headline       TEXT NOT NULL,
    content        TEXT NOT NULL CHECK (json_valid(content)),
    facts          TEXT NOT NULL CHECK (json_valid(facts)),
    summary        TEXT,
    summary_state  TEXT NOT NULL DEFAULT 'pending'
                   CHECK (summary_state IN ('pending','writing','written','held','failed')),
    settled_users  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(settled_users)),
    told_at        INTEGER,
    email_state    TEXT NOT NULL DEFAULT 'pending'
                   CHECK (email_state IN ('pending','sending','sent','not_configured',
                                          'no_address','failed','unknown','skipped')),
    email_tries    INTEGER NOT NULL DEFAULT 0,
    email_retry_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (project_id, period_end)
  );
`;
