/**
 * The diff-only reason on on-demand reviews: stored per review, and rows
 * from before the column existed read as null.
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { readOnDemandReview } from './read.js';
import { migrateOnDemandReviewColumns } from './schema.js';
import { insertOnDemandReview, updateOnDemandReview } from './store.js';

/** The table as it shipped, before any added column. */
const ORIGINAL_TABLE = `
  CREATE TABLE on_demand_reviews (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_id TEXT NOT NULL,
    status TEXT NOT NULL, verdict TEXT, started_by TEXT, started_at INTEGER NOT NULL,
    ended_at INTEGER, base_branch TEXT, base_sha TEXT, head_sha TEXT, message TEXT,
    base_note TEXT, ran_on TEXT, changed_file_count INTEGER,
    partial INTEGER NOT NULL DEFAULT 0, changes_in_progress INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE on_demand_review_findings (
    id TEXT PRIMARY KEY, review_id TEXT NOT NULL, session_id TEXT NOT NULL,
    position INTEGER NOT NULL, file_path TEXT NOT NULL, line_start INTEGER, line_end INTEGER,
    severity INTEGER, body TEXT NOT NULL, created_at INTEGER NOT NULL
  );
`;

function oldDbWithReview(): { db: Database.Database; id: string } {
  const db = new Database(':memory:');
  db.exec(ORIGINAL_TABLE);
  db.prepare(
    `INSERT INTO on_demand_reviews (id, session_id, project_id, status, started_at)
     VALUES ('old', 's1', 'p1', 'approved', 1)`,
  ).run();
  migrateOnDemandReviewColumns(db);
  return { db, id: 'old' };
}

describe('on-demand review diff-only reason', () => {
  it('reads a review from before the column as null', () => {
    const { db, id } = oldDbWithReview();
    expect(readOnDemandReview(db, id)?.diffOnly).toBeNull();
  });

  it.each(['no_access', 'reads_failed'] as const)('stores and returns %s', (reason) => {
    const { db } = oldDbWithReview();
    const row = insertOnDemandReview(db, {
      sessionId: 's1',
      projectId: 'p1',
      startedBy: null,
      ranOn: null,
    });
    expect(readOnDemandReview(db, row.id)?.diffOnly).toBeNull();
    updateOnDemandReview(db, row.id, { diff_only: reason });
    expect(readOnDemandReview(db, row.id)?.diffOnly).toBe(reason);
  });

  it('reads an unknown stored value as null', () => {
    const { db, id } = oldDbWithReview();
    updateOnDemandReview(db, id, { diff_only: 'something_else' });
    expect(readOnDemandReview(db, id)?.diffOnly).toBeNull();
  });
});
