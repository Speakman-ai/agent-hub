import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { epicPlanApproved, epicStartsOnBoard } from './epic-plan-approval.js';

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'epic-starts-'));

it('keeps approvals stored before an epic start could name an agent', () => {
  initDb(tempDir());
  getDb().exec(`
    INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', 'p', 'Board');
    INSERT INTO kanban_epics (id, board_id, name) VALUES ('e', 'b', 'Epic');
    DROP TABLE epic_plan_approvals;
    CREATE TABLE epic_plan_approvals (
      epic_id TEXT PRIMARY KEY REFERENCES kanban_epics(id) ON DELETE CASCADE,
      approved_by TEXT NOT NULL,
      approved_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO epic_plan_approvals (epic_id, approved_by) VALUES ('e', 'ana');
  `);
  // `initDb` keeps an open database, so the next boots open copies.
  for (let boot = 0; boot < 2; boot += 1) {
    const next = tempDir();
    getDb()
      .prepare('VACUUM INTO ?')
      .run(path.join(next, path.basename(getDb().name)));
    initDb(next);
  }
  expect(epicPlanApproved('e')).toBe(true);
  expect(epicStartsOnBoard('b')).toMatchObject([
    { epic_id: 'e', approved_by: 'ana', agent_started: 0, agent_id: null },
  ]);
});
