import { execFileSync } from 'child_process';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { seedTestDbFromTemplate } from './db-safety.js';
import { isCopiedDatabase } from './hub-data-owner.js';

const schemaOf = () =>
  getDb().prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();

describe('test database template', () => {
  const template = process.env.AGENT_HUB_TEST_DB_TEMPLATE;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'db-template-'));
  });
  afterEach(() => {
    process.env.AGENT_HUB_TEST_DB_TEMPLATE = template;
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives the same schema as building the database from nothing', () => {
    expect(template && existsSync(template)).toBe(true);
    const seeded = path.join(dir, 'seeded.db');
    expect(seedTestDbFromTemplate(seeded)).toBe(true);
    initDb(mkdtempSync(path.join(dir, 'a-')));
    const fromTemplate = schemaOf();
    expect(isCopiedDatabase(getDb())).toBe(false);

    delete process.env.AGENT_HUB_TEST_DB_TEMPLATE;
    initDb(mkdtempSync(path.join(dir, 'b-')));
    expect(schemaOf()).toEqual(fromTemplate);
  });

  it('leaves an existing database alone', () => {
    const file = path.join(dir, 'agent-hub.db');
    const legacy = new Database(file);
    legacy.exec('CREATE TABLE legacy (id INTEGER)');
    legacy.close();
    expect(seedTestDbFromTemplate(file)).toBe(false);
  });

  it('does nothing outside a test run or outside the temp dir', () => {
    const env = { AGENT_HUB_TEST_DB_TEMPLATE: template };
    expect(seedTestDbFromTemplate(path.join(dir, 'x.db'), env)).toBe(false);
    expect(seedTestDbFromTemplate('/nonexistent-hub-data/agent-hub.db')).toBe(false);
  });

  describe('the builder', () => {
    // Stands in for the data dir a session or a developer's shell would supply.
    const build = (target: string, configured: string) =>
      execFileSync(process.execPath, ['--import', 'tsx', 'test/build-db-template.ts', target], {
        cwd: import.meta.dirname,
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          AGENT_HUB_TEST_MODE: '1',
          AGENT_HUB_DATA_DIR: configured,
          AGENT_HUB_PROJECTS_DIR: path.join(configured, 'projects'),
        },
      });

    it('refuses a directory outside the temp dir before opening any database', () => {
      const configured = mkdtempSync(path.join(dir, 'configured-'));
      expect(() => build('/nonexistent-hub-data', configured)).toThrow(
        /Tests must never touch a real database/,
      );
      expect(readdirSync(configured)).toEqual([]);
    });

    it('opens only the directory it was given, not the configured one', () => {
      const configured = mkdtempSync(path.join(dir, 'configured-'));
      const target = mkdtempSync(path.join(dir, 'target-'));
      build(target, configured);
      expect(existsSync(path.join(target, 'agent-hub.db'))).toBe(true);
      expect(readdirSync(configured)).toEqual([]);
    });
  });
});
