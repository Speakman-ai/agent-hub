/** A database of the previous release gets the new columns, and that release can still write to it. */
import './test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { escapedDefectNotes, saveEscapedDefectMiss } from './finalize/qa-escaped-defects.js';
import { createReleasedDatabase } from './test/released-database.js';

const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-misses-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('keeps what people marked as such', () => {
  const mark = (id: string) => `INSERT INTO finalize_qa_misses
    (family_run_id, project_id, note, marked_by_user_id, marked_at) VALUES ('${id}', 'p', 'n', 'u', 1)
    ON CONFLICT (family_run_id) DO UPDATE SET note = excluded.note`;
  createReleasedDatabase(dir, (db) => void db.exec(mark('old')));
  initDb(dir);
  getDb().exec(mark('new'));
  initDb(dir);
  const sources = getDb().prepare('SELECT source FROM finalize_qa_misses').pluck();
  expect(sources.all()).toEqual(['person', 'person']);
  saveEscapedDefectMiss(getDb(), {
    ...{ linkId: 'l', projectId: 'p', note: 'escaped', userId: null },
    ...{ featureIds: ['f'], files: [] },
  });
  const change = { features: [{ id: 'f' } as never], files: [] };
  expect(escapedDefectNotes(getDb(), 'p', change)).toEqual(['escaped']);
});
