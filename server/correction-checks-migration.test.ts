/** A database of the previous release takes proposals, and that release can still use it. */
import './test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { createReleasedDatabase } from './test/released-database.js';

const dir = mkdtempSync(path.join(tmpdir(), 'ah-correction-checks-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('keeps the checks people started', () => {
  const start = (id: string) => `INSERT INTO correction_checks
    (id, project_id, source_type, source_id, finding_key, session_id, status, created_by, created_at)
    VALUES ('${id}', 'p', 'message', 'm', NULL, 's-${id}', 'started', 'u', 5)
    ON CONFLICT(session_id) DO NOTHING`;
  createReleasedDatabase(dir, (db) => void db.exec(start('old')));
  initDb(dir);
  // As the previous release writes, twice.
  getDb().exec(start('new'));
  getDb().exec(start('new'));
  const propose = (id: string, cause: string) =>
    getDb().exec(`INSERT INTO correction_checks
      (id, project_id, source_type, source_id, status, trigger_kind, evidence, created_at)
      VALUES ('${id}', 'p', 'proposal', '${cause}', 'proposed', 'qa_failure', '[]', 6)`);
  propose('one', 'a');
  propose('two', 'b');
  expect(() => propose('three', 'a')).toThrow(/UNIQUE/);
  initDb(dir);
  const rows = getDb()
    .prepare('SELECT id, session_id, status, created_at FROM correction_checks ORDER BY rowid')
    .raw()
    .all();
  expect(rows).toEqual([
    ['old', 's-old', 'started', 5],
    ['new', 's-new', 'started', 5],
    ['one', null, 'proposed', 6],
    ['two', null, 'proposed', 6],
  ]);
});
