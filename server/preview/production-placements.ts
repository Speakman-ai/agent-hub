/**
 * Which machine each reservation was on, and when. `host_id` of a reservation is
 * only where it is now: a move overwrites it, and machine hours worked out from it
 * would change for days that are long over.
 */
import { getOrgsDb } from '../orgs.js';

export interface ProductionPlacement {
  hostId: string;
  /** Within the asked period. */
  from: number;
  to: number;
}

/**
 * Bring the history up to the reservations as they are at `now`. Called in the same
 * transaction as every change of a reservation's host or release. The first machine
 * of a reservation counts from when it was reserved.
 */
export function recordPlacements(now: number): void {
  const db = getOrgsDb();
  db.prepare(
    `UPDATE production_pool_placements AS p
        SET left_at = COALESCE(
              (SELECT r.released_at FROM production_pool_reservations r
                WHERE r.id = p.reservation_id), @now)
      WHERE p.left_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM production_pool_reservations r
         WHERE r.id = p.reservation_id AND r.released_at IS NULL AND r.host_id = p.host_id)`,
  ).run({ now });
  db.prepare(
    `INSERT INTO production_pool_placements (reservation_id, host_id, placed_at, left_at)
     SELECT r.id, r.host_id, IIF(h.reservation_id IS NULL, r.reserved_at, @now), r.released_at
       FROM production_pool_reservations r
       LEFT JOIN (SELECT reservation_id, MAX(left_at IS NULL) AS open
                    FROM production_pool_placements GROUP BY reservation_id) h
         ON h.reservation_id = r.id
      WHERE r.host_id IS NOT NULL
        AND (h.reservation_id IS NULL OR (r.released_at IS NULL AND h.open = 0))`,
  ).run({ now });
}

/** Every stay on a machine that overlaps [from, to). A machine appears once per stay. */
export function listProductionPlacements(
  from: number,
  to: number,
  now = Date.now(),
): ProductionPlacement[] {
  const end = Math.min(to, now);
  if (end <= from) return [];
  return getOrgsDb()
    .prepare(
      `SELECT host_id AS hostId, MAX(placed_at, @from) AS "from",
              MIN(COALESCE(left_at, @end), @end) AS "to"
         FROM production_pool_placements
        WHERE placed_at < @end AND (left_at IS NULL OR left_at > @from)`,
    )
    .all({ from, end }) as ProductionPlacement[];
}
