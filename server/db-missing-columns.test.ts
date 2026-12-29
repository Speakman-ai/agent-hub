/** What the Hub says at start about a database that lacks columns it uses. */
import './test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb, openDbHandle } from './db.js';
import { createReleasedDatabase } from './test/released-database.js';

const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
const lines = () => errors.mock.calls.map(([l]) => String(l)).filter((l) => l.startsWith('[db]'));
const tempDir = () => mkdtempSync(path.join(tmpdir(), 'ah-missing-columns-'));

/** Neither column can be added to a table that exists. */
const DAMAGE = `
  DROP TABLE qa_account_logins;
  CREATE TABLE qa_account_logins (project_id TEXT NOT NULL, account_id TEXT NOT NULL,
    signed_in_at INTEGER, refused_at INTEGER, refused_detail TEXT, refused_run_id TEXT,
    PRIMARY KEY (project_id, account_id));`;

beforeEach(() => {
  errors.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('a database that lacks columns', () => {
  it('is reported with one line per column, and still opens', () => {
    const dir = tempDir();
    createReleasedDatabase(dir, (db) => db.exec(DAMAGE));
    initDb(dir);
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain(path.join(dir, 'agent-hub.db'));
    expect(lines()[0]).toContain('no column qa_account_logins.credentials (NOT NULL without');
    expect(lines()[1]).toContain('no column qa_account_logins.label');
    expect(getDb().prepare('SELECT 1 AS one').get()).toEqual({ one: 1 });
  });

  it('is reported for an organization that is not active', () => {
    const dir = tempDir();
    createReleasedDatabase(dir, (db) => db.exec(DAMAGE));
    openDbHandle(dir);
    expect(lines()).toHaveLength(2);
  });

  it('says nothing about a released database, or about tables and columns nobody uses', () => {
    const dir = tempDir();
    createReleasedDatabase(dir, (db) =>
      db.exec('CREATE TABLE left_over (a TEXT); ALTER TABLE qa_runs ADD COLUMN left_over TEXT'),
    );
    initDb(dir);
    expect(lines()).toEqual([]);
  });
});
