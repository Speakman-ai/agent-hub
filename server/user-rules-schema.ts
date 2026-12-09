/**
 * Personal rules DDL, applied by `initOrgsDb`. Kept apart from
 * `user-rules.ts` so `orgs.ts` can apply it without importing the store
 * (which imports `orgs.ts` for `getOrgsDb`).
 *
 * One row per personal rule. `project_id` NULL means every project of the
 * user; otherwise it is the Server-scoped project id (see
 * `desktop/server-profile-scope.ts`), so the same project id on two Servers
 * of one desktop install never shares rules. `globs_json` is a JSON array of
 * strings. Names are unique per (user, project); SQLite treats NULLs as
 * distinct in a plain UNIQUE, hence the IFNULL expression index.
 */
export const USER_RULES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS user_rules (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id   TEXT,
    name         TEXT NOT NULL,
    description  TEXT,
    globs_json   TEXT NOT NULL DEFAULT '[]',
    always_apply INTEGER NOT NULL DEFAULT 0,
    body         TEXT NOT NULL DEFAULT '',
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_user_rules_owner_project_name
    ON user_rules(user_id, IFNULL(project_id, ''), name);
`;
