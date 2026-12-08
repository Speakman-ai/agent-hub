/**
 * Tables that stage and record project transfer imports (see
 * project-transfer.ts), and the upgrade of their shape from an earlier build.
 */
import type Database from 'better-sqlite3';

export const PROJECT_TRANSFER_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS project_transfer_imports (
      project_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      source_project_id TEXT,
      format_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('receiving', 'applying', 'completed')),
      -- The export run being staged or applied (hash of its header), and when
      -- that run was exported; only this run's rows count.
      export_run TEXT NOT NULL,
      exported_at TEXT NOT NULL,
      imported_by TEXT,
      state_json TEXT NOT NULL DEFAULT '{}',
      counts_json TEXT NOT NULL DEFAULT '{}',
      -- Row count from the bundle's end line, once it has arrived.
      expected_rows INTEGER,
      -- Highest staged position applied so far.
      applied_through INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      PRIMARY KEY (project_id, bundle_id)
    );
    CREATE TABLE IF NOT EXISTS project_transfer_import_lines (
      project_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      export_run TEXT NOT NULL,
      n INTEGER NOT NULL,
      line TEXT NOT NULL,
      PRIMARY KEY (project_id, bundle_id, export_run, n)
    ) WITHOUT ROWID;
`;

function columns(db: Database.Database, table: string): Set<string> | null {
  const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return info.length ? new Set(info.map((c) => c.name)) : null;
}

/**
 * Creates the tables, first rebuilding ones an earlier build created without
 * export runs. `CREATE TABLE IF NOT EXISTS` keeps such a table as it is, and
 * columns that are NOT NULL without a default, a CHECK or a primary key cannot
 * be added in place, so every import there failed on its first insert.
 *
 * Completed imports are kept, so re-sending one stays a no-op. Unfinished ones
 * and all staged lines are dropped: the sender resends the whole bundle, and
 * rows an unfinished import already applied are skipped by id on the next one.
 * Returns true when it rebuilt anything.
 */
export function ensureProjectTransferTables(db: Database.Database): boolean {
  const imports = columns(db, 'project_transfer_imports');
  const lines = columns(db, 'project_transfer_import_lines');
  const legacyImports = !!imports && !(imports.has('export_run') && imports.has('exported_at'));
  const legacyLines = !!lines && !lines.has('export_run');
  if (legacyImports || legacyLines) {
    db.transaction(() => {
      if (legacyImports) {
        db.exec('ALTER TABLE project_transfer_imports RENAME TO project_transfer_imports_legacy');
      }
      if (lines) db.exec('DROP TABLE project_transfer_import_lines');
      db.exec(PROJECT_TRANSFER_TABLES_SQL);
      if (legacyImports) {
        const has = (c: string) => imports!.has(c);
        const pick = (c: string, fallback: string) => (has(c) ? c : fallback);
        db.exec(`
          INSERT INTO project_transfer_imports
            (project_id, bundle_id, source_project_id, format_version, status, export_run,
             exported_at, imported_by, state_json, counts_json, expected_rows, applied_through,
             started_at, updated_at, completed_at)
          SELECT project_id, bundle_id, ${pick('source_project_id', 'NULL')},
                 ${pick('format_version', '1')}, 'completed', '',
                 ${pick('started_at', "datetime('now')")}, ${pick('imported_by', 'NULL')},
                 ${pick('state_json', "'{}'")}, ${pick('counts_json', "'{}'")},
                 ${pick('expected_rows', 'NULL')}, ${pick('applied_through', '0')},
                 ${pick('started_at', "datetime('now')")}, ${pick('updated_at', "datetime('now')")},
                 ${pick('completed_at', 'NULL')}
            FROM project_transfer_imports_legacy WHERE status = 'completed'`);
        db.exec('DROP TABLE project_transfer_imports_legacy');
      } else {
        db.exec("DELETE FROM project_transfer_imports WHERE status != 'completed'");
      }
    })();
  } else {
    db.exec(PROJECT_TRANSFER_TABLES_SQL);
  }
  return legacyImports || legacyLines;
}
