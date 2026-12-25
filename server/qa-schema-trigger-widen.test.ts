import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { rebuildTableWithDdl } from './sqlite-widen-check.js';

describe('qa_plans.auto_rerun_trigger CHECK', () => {
  it('widens an install whose CHECK only admits deployment and merge, keeping plans and cases', () => {
    const sourceDir = mkdtempSync(path.join(tmpdir(), 'ah-qa-trigger-src-'));
    const legacyDir = mkdtempSync(path.join(tmpdir(), 'ah-qa-trigger-legacy-'));
    const legacyPath = path.join(legacyDir, 'agent-hub.db');
    initDb(sourceDir);
    getDb().exec(`VACUUM INTO '${legacyPath.replaceAll("'", "''")}'`);

    const legacy = new Database(legacyPath);
    const current = (
      legacy.prepare("SELECT sql FROM sqlite_master WHERE name = 'qa_plans'").get() as {
        sql: string;
      }
    ).sql;
    const narrowed = current.replace(
      /(auto_rerun_trigger\s+IN\s*\()[^)]*\)/,
      "$1'deployment', 'merge')",
    );
    expect(narrowed).not.toBe(current);
    rebuildTableWithDdl(legacy, 'qa_plans', narrowed);
    legacy.exec(`
      INSERT INTO qa_plans (id, project_id, title, target_url) VALUES ('p1', 'proj', 'T', 'u');
      INSERT INTO qa_cases (id, plan_id, title) VALUES ('c1', 'p1', 'Login');
    `);
    expect(() =>
      legacy.prepare("UPDATE qa_plans SET auto_rerun_trigger = 'fixes_merged'").run(),
    ).toThrow(/CHECK/);
    legacy.close();

    initDb(legacyDir);
    const db = getDb();
    db.prepare("UPDATE qa_plans SET auto_rerun_trigger = 'fixes_merged' WHERE id = 'p1'").run();
    expect(db.prepare("SELECT auto_rerun_trigger FROM qa_plans WHERE id = 'p1'").get()).toEqual({
      auto_rerun_trigger: 'fixes_merged',
    });
    expect(db.prepare("SELECT plan_id FROM qa_cases WHERE id = 'c1'").get()).toEqual({
      plan_id: 'p1',
    });
  });

  it('marks earlier server approvals even when their drafting session is gone', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-approval-'));
    const source = mkdtempSync(path.join(tmpdir(), 'ah-qa-approval-src-'));
    const file = path.join(dir, 'agent-hub.db');
    initDb(source);
    getDb().exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    const old = new Database(file);
    const { sql } = old.prepare("SELECT sql FROM sqlite_master WHERE name = 'qa_plans'").get() as {
      sql: string;
    };
    const without = sql.replace(/^\s*approved_by_server.*\n/m, '');
    expect(without).not.toBe(sql);
    old.exec('DROP TABLE qa_plans');
    old.exec(without);
    const add = old.prepare(
      `INSERT INTO qa_plans (id, project_id, title, goal, target_url, approved_at, approved_by, approval_seq)
       VALUES (?, 'proj', 'T', ?, 'u', '2026-01-01', 'u1', ?)`,
    );
    const generated = 'Check the work of session "Add cards" on Staging.';
    add.run('server', generated, 1);
    add.run('person-again', generated, 2);
    add.run('person', 'Check the cart', 1);
    old.close();

    initDb(dir);
    expect(
      getDb().prepare('SELECT id, approved_by_server AS s FROM qa_plans ORDER BY id').all(),
    ).toEqual([
      { id: 'person', s: 0 },
      { id: 'person-again', s: 0 },
      { id: 'server', s: 1 },
    ]);
  });

  it('widens an install whose plan kinds predate finalize', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-kind-'));
    const source = mkdtempSync(path.join(tmpdir(), 'ah-qa-kind-src-'));
    const file = path.join(dir, 'agent-hub.db');
    initDb(source);
    getDb().exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    const old = new Database(file);
    const { sql } = old.prepare("SELECT sql FROM sqlite_master WHERE name = 'qa_plans'").get() as {
      sql: string;
    };
    rebuildTableWithDdl(
      old,
      'qa_plans',
      sql.replace(/(\bkind\s+IN\s*\()[^)]*\)/, "$1'manual', 'release_sweep')"),
    );
    old.exec(`
      ALTER TABLE qa_cases DROP COLUMN covers;
      INSERT INTO qa_plans (id, project_id, title, target_url, kind)
        VALUES ('s1', 'proj', 'Sweep', 'u', 'release_sweep');
      INSERT INTO qa_cases (id, plan_id, title) VALUES ('c1', 's1', 'Login');
    `);
    expect(() => old.prepare("UPDATE qa_plans SET kind = 'finalize'").run()).toThrow(/CHECK/);
    old.close();

    initDb(dir);
    const db = getDb();
    expect(db.prepare("SELECT kind FROM qa_plans WHERE id = 's1'").get()).toEqual({
      kind: 'release_sweep',
    });
    expect(db.prepare("SELECT plan_id, covers FROM qa_cases WHERE id = 'c1'").get()).toEqual({
      plan_id: 's1',
      covers: null,
    });
    db.prepare("UPDATE qa_plans SET kind = 'finalize' WHERE id = 's1'").run();
  });
});
