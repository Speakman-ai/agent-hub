/**
 * Slack inbox: a user's own Slack accounts (one row per workspace), the
 * channels they chose to follow, and replies agents wrote for them. Separate
 * from the project Slack bots, which run on bot tokens.
 *
 * Draft status flow: pending → sending → sent, or pending/unconfirmed →
 * discarded. Slack has no idempotency key for posting, so an attempt whose
 * outcome is unknown becomes `unconfirmed` and is only ever sent again by an
 * explicit choice of the owner.
 */
export const SLACK_INBOX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS slack_connections (
    id               TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id          TEXT NOT NULL,
    team_name        TEXT NOT NULL,
    team_url         TEXT NOT NULL,
    slack_user_id    TEXT NOT NULL,
    slack_user_name  TEXT NOT NULL,
    token_enc        TEXT NOT NULL,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE(user_id, team_id)
  );

  CREATE TABLE IF NOT EXISTS slack_inbox_channels (
    connection_id  TEXT NOT NULL REFERENCES slack_connections(id) ON DELETE CASCADE,
    channel_id     TEXT NOT NULL,
    PRIMARY KEY (connection_id, channel_id)
  );

  CREATE TABLE IF NOT EXISTS slack_reply_drafts (
    id             TEXT PRIMARY KEY,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id  TEXT NOT NULL REFERENCES slack_connections(id) ON DELETE CASCADE,
    session_id     TEXT NOT NULL,
    channel_id     TEXT NOT NULL,
    channel_name   TEXT,
    thread_ts      TEXT,
    text           TEXT NOT NULL,
    -- Changes with the text or status; approve and discard name the one the user saw.
    revision       INTEGER NOT NULL DEFAULT 1,
    status         TEXT NOT NULL DEFAULT 'pending'
                     CHECK(status IN ('pending','sending','unconfirmed','sent','discarded')),
    error          TEXT,
    -- Boot id of the process sending it. Another boot's row was interrupted.
    attempt_owner  TEXT,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_slack_reply_drafts_user_status
    ON slack_reply_drafts(user_id, status);
`;
