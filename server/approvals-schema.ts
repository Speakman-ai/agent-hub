/**
 * Approval DDL, kept apart from `approvals-store.ts` so `orgs.ts` can apply
 * it without importing the store (which imports `orgs.ts`).
 *
 * approval_requests: one row per agent request to perform an irreversible
 * action. Times are epoch milliseconds so the 24h expiry compares exactly.
 *   - status: pending | allowed | denied | cancelled
 *   - resolution: allow_once | always_allow | auto_allowed | allow_session |
 *     session_allowed | deny | timeout | aborted (null while pending)
 *   - profile_id / domain: what an always-allow rule would be keyed on. Both
 *     null when the request has no site (then no rule can be saved).
 *
 * approval_rules: remembered answers scoped to (browser profile, domain,
 * action). `effect = 'require'` always asks, even when an allow rule matches.
 *
 * command_approval_rules: Always allow answers to "Ask before commands" tool
 * approvals, scoped to (user, project, tool, rule key). A request carries
 * `command_tool` / `command_key` (see `migrateApprovalsSchema`) when it came
 * from that hook; a null key means the call cannot be remembered.
 * `consumed_at` is set when a server-side gate spends an Allow once answer
 * (see `session-level-approval.ts`).
 *
 * `ask_kind` is set on a request raised because the project's always-ask list
 * names that kind of action (`always-ask.ts`). With `waiting_type` and
 * `waiting_ref` as well, no turn is parked on it: they name the work that waits,
 * the row outlives a restart, and `told_at` is set once nothing is left to do
 * about the answer. `org_id` is the organization a request of a project with the
 * self-running option was raised in: its database holds the session and the work,
 * and only there is the request seen, answered and told.
 * `tell_failures` counts failed tries to tell the work. Once they ran out and
 * the work was ended instead, `undelivered` says how it ended, and `told_at` waits
 * for the notice about it. An approval no stored work waited for can have it too.
 * `stuck_told_at` is set once a person heard that the work cannot be ended.
 */
export const APPROVALS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS approval_requests (
    id           TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    user_id      TEXT,
    agent_id     TEXT NOT NULL,
    project_id   TEXT,
    profile_id   TEXT,
    action       TEXT NOT NULL,
    target       TEXT NOT NULL,
    domain       TEXT,
    details      TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'allowed', 'denied', 'cancelled')),
    resolution   TEXT,
    rule_id      TEXT,
    resolved_by  TEXT,
    requested_at INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    resolved_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_approval_requests_user_status
    ON approval_requests(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_approval_requests_session
    ON approval_requests(session_id);

  CREATE TABLE IF NOT EXISTS approval_rules (
    id                TEXT PRIMARY KEY,
    profile_id        TEXT NOT NULL REFERENCES browser_profiles(id) ON DELETE CASCADE,
    user_id           TEXT NOT NULL,
    domain            TEXT NOT NULL,
    action            TEXT NOT NULL,
    effect            TEXT NOT NULL DEFAULT 'allow' CHECK (effect IN ('allow', 'require')),
    source_request_id TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (profile_id, domain, action, effect)
  );
  CREATE INDEX IF NOT EXISTS idx_approval_rules_user ON approval_rules(user_id);

  CREATE TABLE IF NOT EXISTS command_approval_rules (
    id                TEXT PRIMARY KEY,
    user_id           TEXT NOT NULL,
    project_id        TEXT NOT NULL,
    tool              TEXT NOT NULL,
    rule_key          TEXT NOT NULL,
    source_request_id TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, project_id, tool, rule_key)
  );
  CREATE INDEX IF NOT EXISTS idx_command_approval_rules_user ON command_approval_rules(user_id);
`;

interface ColumnInfo {
  name: string;
}

/** Columns added after `approval_requests` first shipped. */
export function migrateApprovalsSchema(db: {
  prepare(sql: string): { all(): unknown[] };
  exec(sql: string): unknown;
}): void {
  const have = new Set(
    (db.prepare('PRAGMA table_info(approval_requests)').all() as ColumnInfo[]).map((c) => c.name),
  );
  for (const col of ['command_tool', 'command_key']) {
    if (!have.has(col)) db.exec(`ALTER TABLE approval_requests ADD COLUMN ${col} TEXT`);
  }
  for (const col of ['ask_kind', 'waiting_type', 'waiting_ref', 'org_id']) {
    if (!have.has(col)) db.exec(`ALTER TABLE approval_requests ADD COLUMN ${col} TEXT`);
  }
  if (!have.has('told_at')) {
    db.exec('ALTER TABLE approval_requests ADD COLUMN told_at INTEGER');
  }
  if (!have.has('tell_failures')) {
    db.exec('ALTER TABLE approval_requests ADD COLUMN tell_failures INTEGER NOT NULL DEFAULT 0');
  }
  if (!have.has('stuck_told_at')) {
    db.exec('ALTER TABLE approval_requests ADD COLUMN stuck_told_at INTEGER');
  }
  if (!have.has('undelivered')) {
    db.exec('ALTER TABLE approval_requests ADD COLUMN undelivered TEXT');
  }
  // Set when a server gate spends an Allow once answer, so it covers one action.
  if (!have.has('consumed_at')) {
    db.exec('ALTER TABLE approval_requests ADD COLUMN consumed_at INTEGER');
  }
}
