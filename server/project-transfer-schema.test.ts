import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ensureProjectTransferTables } from './project-transfer-schema.js';
import { ProjectBundleImporter, TRANSFER_FORMAT, type TransferHeader } from './project-transfer.js';
import type { Project } from './types.js';

/** The tables as an earlier build created them, with columns the reconciler added since. */
const EARLIER_SHAPE = `
  CREATE TABLE project_transfer_imports (
    project_id TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    source_project_id TEXT,
    format_version INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
    imported_by TEXT,
    state_json TEXT NOT NULL DEFAULT '{}',
    counts_json TEXT NOT NULL DEFAULT '{}',
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT, "received_json" TEXT NOT NULL DEFAULT '[]', "expected_rows" INTEGER, "applied_through" INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, bundle_id)
  );
  CREATE TABLE project_transfer_import_lines (
    project_id TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    n INTEGER NOT NULL,
    line TEXT NOT NULL,
    PRIMARY KEY (project_id, bundle_id, n)
  ) WITHOUT ROWID;
`;

const project = { id: 'acme-app', agents: [] } as unknown as Project;
const header = (bundleId: string): TransferHeader => ({
  type: 'header',
  format: TRANSFER_FORMAT,
  version: 1,
  bundleId,
  sourceProjectId: 'local',
  exportedAt: '2026-12-07T00:00:00.000Z',
  agents: [],
  counts: {},
});
const importer = (db: Database.Database) =>
  new ProjectBundleImporter({ db, project, importingUserId: null, userExists: () => false });

describe('ensureProjectTransferTables', () => {
  it('rebuilds tables an earlier build made, so an import can start on them', () => {
    const db = new Database(':memory:');
    db.exec(EARLIER_SHAPE);
    db.exec(`INSERT INTO project_transfer_imports (project_id, bundle_id, format_version, status, completed_at)
             VALUES ('acme-app', 'done', 1, 'completed', '2026-11-01'),
                    ('acme-app', 'half', 1, 'in_progress', NULL)`);
    db.exec("INSERT INTO project_transfer_import_lines VALUES ('acme-app', 'half', 1, '{}')");
    // What every import on such a Hub answered with a 500.
    expect(() => importer(db).begin(header('new'))).toThrow(/export_run/);

    expect(ensureProjectTransferTables(db)).toBe(true);
    expect(
      db.prepare('SELECT bundle_id, status, export_run FROM project_transfer_imports').all(),
    ).toEqual([{ bundle_id: 'done', status: 'completed', export_run: '' }]);
    expect(db.prepare('SELECT COUNT(*) AS c FROM project_transfer_import_lines').get()).toEqual({
      c: 0,
    });
    // A completed bundle stays a no-op; a new one stages and reports progress.
    expect(importer(db).begin(header('done'))).toBe(false);
    const fresh = importer(db);
    expect(fresh.begin(header('new'))).toBe(true);
    fresh.stage([{ line: { n: 1, type: 'wiki_page', row: { id: 'w' } }, lineNo: 2 }]);
    fresh.recordEnd(2, 3);
    expect(fresh.progress()).toEqual({ received: 1, expectedRows: 1, missing: [] });
    expect(ensureProjectTransferTables(db)).toBe(false);
  });

  it('creates the tables on a new database and leaves current ones alone', () => {
    const db = new Database(':memory:');
    expect(ensureProjectTransferTables(db)).toBe(false);
    importer(db).begin(header('b'));
    expect(ensureProjectTransferTables(db)).toBe(false);
    expect(db.prepare('SELECT status FROM project_transfer_imports').all()).toEqual([
      { status: 'receiving' },
    ]);
  });
});
