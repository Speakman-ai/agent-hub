/** Databases whose `qa_run_credentials` was created without `given`. */
import './test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb, openDbHandle } from './db.js';
import { dropOutdatedQaRunCredentials, QA_LOGIN_SCHEMA } from './qa-login-schema.js';

/** As it stands in the database it was found in. */
const TABLE_WITHOUT_GIVEN = `CREATE TABLE qa_run_credentials (
    run_id      TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL,
    username    TEXT NOT NULL,
    credentials TEXT NOT NULL,
    PRIMARY KEY (run_id, account_id)
  )`;

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'ah-qa-login-schema-'));

/** A closed database of this version with one QA run, but for that table. */
function brokenDatabase(rows: number): string {
  const source = tempDir();
  const dir = tempDir();
  initDb(source);
  getDb().exec(`VACUUM INTO '${path.join(dir, 'agent-hub.db')}'`);
  const db = new Database(path.join(dir, 'agent-hub.db'));
  db.exec(`DROP TABLE qa_run_credentials; ${TABLE_WITHOUT_GIVEN};
    INSERT INTO qa_plans (id, project_id, title, target_url) VALUES ('p', 'proj', 'T', '');
    INSERT INTO qa_runs (id, plan_id, iteration, approval_seq) VALUES ('r', 'p', 1, 1);`);
  for (let i = 0; i < rows; i++) {
    db.prepare(`INSERT INTO qa_run_credentials VALUES ('r', ?, 'boss', 'x')`).run(`a${i}`);
  }
  db.close();
  return dir;
}

const insert = (db: Database.Database) =>
  db
    .prepare(
      `INSERT INTO qa_run_credentials (run_id, account_id, given, username, credentials)
       VALUES ('r', 'new', 'boss', 'boss', 'x')`,
    )
    .run();

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('a qa_run_credentials without "given"', () => {
  it.each([0, 2])('is repaired when the database is opened, with %i rows in it', (rows) => {
    const dir = brokenDatabase(rows);
    initDb(dir);
    const db = getDb();
    insert(db);
    expect(db.prepare('SELECT account_id, given FROM qa_run_credentials').all()).toEqual([
      { account_id: 'new', given: 'boss' },
    ]);
    // The run itself is kept, and still takes its logins with it.
    expect(getStmts().getQaRun.get('r')).toBeTruthy();
    db.prepare(`DELETE FROM qa_runs WHERE id = 'r'`).run();
    expect(db.prepare('SELECT * FROM qa_run_credentials').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('is repaired in the database of an organization that is not active', () => {
    const dir = brokenDatabase(1);
    const active = getDb();
    const { db } = openDbHandle(dir);
    expect(getDb()).toBe(active);
    expect(() => insert(db)).not.toThrow();
  });

  it('keeps the rows of a table that has the column, however often it runs', () => {
    initDb(brokenDatabase(0));
    const db = getDb();
    insert(db);
    for (let i = 0; i < 2; i++) {
      dropOutdatedQaRunCredentials(db);
      db.exec(QA_LOGIN_SCHEMA);
    }
    expect(db.prepare('SELECT given FROM qa_run_credentials').all()).toEqual([{ given: 'boss' }]);
  });
});
