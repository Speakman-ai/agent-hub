import '../test/setup.js';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDbHandle } from '../db.js';
import { lookupFinalizeRunState } from '../finalize/finalize-reaper.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { createQaEnvironmentService } from '../finalize/qa-environment.js';
import { COPIED_RUN_REASON, databaseFileId, isCopiedDatabase } from '../hub-data-owner.js';
import { WRONG_MARK, undoWrongCopiedMark, type WrongMark } from './undo-wrong-copied-mark.js';

const HUB = WRONG_MARK.hub;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'copied-mark-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** The live Hub's database as the incident left it, and what identifies it. */
function incident(): { db: Database.Database; mark: WrongMark } {
  const live = path.join(dir, 'live');
  mkdirSync(live);
  const { db } = openDbHandle(live);
  const run = db.prepare(
    `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, failure_reason, trigger_source, triggered_by_user_id, author_name, author_email, started_at, ended_at)
     VALUES (@id,'c1','s1','p','b','abc',@id,'pushed',@reason,'user','u','n','e',1,2)`,
  );
  for (const id of WRONG_MARK.runs) run.run({ id, reason: COPIED_RUN_REASON });
  run.run({ id: 'other', reason: 'step_failed' });
  const env = db.prepare(
    `INSERT INTO finalize_qa_environments (id, run_id, project_id, org_id, head_sha, attempt, source, runner_kind, runner_ref, status, deadline_at, cleanup, cleaned_up_at, created_at)
     VALUES (@id, @id, 'p', 'default', 'abc', 1, 'preview', 'remote', 'ref-' || @id, 'stopped', 5, 'done', @at, 1)`,
  );
  for (const id of WRONG_MARK.environments) env.run({ id, at: null });
  env.run({ id: 'confirmed', at: 4 });
  db.prepare('INSERT INTO session_docker_owners VALUES (?, ?)').run('s1', HUB);
  db.exec('UPDATE hub_database_file SET copied = 1');
  db.pragma('wal_checkpoint(TRUNCATE)');
  return { db, mark: { ...WRONG_MARK, file: databaseFileId(db) } };
}

const contents = (db: Database.Database) => ({
  file: db.prepare('SELECT * FROM hub_database_file').get(),
  runs: db.prepare('SELECT * FROM finalize_runs ORDER BY id').all(),
  environments: db.prepare('SELECT * FROM finalize_qa_environments ORDER BY id').all(),
});

describe('the database that was wrongly marked as a copy', () => {
  it('is corrected once, and its environments go through the normal cleanup', async () => {
    const { db, mark } = incident();
    const orgs = [{ orgId: 'default', handle: { db } as never, error: null }];
    expect(lookupFinalizeRunState(mark.runs[0]!, orgs)).toBe('unknown');

    expect(undoWrongCopiedMark(db, HUB, mark, 100)).toBe(true);
    expect(isCopiedDatabase(db)).toBe(false);
    expect(lookupFinalizeRunState(mark.runs[0]!, orgs)).toBe('ended');
    expect(
      db
        .prepare('SELECT id, failure_reason FROM finalize_runs WHERE failure_reason NOT NULL')
        .all(),
    ).toEqual([{ id: 'other', failure_reason: 'step_failed' }]);

    const store = createQaEnvironmentStore(db);
    const teardown = vi.fn(async (_ref: string) => ({ confirmed: true, detail: null }));
    await createQaEnvironmentService({
      store,
      slots: { pump: () => {}, cancel: () => {} } as never,
      runner: () => ({ kind: 'remote', teardown, logs: async () => ({ lines: [] }) }) as never,
      resolvers: {},
      orgId: 'default',
      now: () => 200,
      log: () => {},
    }).reconcile();
    expect(teardown.mock.calls.map(([ref]) => ref).sort()).toEqual(
      mark.environments.map((id) => `ref-${id}`).sort(),
    );
    for (const id of mark.environments) {
      expect(store.get(id)).toMatchObject({ cleanup: 'done', cleanedUpAt: 200 });
    }
    expect(undoWrongCopiedMark(db, HUB, mark)).toBe(false);
  });

  it('is not taken for another one: each part of its identity has to match', () => {
    const { db, mark } = incident();
    const before = contents(db);
    expect(undoWrongCopiedMark(db, 'another-hub', mark)).toBe(false);
    expect(undoWrongCopiedMark(db, HUB, WRONG_MARK)).toBe(false);
    expect(undoWrongCopiedMark(db, HUB, { ...mark, runs: [...mark.runs, 'x'] })).toBe(false);
    expect(contents(db)).toEqual(before);
  });
});

describe('a copy of it', () => {
  /** Ways to make one, each with everything the original has. */
  const ways: Array<[string, (from: string, to: string) => void]> = [
    ['in a new file', (from, to) => copyFileSync(from, to)],
    [
      'written over an older file, which keeps its inode and creation time',
      (from, to) => {
        renameSync(path.join(dir, 'older'), to);
        const before = statSync(to);
        writeFileSync(to, readFileSync(from));
        expect(statSync(to)).toMatchObject({
          ino: before.ino,
          birthtimeMs: before.birthtimeMs,
        });
      },
    ],
  ];

  it.each(ways)('stays marked when it was made %s', (_, copy) => {
    // From before the original, so before all the work that is copied.
    writeFileSync(path.join(dir, 'older'), 'a backup');
    const { db: original, mark } = incident();
    const folder = path.join(dir, 'copy');
    mkdirSync(folder);
    copy(original.name, path.join(folder, 'agent-hub.db'));

    // By a live Hub with the same identity, before the source of a copy was recorded.
    const { db } = openDbHandle(folder);
    db.exec('UPDATE hub_database_file SET copied_from = NULL');
    expect(isCopiedDatabase(db)).toBe(true);
    const before = contents(db);
    expect(undoWrongCopiedMark(db, HUB, mark)).toBe(false);
    expect(contents(db)).toEqual(before);
    // The original is still recognized.
    expect(undoWrongCopiedMark(original, HUB, mark)).toBe(true);
  });

  it('stays marked in the place of the original, when it is recorded or has other work', () => {
    const { db, mark } = incident();
    db.exec(`UPDATE hub_database_file SET copied_from = '1:/elsewhere/agent-hub.db'`);
    expect(undoWrongCopiedMark(db, HUB, mark)).toBe(false);
    db.exec(`UPDATE hub_database_file SET copied_from = NULL;
             DELETE FROM finalize_runs WHERE id = '${mark.runs[0]}'`);
    const before = contents(db);
    expect(undoWrongCopiedMark(db, HUB, mark)).toBe(false);
    expect(contents(db)).toEqual(before);
  });
});
