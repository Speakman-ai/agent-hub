/**
 * Email of production apps, in orgs.db beside the apps: one relay serves every
 * organization. Leaf module so `orgs.ts` can apply it.
 *
 * `production_mail_senders` has a row per app that may send. Its token opens the relay
 * for that app, and nothing else; `token_hash` is what the relay gets. What the relay
 * last said of the app is beside it.
 *
 * `production_mail_messages` is the record of every mail: kind, recipient, result and
 * times. No subject and no text. `production_mail_announcements` has the text only
 * until the announcement ended, because a person has to read it. `relay_open` is 1
 * while the relay holds it. `allowed_by` and `allowed_for` say whose word lets it go out,
 * `authority` which module answers for that, and `told_at` when the relay last got that word.
 *
 * `mail_sink_*` is what pull request and QA environments would have sent. Only there
 * bodies are kept, for a week, so that QA can follow a sign-in link.
 */
export const PRODUCTION_EMAIL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS production_mail_senders (
    org_id              TEXT NOT NULL,
    project_id          TEXT NOT NULL,
    name                TEXT NOT NULL,
    token_ciphertext    TEXT NOT NULL,
    token_hash          TEXT NOT NULL UNIQUE,
    count_from          INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    subscribers         INTEGER,
    today               TEXT,
    today_transactional INTEGER NOT NULL DEFAULT 0,
    today_announcements INTEGER NOT NULL DEFAULT 0,
    stop_reason         TEXT,
    stop_at             INTEGER,
    domain              TEXT,
    domain_verified     INTEGER NOT NULL DEFAULT 0,
    domain_problem      TEXT,
    PRIMARY KEY (org_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS production_mail_messages (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind       TEXT NOT NULL,
    recipient  TEXT NOT NULL,
    state      TEXT NOT NULL,
    detail     TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_production_mail_messages_project
    ON production_mail_messages(org_id, project_id, created_at);
  CREATE TABLE IF NOT EXISTS production_mail_announcements (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    subject    TEXT NOT NULL,
    text       TEXT NOT NULL,
    recipients INTEGER,
    sent       INTEGER NOT NULL DEFAULT 0,
    asked_by   TEXT NOT NULL,
    state      TEXT NOT NULL,
    detail     TEXT,
    relay_open INTEGER NOT NULL DEFAULT 0,
    asked      INTEGER NOT NULL DEFAULT 0,
    allowed_by TEXT,
    allowed_for TEXT,
    authority  TEXT,
    told_at    INTEGER,
    created_at INTEGER NOT NULL,
    ended_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_production_mail_announcements_project
    ON production_mail_announcements(org_id, project_id, created_at);
  CREATE TABLE IF NOT EXISTS production_mail_notices (
    source_key TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    project_id TEXT NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sent_at    INTEGER
  );
  CREATE TABLE IF NOT EXISTS production_mail_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mail_sink_environments (
    token_hash  TEXT PRIMARY KEY,
    org_id      TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    environment TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mail_sink_subscribers (
    token_hash TEXT NOT NULL,
    email      TEXT NOT NULL,
    PRIMARY KEY (token_hash, email)
  );
  CREATE TABLE IF NOT EXISTS mail_sink_messages (
    id          TEXT PRIMARY KEY,
    org_id      TEXT NOT NULL,
    project_id  TEXT NOT NULL,
    environment TEXT NOT NULL,
    kind        TEXT NOT NULL,
    recipient   TEXT NOT NULL,
    subject     TEXT NOT NULL,
    text        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mail_sink_messages_project
    ON mail_sink_messages(org_id, project_id, created_at);
`;
