/**
 * What the Hub keeps about the goals of self-running projects besides the file:
 *
 *   goal_measure_values   the last value of each measure per UTC day, read or entered.
 *                         A source keeps one series per project, whatever the measure
 *                         is called; an entered number one per measure id.
 *   goal_measure_gaps     a day on which a source could not be read, and why. A day is in
 *                         one of the two tables, as its last reading went.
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

export interface GoalReading {
  /** UTC day. */
  day: string;
  /** Null: it could not be read that day. */
  value: number | null;
  /** Why, in one sentence. */
  unreadable: string | null;
  /** ISO time. */
  readAt: string;
  /** User id. Null for a value the Hub read. */
  enteredBy: string | null;
  /**
   * What it is of (`GoalMeasureResult.basis`). Null for most sources, and where it was not
   * kept yet. Readings with another basis do not compare.
   */
  basis: string | null;
}

/** The series a measure's values are in. */
export const measureKey = (measure: Pick<GoalMeasure, 'id' | 'source'>): string =>
  measure.source === ENTERED_NUMBER_SOURCE
    ? `${ENTERED_NUMBER_SOURCE}:${measure.id}`
    : measure.source;

const READINGS = `
  SELECT day, value, NULL AS unreadable, read_at AS readAt, entered_by AS enteredBy, basis
    FROM goal_measure_values WHERE project_id = @projectId AND measure_key = @key
  UNION ALL
  SELECT day, NULL, reason, read_at, NULL, basis
    FROM goal_measure_gaps WHERE project_id = @projectId AND measure_key = @key`;
const TABLES = ['goal_measure_values', 'goal_measure_gaps'] as const;

const dropDay = (db: Database.Database, table: (typeof TABLES)[number], ...of: string[]) =>
  db
    .prepare(`DELETE FROM ${table} WHERE project_id = ? AND measure_key = ? AND day = ?`)
    .run(...of);

function dropOld(db: Database.Database, projectId: string, key: string, at: Date): void {
  const oldest = new Date(at.getTime() - GOAL_HISTORY_DAYS * 86_400_000).toISOString();
  for (const table of TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND measure_key = ? AND day < ?`).run(
      projectId,
      key,
      oldest.slice(0, 10),
    );
  }
}

export function recordGoalValue(
  db: Database.Database,
  projectId: string,
  key: string,
  value: number,
  at: Date,
  enteredBy: string | null = null,
  basis: string | null = null,
): void {
  const readAt = at.toISOString();
  const day = readAt.slice(0, 10);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO goal_measure_values (project_id, measure_key, day, value, read_at, entered_by, basis)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, measure_key, day) DO UPDATE SET
         value = excluded.value, read_at = excluded.read_at, entered_by = excluded.entered_by,
         basis = excluded.basis`,
    ).run(projectId, key, day, value, readAt, enteredBy, basis);
    dropDay(db, 'goal_measure_gaps', projectId, key, day);
    dropOld(db, projectId, key, at);
  })();
}

/**
 * The source could not be read. That takes the place of the day's value, so that nobody
 * compares with an older one. With `keepValue` a day that has a value stays as it is.
 */
export function recordGoalGap(
  db: Database.Database,
  projectId: string,
  key: string,
  reason: string,
  at: Date,
  { keepValue = false, basis = null }: { keepValue?: boolean; basis?: string | null } = {},
): void {
  const readAt = at.toISOString();
  const day = readAt.slice(0, 10);
  db.transaction(() => {
    const hasValue = db
      .prepare(
        'SELECT 1 FROM goal_measure_values WHERE project_id = ? AND measure_key = ? AND day = ?',
      )
      .get(projectId, key, day);
    if (hasValue && keepValue) return;
    dropDay(db, 'goal_measure_values', projectId, key, day);
    db.prepare(
      `INSERT INTO goal_measure_gaps (project_id, measure_key, day, reason, read_at, basis)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, measure_key, day) DO UPDATE SET
         reason = excluded.reason, read_at = excluded.read_at, basis = excluded.basis`,
    ).run(projectId, key, day, reason, readAt, basis);
    dropOld(db, projectId, key, at);
  })();
}

/** The last reading at or before `at` (ISO time), or the last one there is. */
export function latestGoalReading(
  db: Database.Database,
  projectId: string,
  key: string,
  at = '9999',
): GoalReading | null {
  return (
    (db
      .prepare(`SELECT * FROM (${READINGS}) WHERE readAt <= @at ORDER BY day DESC LIMIT 1`)
      .get({ projectId, key, at }) as GoalReading | undefined) ?? null
  );
}

export function goalReadingsBetween(
  db: Database.Database,
  projectId: string,
  key: string,
  fromDay: string,
  toDay: string,
): GoalReading[] {
  return db
    .prepare(`SELECT * FROM (${READINGS}) WHERE day BETWEEN @fromDay AND @toDay ORDER BY day`)
    .all({ projectId, key, fromDay, toDay }) as GoalReading[];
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
  for (const table of TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
  db.prepare('DELETE FROM project_goal_edits WHERE project_id = ?').run(projectId);
}
