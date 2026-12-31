/**
 * `finalize_qa_misses` rows of source `escaped_defect`: defects that reached
 * production, kept so that the next QA draft for the same feature is told.
 * Written when a merged card is linked to a defect (`signals/escaped-defects.ts`),
 * read when Finalize QA drafts cases.
 */
import type Database from 'better-sqlite3';
import { ESCAPED_DEFECT_CONFIDENCES } from '../../shared/utils/escapedDefects.js';
import type { QaChange } from './qa-plan-change.js';

/** Most defects named in one draft. */
const MAX_NAMED = 10;
/** How far back they are looked for. */
const MAX_READ = 500;

export interface EscapedDefectMiss {
  /** The `escaped_defects` link. */
  linkId: string;
  projectId: string;
  /** What escaped. Can hold text of a stranger. */
  note: string;
  featureIds: readonly string[];
  /** Files of the change that caused it. */
  files: readonly string[];
  userId: string | null;
}

export function saveEscapedDefectMiss(db: Database.Database, miss: EscapedDefectMiss): void {
  db.prepare(
    `INSERT INTO finalize_qa_misses
       (family_run_id, project_id, note, marked_by_user_id, marked_at, source, feature_ids, files)
     VALUES (@linkId, @projectId, @note, @userId, @at, 'escaped_defect', @featureIds, @files)
     ON CONFLICT (family_run_id) DO UPDATE SET note = excluded.note,
       marked_by_user_id = excluded.marked_by_user_id, feature_ids = excluded.feature_ids,
       files = excluded.files`,
  ).run({
    ...miss,
    featureIds: JSON.stringify(miss.featureIds),
    files: JSON.stringify(miss.files),
    at: Date.now(),
  });
}

export function deleteEscapedDefectMiss(db: Database.Database, linkId: string): void {
  db.prepare(
    `DELETE FROM finalize_qa_misses WHERE family_run_id = ? AND source = 'escaped_defect'`,
  ).run(linkId);
}

/**
 * What escaped before from the features the change touches, the surest links first.
 * A defect that belongs to no feature of the map counts when the change touches one
 * of its files. One linked to several cards is named once.
 */
export function escapedDefectNotes(
  db: Database.Database,
  projectId: string,
  change: Pick<QaChange, 'features' | 'files'>,
): string[] {
  const features = new Set(change.features.map((f) => f.id));
  const files = new Set(change.files.map((f) => f.path));
  const rank = ESCAPED_DEFECT_CONFIDENCES.map((c, i) => `WHEN '${c}' THEN ${i}`).join(' ');
  const rows = db
    .prepare(
      `SELECT m.note, m.feature_ids, m.files,
              COALESCE(e.defect_kind || ':' || e.defect_id, m.family_run_id) AS defect
         FROM finalize_qa_misses m LEFT JOIN escaped_defects e ON e.id = m.family_run_id
        WHERE m.project_id = ? AND m.source = 'escaped_defect'
        ORDER BY e.state IS 'confirmed' DESC, CASE e.confidence ${rank} END,
                 m.marked_at DESC, m.rowid DESC LIMIT ?`,
    )
    .all(projectId, MAX_READ) as Array<{
    note: string;
    feature_ids: string;
    files: string;
    defect: string;
  }>;
  const byDefect = new Map<string, string>();
  for (const row of rows) {
    const ids = JSON.parse(row.feature_ids) as string[];
    const concerned =
      ids.length > 0
        ? ids.some((id) => features.has(id))
        : (JSON.parse(row.files) as string[]).some((file) => files.has(file));
    if (concerned && !byDefect.has(row.defect)) byDefect.set(row.defect, row.note);
  }
  return [...byDefect.values()].slice(0, MAX_NAMED);
}
