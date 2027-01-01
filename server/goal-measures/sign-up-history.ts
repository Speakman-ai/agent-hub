/**
 * Takes back sign-up figures that were recorded for weeks with visits nobody measured.
 * The edge can report such visits days later, after an outage, when the history already has
 * a number for those days. The stored counts tell them from real figures.
 */
import type Database from 'better-sqlite3';
import { unmeasuredDays } from '../project-acquisition-store.js';
import { goalReadingsBetween, latestGoalReading, recordGoalGap } from '../project-goals-store.js';
import { listProductRuns, patchProductRun } from '../product-owner-store.js';
import type { GoalMeasure } from '../../shared/utils/projectGoals.js';
import { sourcePeriod } from '../../shared/utils/projectAcquisition.js';
import { SIGN_UP_MEASURES, VISIT_WINDOW_DAYS } from './visitor-sources.js';

const REASON = 'Some visits of that week were counted while sign-ups were not.';

/** `db` has to be the one of the active organization. */
export function correctSignUpHistory(
  db: Database.Database,
  orgId: string,
  projectId: string,
): void {
  const unmeasured = unmeasuredDays({ orgId, projectId });
  if (unmeasured.length === 0) return;
  const unknownAt = (at: number): boolean => {
    const { from, to } = sourcePeriod(VISIT_WINDOW_DAYS, at);
    return unmeasured.some((day) => day >= from && day <= to);
  };
  for (const key of SIGN_UP_MEASURES) {
    for (const { value, readAt } of goalReadingsBetween(db, projectId, key, '', '9999')) {
      if (value !== null && unknownAt(Date.parse(readAt))) {
        recordGoalGap(db, projectId, key, REASON, new Date(readAt));
      }
    }
  }
  for (const run of listProductRuns(projectId)) {
    if (run.measure_before === null || run.result_json || !run.measure_json) continue;
    const { source } = JSON.parse(run.measure_json) as GoalMeasure;
    if (!SIGN_UP_MEASURES.includes(source) || !run.epic_started_at) continue;
    // The week that counts is that of the reading, which can be older than the start.
    const readAt = run.measure_before_at
      ? [run.measure_before_at]
      : readingsAround(db, projectId, source, run.epic_started_at);
    if (readAt.some(unknownAt)) {
      patchProductRun(run.id, { measure_before: null, measure_before_at: null });
    }
  }
}

/**
 * For a baseline without the time it was read. It is of the day of the start or of the last
 * reading before, and when either is in doubt the baseline is.
 */
function readingsAround(
  db: Database.Database,
  projectId: string,
  source: string,
  startedAt: number,
): number[] {
  const last = latestGoalReading(db, projectId, source, new Date(startedAt).toISOString());
  return last ? [startedAt, Date.parse(last.readAt)] : [startedAt];
}
