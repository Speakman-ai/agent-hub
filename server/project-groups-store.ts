/**
 * Per-user group labels for the project switcher. Schema lives in
 * `migrations/project-groups.ts`. Every read and write is keyed by a user, so
 * one person's grouping never shows up in another's switcher.
 *
 * On the desktop app a project linked to a Hub still has a local project id,
 * and its label is stored here under that id: labels describe the person's
 * switcher, not the Hub project, so they are never sent to the Hub.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { getDb } from './db.js';

export const PROJECT_GROUP_LABEL_MAX = 60;

export interface ProjectGroups {
  /** Labels in the person's order. Only labels that some project carries. */
  labels: string[];
  /** Project id to label. Projects without a label are absent. */
  projects: Record<string, string>;
}

/** Trim and collapse inner whitespace; empty means "no label". */
export function normalizeProjectGroupLabel(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const label = raw.replace(/\s+/g, ' ').trim();
  return label ? label : null;
}

/**
 * The caller's labels, limited to `visibleProjectIds` when given so a label on
 * a project the caller lost access to (or one that no longer exists) is not
 * reported.
 */
export function listProjectGroups(
  userId: string,
  visibleProjectIds?: ReadonlySet<string>,
  db: BetterSqlite3.Database = getDb(),
): ProjectGroups {
  const rows = db
    .prepare('SELECT project_id, label FROM project_group_labels WHERE user_id = ?')
    .all(userId) as Array<{ project_id: string; label: string }>;
  const projects: Record<string, string> = {};
  for (const r of rows) {
    if (visibleProjectIds && !visibleProjectIds.has(r.project_id)) continue;
    projects[r.project_id] = r.label;
  }
  const used = new Set(Object.values(projects));
  const ordered = (
    db
      .prepare(
        'SELECT label FROM project_group_label_order WHERE user_id = ? ORDER BY position ASC',
      )
      .all(userId) as Array<{ label: string }>
  )
    .map((r) => r.label)
    .filter((l) => used.has(l));
  const seen = new Set(ordered);
  const rest = [...used].filter((l) => !seen.has(l)).sort((a, b) => a.localeCompare(b));
  return { labels: [...ordered, ...rest], projects };
}

function pruneOrder(db: BetterSqlite3.Database, userId: string): void {
  db.prepare(
    `DELETE FROM project_group_label_order
      WHERE user_id = ?
        AND label NOT IN (SELECT label FROM project_group_labels WHERE user_id = ?)`,
  ).run(userId, userId);
}

function appendToOrder(db: BetterSqlite3.Database, userId: string, label: string): void {
  const max = db
    .prepare('SELECT MAX(position) AS m FROM project_group_label_order WHERE user_id = ?')
    .get(userId) as { m: number | null };
  db.prepare(
    `INSERT OR IGNORE INTO project_group_label_order (user_id, label, position) VALUES (?, ?, ?)`,
  ).run(userId, label, (max.m ?? -1) + 1);
}

/** Set (or with a null/blank label, clear) one project's label for one user. */
export function setProjectGroupLabel(
  userId: string,
  projectId: string,
  rawLabel: string | null,
  db: BetterSqlite3.Database = getDb(),
): void {
  const label = normalizeProjectGroupLabel(rawLabel);
  db.transaction(() => {
    if (label) {
      db.prepare(
        `INSERT INTO project_group_labels (user_id, project_id, label, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, project_id)
         DO UPDATE SET label = excluded.label, updated_at = excluded.updated_at`,
      ).run(userId, projectId, label);
      appendToOrder(db, userId, label);
    } else {
      db.prepare('DELETE FROM project_group_labels WHERE user_id = ? AND project_id = ?').run(
        userId,
        projectId,
      );
    }
    pruneOrder(db, userId);
  })();
}

/**
 * Reorder the caller's labels. Labels listed first keep the given order;
 * labels not listed keep their relative order after them. Names that no
 * project carries are ignored.
 */
export function reorderProjectGroupLabels(
  userId: string,
  rawLabels: readonly string[],
  db: BetterSqlite3.Database = getDb(),
): void {
  db.transaction(() => {
    const used = new Set(
      (
        db
          .prepare('SELECT DISTINCT label FROM project_group_labels WHERE user_id = ?')
          .all(userId) as Array<{ label: string }>
      ).map((r) => r.label),
    );
    const next: string[] = [];
    for (const raw of rawLabels) {
      const label = normalizeProjectGroupLabel(raw);
      if (label && used.has(label) && !next.includes(label)) next.push(label);
    }
    const current = (
      db
        .prepare(
          'SELECT label FROM project_group_label_order WHERE user_id = ? ORDER BY position ASC',
        )
        .all(userId) as Array<{ label: string }>
    ).map((r) => r.label);
    for (const label of [...current, ...[...used].sort((a, b) => a.localeCompare(b))]) {
      if (used.has(label) && !next.includes(label)) next.push(label);
    }
    db.prepare('DELETE FROM project_group_label_order WHERE user_id = ?').run(userId);
    const insert = db.prepare(
      'INSERT INTO project_group_label_order (user_id, label, position) VALUES (?, ?, ?)',
    );
    next.forEach((label, i) => insert.run(userId, label, i));
  })();
}

/** Remove every user's label on a deleted project. */
export function deleteProjectGroupLabelsForProject(
  projectId: string,
  db: BetterSqlite3.Database = getDb(),
): void {
  db.transaction(() => {
    const users = (
      db
        .prepare('SELECT DISTINCT user_id FROM project_group_labels WHERE project_id = ?')
        .all(projectId) as Array<{ user_id: string }>
    ).map((r) => r.user_id);
    db.prepare('DELETE FROM project_group_labels WHERE project_id = ?').run(projectId);
    for (const userId of users) pruneOrder(db, userId);
  })();
}
