/**
 * What the Hub keeps about the goals of self-running projects besides the file:
 *
 *   goal_measure_values   the last value of each measure per UTC day, read or entered.
 *                         A source keeps one series per project, whatever the measure
 *                         is called; an entered number one per measure id.
 *   project_goal_edits    the files people saved in the project settings, by git blob
 *                         id and session. An automated merge accepts such a file.
 *
 * Every function takes the database: most callers wait for git or a queue first, and the
 * active organization can be another one by then.
 */
import type Database from 'better-sqlite3';
import { ENTERED_NUMBER_SOURCE, type GoalMeasure } from '../shared/utils/projectGoals.js';

/** A year, and room to compare with the same day of the year before. */
export const GOAL_HISTORY_DAYS = 400;

export interface GoalValue {
  /** UTC day. */
  day: string;
  value: number;
  /** ISO time. */
  readAt: string;
  /** User id. Null for a value the Hub read. */
  enteredBy: string | null;
}

/** The series a measure's values are in. */
export const measureKey = (measure: Pick<GoalMeasure, 'id' | 'source'>): string =>
  measure.source === ENTERED_NUMBER_SOURCE
    ? `${ENTERED_NUMBER_SOURCE}:${measure.id}`
    : measure.source;

const COLUMNS = 'day, value, read_at AS readAt, entered_by AS enteredBy';

export function recordGoalValue(
  db: Database.Database,
  projectId: string,
  key: string,
  value: number,
  at: Date,
  enteredBy: string | null = null,
): void {
  const readAt = at.toISOString();
  const day = readAt.slice(0, 10);
  const oldest = new Date(at.getTime() - GOAL_HISTORY_DAYS * 86_400_000).toISOString();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO goal_measure_values (project_id, measure_key, day, value, read_at, entered_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, measure_key, day) DO UPDATE SET
         value = excluded.value, read_at = excluded.read_at, entered_by = excluded.entered_by`,
    ).run(projectId, key, day, value, readAt, enteredBy);
    db.prepare(
      'DELETE FROM goal_measure_values WHERE project_id = ? AND measure_key = ? AND day < ?',
    ).run(projectId, key, oldest.slice(0, 10));
  })();
}

/** The last value at or before `at` (ISO time), or the last one there is. */
export function latestGoalValue(
  db: Database.Database,
  projectId: string,
  key: string,
  at = '9999',
): GoalValue | null {
  return (
    (db
      .prepare(
        `SELECT ${COLUMNS} FROM goal_measure_values
          WHERE project_id = ? AND measure_key = ? AND read_at <= ?
          ORDER BY day DESC LIMIT 1`,
      )
      .get(projectId, key, at) as GoalValue | undefined) ?? null
  );
}

export function goalValuesBetween(
  db: Database.Database,
  projectId: string,
  key: string,
  fromDay: string,
  toDay: string,
): GoalValue[] {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM goal_measure_values
        WHERE project_id = ? AND measure_key = ? AND day BETWEEN ? AND ? ORDER BY day`,
    )
    .all(projectId, key, fromDay, toDay) as GoalValue[];
}

export interface GoalEdit {
  sessionId: string;
  blob: string;
}

export function recordGoalEdit(
  db: Database.Database,
  projectId: string,
  edit: GoalEdit & { userId: string | null },
  at = new Date(),
): void {
  db.prepare(
    `INSERT INTO project_goal_edits (project_id, session_id, user_id, blob, saved_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(projectId, edit.sessionId, edit.userId, edit.blob, at.toISOString());
}

export function lastGoalEdit(
  db: Database.Database,
  projectId: string,
  userId: string | null,
): GoalEdit | null {
  return (
    (db
      .prepare(
        `SELECT session_id AS sessionId, blob FROM project_goal_edits
          WHERE project_id = ? AND user_id IS ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(projectId, userId) as GoalEdit | undefined) ?? null
  );
}

/** Whether a person saved exactly this file in one of these sessions. */
export function personSavedGoals(
  db: Database.Database,
  projectId: string,
  blob: string,
  sessionIds: readonly string[],
): boolean {
  const saved = db.prepare(
    'SELECT 1 FROM project_goal_edits WHERE project_id = ? AND blob = ? AND session_id = ?',
  );
  return sessionIds.some((id) => saved.get(projectId, blob, id) !== undefined);
}

/** The project is deleted. A later one with its id starts with no values. */
export function forgetProjectGoals(db: Database.Database, projectId: string): void {
  db.prepare('DELETE FROM goal_measure_values WHERE project_id = ?').run(projectId);
  db.prepare('DELETE FROM project_goal_edits WHERE project_id = ?').run(projectId);
}
