/**
 * What is known about the logins of Finalize QA's test accounts (qa-logins.ts),
 * and what people were told about them (qa-health-alerts.ts). Per org.
 *
 * `qa_sign_ins`: what a QA run reported about each account it tried, one row per
 * account. `retry` is a report of a broken login that has to be tried again
 * before it counts. `seen_id` is the newest browser record the report looked
 * at, so the next one is judged by what came after it. `credentials` is what was
 * signed in with, as in `qa_run_credentials`.
 *
 * `qa_run_credentials`: per run and account, the username the agent was given,
 * the one it last typed, and both last typed as one fingerprint (qa-run-credentials.ts).
 *
 * `qa_account_logins`: the last known state per account, over all runs and
 * readiness checks. `refused_at` is NULL while the login works. It describes the
 * username and password in `credentials`; once those change it says nothing.
 *
 * `qa_health_alerts`: one row per problem admins were told about, open until
 * `resolved_at`. Problems found together share a `source_key`, which is one
 * notification. `settled_users` is a JSON array of the admins who need no other
 * try; `notified_at` is set once that is all of them.
 *
 * Times are epoch ms. Leaf module (types only) so `db.ts` can apply it.
 */
import type Database from 'better-sqlite3';

/**
 * Drop a `qa_run_credentials` without `given`, for `QA_LOGIN_SCHEMA` to create
 * again. The column cannot be added (NOT NULL, no default), and the rows only
 * matter while their run is going, which no run is when a database is opened.
 */
export function dropOutdatedQaRunCredentials(db: Database.Database): void {
  const columns = db.pragma('table_info(qa_run_credentials)') as { name: string }[];
  if (columns.length === 0 || columns.some((c) => c.name === 'given')) return;
  db.exec('DROP TABLE qa_run_credentials');
  console.log('[db] qa_run_credentials had no column "given" and is created again');
}

export const QA_LOGIN_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_sign_ins (
    run_id     TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    label      TEXT NOT NULL,
    result     TEXT NOT NULL CHECK (result IN ('signed_in','refused','broken','retry')),
    detail     TEXT NOT NULL DEFAULT '',
    seen_id    INTEGER NOT NULL DEFAULT 0,
    at         INTEGER NOT NULL,
    credentials TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (run_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS qa_run_credentials (
    run_id      TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL,
    given       TEXT NOT NULL,
    username    TEXT NOT NULL,
    credentials TEXT NOT NULL,
    PRIMARY KEY (run_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS qa_account_logins (
    project_id     TEXT NOT NULL,
    account_id     TEXT NOT NULL,
    credentials    TEXT NOT NULL,
    label          TEXT NOT NULL,
    signed_in_at   INTEGER,
    refused_at     INTEGER,
    refused_detail TEXT,
    refused_run_id TEXT,
    PRIMARY KEY (project_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS qa_health_alerts (
    key           TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    source_key    TEXT NOT NULL,
    raised_at     INTEGER NOT NULL,
    notified_at   INTEGER,
    resolved_at   INTEGER,
    settled_users TEXT NOT NULL DEFAULT '[]'
  );
`;
