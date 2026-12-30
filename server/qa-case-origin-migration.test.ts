/** A database of the previous release gets `qa_cases.origin`, and that release can still write to it. */
import './test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { expect, it } from 'vitest';
import { getDb, getStmts, initDb } from './db.js';
import { createReleasedDatabase } from './test/released-database.js';

it('adds the column without touching the cases there are', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-origin-'));
  createReleasedDatabase(dir, (db) => {
    db.exec(`
      INSERT INTO qa_plans (id, project_id, title, target_url, kind)
        VALUES ('p', 'proj', 'T', '', 'finalize');
      INSERT INTO qa_cases (id, plan_id, position, title) VALUES ('old', 'p', 0, 'Old');`);
  });
  initDb(dir);
  expect(getStmts().getQaCase.get('old')).toMatchObject({ title: 'Old', origin: null });
  // As the previous release writes a case, after a rollback.
  getDb().exec(`INSERT INTO qa_cases (id, plan_id, position, title) VALUES ('next', 'p', 1, 'N')`);
  expect(getStmts().getQaCase.get('next')?.origin).toBeNull();
  expect(() => getDb().exec(`UPDATE qa_cases SET origin = 'other' WHERE id = 'old'`)).toThrow(
    'CHECK',
  );
  initDb(dir);
  expect(getStmts().listQaCasesByPlan.all('p')).toHaveLength(2);
});
