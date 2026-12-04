/**
 * Machines whose user turned "Allow local sessions" off for this Hub.
 *
 * The desktop app closes its runner socket with
 * `DESKTOP_RUNNER_TURNED_OFF_REASON` when the user turns local sessions off.
 * Until that machine connects again, the Hub refuses turns for its sessions
 * instead of queueing or holding them. The SQLite store keeps that across a
 * Hub restart and reads the row on every decision, so more than one Hub
 * process over the same database agrees.
 *
 * A machine that is uninstalled never reconnects. Its row only makes its own
 * sessions refuse (they cannot run anyway), and rows older than
 * `DESKTOP_RUNNER_TURNED_OFF_MAX_AGE_DAYS` are ignored and pruned at boot.
 */
import type Database from 'better-sqlite3';

export const DESKTOP_RUNNER_TURNED_OFF_SCHEMA = `
CREATE TABLE IF NOT EXISTS desktop_runner_turned_off (
  owner_user_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  turned_off_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, machine_id)
);
`;

export const DESKTOP_RUNNER_TURNED_OFF_MAX_AGE_DAYS = 180;

export interface DesktopRunnerTurnedOffStore {
  add(userId: string, machineId: string): void;
  remove(userId: string, machineId: string): void;
  has(userId: string, machineId: string): boolean;
}

/** Process-local store; the registry's default until the Hub attaches SQLite. */
export class MemoryTurnedOffStore implements DesktopRunnerTurnedOffStore {
  readonly #keys = new Set<string>();
  add(userId: string, machineId: string): void {
    this.#keys.add(`${userId}\0${machineId}`);
  }
  remove(userId: string, machineId: string): void {
    this.#keys.delete(`${userId}\0${machineId}`);
  }
  has(userId: string, machineId: string): boolean {
    return this.#keys.has(`${userId}\0${machineId}`);
  }
}

export class SqliteTurnedOffStore implements DesktopRunnerTurnedOffStore {
  readonly #db: Database.Database;
  readonly #now: () => Date;
  readonly #maxAgeMs: number;

  constructor(db: Database.Database, opts: { now?: () => Date; maxAgeDays?: number } = {}) {
    db.exec(DESKTOP_RUNNER_TURNED_OFF_SCHEMA);
    this.#db = db;
    this.#now = opts.now ?? (() => new Date());
    this.#maxAgeMs = (opts.maxAgeDays ?? DESKTOP_RUNNER_TURNED_OFF_MAX_AGE_DAYS) * 86_400_000;
    this.prune();
  }

  #cutoff(): string {
    return new Date(this.#now().getTime() - this.#maxAgeMs).toISOString();
  }

  add(userId: string, machineId: string): void {
    this.#db
      .prepare(
        `INSERT INTO desktop_runner_turned_off (owner_user_id, machine_id, turned_off_at)
         VALUES (?, ?, ?)
         ON CONFLICT(owner_user_id, machine_id) DO UPDATE SET turned_off_at = excluded.turned_off_at`,
      )
      .run(userId, machineId, this.#now().toISOString());
  }

  remove(userId: string, machineId: string): void {
    this.#db
      .prepare('DELETE FROM desktop_runner_turned_off WHERE owner_user_id = ? AND machine_id = ?')
      .run(userId, machineId);
  }

  has(userId: string, machineId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 FROM desktop_runner_turned_off
          WHERE owner_user_id = ? AND machine_id = ? AND turned_off_at >= ?`,
      )
      .get(userId, machineId, this.#cutoff());
    return row !== undefined;
  }

  /** Delete rows past the age limit. Returns how many went. */
  prune(): number {
    return this.#db
      .prepare('DELETE FROM desktop_runner_turned_off WHERE turned_off_at < ?')
      .run(this.#cutoff()).changes;
  }
}
