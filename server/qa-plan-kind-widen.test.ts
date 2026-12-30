import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { rebuildTableWithDdl } from './sqlite-widen-check.js';

describe('qa_plans.kind CHECK', () => {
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
      DROP TRIGGER kanban_cards_stale_acceptance_cases;
      DROP TRIGGER kanban_cards_take_acceptance_cases_on_insert;
      DROP TRIGGER kanban_cards_take_acceptance_cases_on_link;
      DROP INDEX idx_qa_plans_session;
      ALTER TABLE qa_plans DROP COLUMN session_id;
      ALTER TABLE qa_plans DROP COLUMN case_state;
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
    db.prepare("UPDATE qa_plans SET kind = 'card', case_state = 'draft' WHERE id = 's1'").run();
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%acceptance_cases%'").all(),
    ).toHaveLength(3);
  });
});
