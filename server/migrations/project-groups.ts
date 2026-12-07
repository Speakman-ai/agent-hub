/**
 * Schema for per-user project group labels used by the project switcher.
 * Kept free of `db.js` imports so `initDb` can call it without an import cycle.
 *
 * Projects live in `projects.json`, not a table, so there is no foreign key:
 * `deleteProjectScopedRows` removes a deleted project's rows.
 */
import type BetterSqlite3 from 'better-sqlite3';

export const PROJECT_GROUPS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS project_group_labels (
    user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    label TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, project_id)
  );
  CREATE INDEX IF NOT EXISTS idx_project_group_labels_project
    ON project_group_labels(project_id);
  CREATE TABLE IF NOT EXISTS project_group_label_order (
    user_id TEXT NOT NULL,
    label TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (user_id, label)
  );
`;

export function ensureProjectGroupsSchema(db: BetterSqlite3.Database): void {
  db.exec(PROJECT_GROUPS_SCHEMA);
}
