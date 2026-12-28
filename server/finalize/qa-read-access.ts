/**
 * Who may read what Finalize QA recorded about a run: the history, evidence,
 * screenshots, start log and videos all ask here.
 *
 *   - whoever may read every session (Owner, Admin, a server without sign-in);
 *   - the owner of the session that was finalized;
 *   - the owner of a QA session that tested it. That session is kept as long as
 *     its run is, so this still answers when the finalized session is gone;
 *   - when that session is gone, the person who started the run.
 *
 * Whether the project itself is visible is checked in front of the routes.
 */
import type { DbHandle } from '../db.js';
import { callerCanReadAllSessions, type OwnerResolvable } from '../session-ownership.js';
import { getAuthRecord } from '../auth-store.js';

export interface QaReader {
  all: boolean;
  userId: string | null;
}

export function qaReaderOf(req: OwnerResolvable | undefined): QaReader {
  return {
    // Without accounts there is nobody to keep anything from (`userOwnsSession`).
    all: callerCanReadAllSessions(req) || !getAuthRecord(),
    userId: req?.authUserId ?? null,
  };
}

/** The rule over a `finalize_runs` row named `f`. Takes `qaReaderParams`. */
export const QA_READABLE_SQL = `(
  @readsAll = 1
  OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = f.session_id AND s.owner_user_id = @reader)
  OR EXISTS (SELECT 1 FROM finalize_qa_environments e
               JOIN qa_runs q ON q.finalize_environment_id = e.id
               JOIN sessions s ON s.id = q.session_id
              WHERE e.run_id = f.id AND s.owner_user_id = @reader)
  OR (f.triggered_by_user_id = @reader
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = f.session_id)))`;

export const qaReaderParams = (reader: QaReader) => ({
  readsAll: reader.all ? 1 : 0,
  reader: reader.userId,
});

export function mayReadFinalizeQaRun(org: DbHandle, reader: QaReader, runId: string): boolean {
  return !!org.db
    .prepare(`SELECT 1 FROM finalize_runs f WHERE f.id = @runId AND ${QA_READABLE_SQL}`)
    .get({ runId, ...qaReaderParams(reader) });
}
