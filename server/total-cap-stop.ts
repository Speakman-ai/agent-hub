/**
 * Whether a project's monthly total cap was reached, once and for the month.
 *
 * The figure it goes by can fall: a larger app that joins the machine takes over
 * part of the day's cost, and an AWS bill can come in under the estimate. Without
 * a record automatic work would start again although nobody raised the cap. The
 * stop ends when the month does, or when a person sets a cap above the one that
 * was reached or removes it.
 */
import { getDb } from './db.js';
import { capReached } from './project-spend-limit.js';

/** `monthStart` as an ISO time. Records the stop when `spentUsd` reaches the cap. */
export function totalCapReached(
  projectId: string,
  monthStart: string,
  capUsd: number | null,
  spentUsd: number,
): boolean {
  if (capUsd === null) return false;
  const reachedCap = getDb()
    .prepare('SELECT cap_usd FROM total_cap_stops WHERE project_id = ? AND month_start = ?')
    .pluck()
    .get(projectId, monthStart) as number | undefined;
  if (reachedCap !== undefined && capUsd <= reachedCap) return true;
  if (!capReached(spentUsd, capUsd)) return false;
  getDb()
    .prepare(
      'INSERT OR REPLACE INTO total_cap_stops (project_id, month_start, cap_usd) VALUES (?, ?, ?)',
    )
    .run(projectId, monthStart, capUsd);
  return true;
}

export function deleteTotalCapStops(projectId: string): void {
  getDb().prepare('DELETE FROM total_cap_stops WHERE project_id = ?').run(projectId);
}
