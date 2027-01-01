import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { OUTREACH_DRAFT_COLUMNS, OUTREACH_SCHEMA } from './outreach-schema.js';
import { widenInListCheck } from './sqlite-widen-check.js';
import { OUTREACH_STATES } from '../shared/utils/outreach.js';

it('takes the unconfirmed state in a database from before there was one, and keeps its drafts', () => {
  const db = new Database(':memory:');
  let old = OUTREACH_SCHEMA.replace("'unconfirmed',", '');
  for (const column of OUTREACH_DRAFT_COLUMNS) {
    old = old.replace(new RegExp(`\\n    ${column}\\s+TEXT,`), '');
  }
  db.exec(old);
  const add = (id: string, state: string) =>
    db
      .prepare(
        `INSERT INTO outreach_drafts
           (id, project_id, kind, state, target_json, reason, body, campaign, created_at)
         VALUES (?, 'p', 'message', ?, '{}', 'r', 'b', 'c', 1)`,
      )
      .run(id, state);
  add('a', 'approved');
  expect(() => add('b', 'unconfirmed')).toThrow(/CHECK/);

  for (const column of OUTREACH_DRAFT_COLUMNS) {
    db.exec(`ALTER TABLE outreach_drafts ADD COLUMN ${column} TEXT`);
  }
  widenInListCheck(db, { table: 'outreach_drafts', column: 'state', values: OUTREACH_STATES });
  add('b', 'unconfirmed');
  // An approval that does not say which account it was for is asked about again.
  expect(
    db.prepare(`SELECT id, state, approved_account FROM outreach_drafts ORDER BY id`).all(),
  ).toEqual([
    { id: 'a', state: 'approved', approved_account: null },
    { id: 'b', state: 'unconfirmed', approved_account: null },
  ]);
  expect(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'outreach_drafts_project'`).get(),
  ).toBeTruthy();
});
