/**
 * When a self-running project stopped its own automatic work, why and for how long:
 * a pause Agent Hub made, a spend cap, an owner who is gone. A pause a person made is
 * not one of these.
 *
 * `Project.autonomy` only says what holds now, so {@link noteAutomaticWorkStops} keeps
 * the rest. It is called for each project every minute by the `operations-reports` job,
 * and when a pause begins or ends.
 */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import { automaticWorkHolds, type AutomaticWorkStop } from './project-autonomy.js';
import type { Project } from './types.js';
import { DEPLOY_UNHEALTHY, PROJECT_PAUSED } from '../shared/utils/projectAutonomy.js';

export interface PastStop {
  /** A `pausedReason` of Agent Hub's, or the name a check gave. */
  reason: string;
  detail: string | null;
  startedAt: number;
  /** Null while it still holds. */
  endedAt: number | null;
}

/** Reasons Agent Hub pauses a project for. Any other text was typed by a person. */
const HUB_PAUSES: readonly string[] = [DEPLOY_UNHEALTHY];

/** What the project itself holds its automatic work for now. */
function ownStops(project: Project): Array<AutomaticWorkStop & { since?: number }> {
  return automaticWorkHolds(project).flatMap((hold) => {
    if (hold.reason !== PROJECT_PAUSED) return [hold];
    const { pausedReason, pausedAt } = project.autonomy!;
    if (!pausedReason || !HUB_PAUSES.includes(pausedReason)) return [];
    return [{ reason: pausedReason, detail: null, since: Date.parse(pausedAt ?? '') || undefined }];
  });
}

/** Records what began and what ended since the last call. */
export function noteAutomaticWorkStops(project: Project, now = Date.now()): void {
  const db = getDb();
  const holds = ownStops(project);
  db.transaction(() => {
    db.prepare(
      `UPDATE automatic_work_stops SET ended_at = ?
        WHERE project_id = ? AND ended_at IS NULL
          AND reason NOT IN (SELECT value FROM json_each(?))`,
    ).run(now, project.id, JSON.stringify(holds.map((h) => h.reason)));
    const begin = db.prepare(
      `INSERT INTO automatic_work_stops (id, project_id, reason, detail, started_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    for (const { reason, detail, since } of holds) {
      begin.run(randomUUID(), project.id, reason, detail, since ?? now);
    }
  })();
}

/** Stops that held at some time in [from, to), oldest first. */
export function listAutomaticWorkStops(projectId: string, from: number, to: number): PastStop[] {
  return getDb()
    .prepare(
      `SELECT reason, detail, started_at AS startedAt, ended_at AS endedAt
         FROM automatic_work_stops
        WHERE project_id = ? AND started_at < ? AND (ended_at IS NULL OR ended_at >= ?)
        ORDER BY started_at, rowid`,
    )
    .all(projectId, to, from) as PastStop[];
}

/** A new project with the same id has no past. */
export function deleteAutomaticWorkStops(projectId: string): void {
  getDb().prepare('DELETE FROM automatic_work_stops WHERE project_id = ?').run(projectId);
}
