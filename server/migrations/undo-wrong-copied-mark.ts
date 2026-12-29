/**
 * Corrects one database: on 2026-12-28 a script in a session marked the live Hub's
 * own database as a copy and closed the work under way in it.
 *
 * There is no way to recognize such a database in general. A copy has everything
 * the original has: the same rows, the same Hub and organization, and, written
 * over an older file, even an older creation time. Taking a copy for an original
 * would act on another Hub's environments. So this names the one database, by the
 * place and inode of its file, and the rows that were closed. Every other mark
 * stays. A second Hub cannot set a wrong one any more (`claimDatabase`).
 */
import type Database from 'better-sqlite3';
import { COPIED_RUN_REASON, databaseFileId } from '../hub-data-owner.js';
import { openOrgDatabases } from '../org-databases.js';

export interface WrongMark {
  /** `hubInstanceId()` of the Hub whose database it is. */
  hub: string;
  /** The file as `hub_database_file` records it. */
  file: string;
  /** Runs that were closed, and then finished in this database. */
  runs: readonly string[];
  /** QA environments recorded as cleaned up that nobody had cleaned up. */
  environments: readonly string[];
}

export const WRONG_MARK: WrongMark = {
  hub: 'e0ac7f162c3a544f541d3f5eeeed0336',
  file: '20472707:/data/agent-hub.db',
  runs: [
    '383f54a9-a12a-4468-b7a5-c07a4b6e6145',
    '53eabe19-a35a-4b07-a453-e1284517b0f0',
    '87437831-bfaf-41cd-aef8-46b2af57eb9c',
    'db84969e-49f6-4534-a5ae-2a923e9128bb',
    'e028895d-40b2-4701-83be-558fccd6f7c5',
    'f47c5525-8015-414f-ab1e-9edae3269391',
    'ff7adc4a-8387-45a3-a99b-498816e62dc4',
  ],
  environments: [
    '4df30313-cd46-40d4-ba3d-2f9f62452a0a',
    '74c1a4f3-8f41-45ce-b942-8e2f0614140b',
    '817eba41-6167-4d45-855a-430634bac559',
    '88154690-2b8e-4a44-9307-5e7c9e746ac4',
    '9bf964df-f523-4aa1-a067-2949661588db',
  ],
};

/** Returns whether this was the database, and it is corrected now. */
export function undoWrongCopiedMark(
  db: Database.Database,
  hubId: string,
  mark: WrongMark = WRONG_MARK,
  now: number = Date.now(),
): boolean {
  if (hubId !== mark.hub || databaseFileId(db) !== mark.file) return false;
  return db
    .transaction(() => {
      const record = db
        .prepare(`SELECT file, copied, copied_from AS source FROM hub_database_file`)
        .get() as { file: string; copied: number; source: string | null } | undefined;
      if (record?.file !== mark.file || !record.copied || record.source) return false;
      // Another database may have been written into the same file since.
      const closed = `id IN (SELECT value FROM json_each(?)) AND status = 'pushed' AND failure_reason = ?`;
      const args = [JSON.stringify(mark.runs), COPIED_RUN_REASON];
      const found = db.prepare(`SELECT COUNT(*) FROM finalize_runs WHERE ${closed}`).pluck();
      if (found.get(...args) !== mark.runs.length) return false;
      db.prepare(`UPDATE finalize_runs SET failure_reason = NULL WHERE ${closed}`).run(...args);
      // The reconciler takes these up, and records when they are confirmed gone.
      db.prepare(
        `UPDATE finalize_qa_environments
            SET cleanup = 'pending', cleanup_next_at = @now, cleanup_since = @now
          WHERE id IN (SELECT value FROM json_each(@ids))
            AND cleanup = 'done' AND cleaned_up_at IS NULL`,
      ).run({ now, ids: JSON.stringify(mark.environments) });
      db.prepare(`UPDATE hub_database_file SET copied = 0`).run();
      return true;
    })
    .immediate();
}

/** At boot of the live Hub, whichever organization is active. */
export function undoWrongCopiedMarks(hubId: string): void {
  for (const { orgId, handle } of openOrgDatabases()) {
    if (handle && undoWrongCopiedMark(handle.db, hubId)) {
      console.warn(
        `[hub] the database of org ${orgId} is no longer marked as a copy: that was a mistake of 2026-12-28.`,
      );
    }
  }
}
