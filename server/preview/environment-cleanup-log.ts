/** Recent actions of the environment sweep, readable by an admin view. */
import { getOrgsDb } from '../orgs.js';

export type EnvironmentCleanupOutcome = 'removed' | 'failed' | 'kept';

export interface EnvironmentCleanupEntry {
  /** `local`: container, volume and checkout on this host. `runner_job`: a fleet job. */
  kind: 'local' | 'runner_job';
  /** Runner ref, or the docker name of a resource without one. */
  ref: string;
  orgId: string | null;
  outcome: EnvironmentCleanupOutcome;
  /** Why it had no live owner, or why it was kept. */
  reason: string;
  /** The error of a failed removal. */
  detail: string | null;
}

export interface EnvironmentCleanupRecord extends EnvironmentCleanupEntry {
  attempts: number;
  firstAt: number;
  lastAt: number;
}

const KEEP_ROWS = 500;

export function recordEnvironmentCleanup(entry: EnvironmentCleanupEntry, now: number): void {
  const db = getOrgsDb();
  db.prepare(
    `INSERT INTO environment_cleanups
       (kind, ref, org_id, outcome, reason, detail, attempts, first_at, last_at)
     VALUES (@kind, @ref, @orgId, @outcome, @reason, @detail, 1, @now, @now)
     ON CONFLICT(kind, ref) DO UPDATE SET
       org_id = excluded.org_id, outcome = excluded.outcome, reason = excluded.reason,
       detail = excluded.detail, attempts = attempts + 1, last_at = excluded.last_at`,
  ).run({ ...entry, now });
  db.prepare(
    `DELETE FROM environment_cleanups WHERE rowid NOT IN
       (SELECT rowid FROM environment_cleanups ORDER BY last_at DESC, rowid DESC LIMIT ?)`,
  ).run(KEEP_ROWS);
}

/**
 * Settle the `failed` and `kept` local entries whose resource a complete
 * listing no longer shows: something else removed it.
 */
export function settleVanishedEnvironmentCleanups(present: ReadonlySet<string>, now: number): void {
  const db = getOrgsDb();
  const open = db
    .prepare(
      `SELECT ref, outcome FROM environment_cleanups WHERE kind = 'local' AND outcome != 'removed'`,
    )
    .all() as Array<{ ref: string; outcome: EnvironmentCleanupOutcome }>;
  for (const { ref, outcome } of open) {
    if (present.has(ref)) continue;
    if (outcome === 'kept') {
      db.prepare(`DELETE FROM environment_cleanups WHERE kind = 'local' AND ref = ?`).run(ref);
    } else {
      db.prepare(
        `UPDATE environment_cleanups SET outcome = 'removed', detail = 'gone by the next sweep',
           last_at = ? WHERE kind = 'local' AND ref = ?`,
      ).run(now, ref);
    }
  }
}

/** Newest first. */
export function listEnvironmentCleanups(limit = 100): EnvironmentCleanupRecord[] {
  return getOrgsDb()
    .prepare(
      `SELECT kind, ref, org_id AS orgId, outcome, reason, detail, attempts,
              first_at AS firstAt, last_at AS lastAt
         FROM environment_cleanups ORDER BY last_at DESC, rowid DESC LIMIT ?`,
    )
    .all(limit) as EnvironmentCleanupRecord[];
}
