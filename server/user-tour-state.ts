/**
 * Per-user product tour progress (see `user-tour-state-schema.ts`). The client
 * owns the tour definitions; the server only remembers what each user saw.
 */
import { getOrgsDb } from './orgs.js';

export type TourStatus = 'completed' | 'dismissed';

export interface UserTourState {
  tourId: string;
  status: TourStatus;
  version: number;
  completedParts: string[];
  updatedAt: string;
}

interface Row {
  tour_id: string;
  status: TourStatus;
  version: number;
  completed_parts_json: string;
  updated_at: string;
}

function parseParts(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

function toState(row: Row): UserTourState {
  return {
    tourId: row.tour_id,
    status: row.status,
    version: row.version,
    completedParts: parseParts(row.completed_parts_json),
    updatedAt: row.updated_at,
  };
}

export function listUserTourStates(userId: string): UserTourState[] {
  const rows = getOrgsDb()
    .prepare(
      `SELECT tour_id, status, version, completed_parts_json, updated_at
         FROM user_tour_state WHERE user_id = ? ORDER BY tour_id`,
    )
    .all(userId) as Row[];
  return rows.map(toState);
}

export function putUserTourState(
  userId: string,
  tourId: string,
  input: { status: TourStatus; version: number; completedParts: string[] },
): UserTourState {
  const parts = [...new Set(input.completedParts)].sort();
  const db = getOrgsDb();
  db.prepare(
    `INSERT INTO user_tour_state (user_id, tour_id, status, version, completed_parts_json, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(user_id, tour_id) DO UPDATE SET
       status = excluded.status,
       version = excluded.version,
       completed_parts_json = excluded.completed_parts_json,
       updated_at = excluded.updated_at`,
  ).run(userId, tourId, input.status, input.version, JSON.stringify(parts));
  const row = db
    .prepare(
      `SELECT tour_id, status, version, completed_parts_json, updated_at
         FROM user_tour_state WHERE user_id = ? AND tour_id = ?`,
    )
    .get(userId, tourId) as Row;
  return toState(row);
}
