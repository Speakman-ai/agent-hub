/**
 * Machines a person detached from a project: their section is gone from that
 * project's sidebar and the sessions that ran there are listed under Cloud.
 *
 * Per person and per project, kept in SQLite so every Hub process over the
 * same database agrees and a restart keeps it. A machine that connects with
 * a folder linked to the project is back in it, so the project's runner list
 * clears the row then (see `routes/desktop-runners.ts`).
 */
import type Database from 'better-sqlite3';

export const DESKTOP_RUNNER_DETACHED_SCHEMA = `
CREATE TABLE IF NOT EXISTS desktop_runner_project_detached (
  owner_user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  detached_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, project_id, machine_id)
);
`;

export interface DetachedMachinesStore {
  add(userId: string, projectId: string, machineId: string): void;
  remove(userId: string, projectId: string, machineId: string): void;
  list(userId: string, projectId: string): string[];
}

export class MemoryDetachedMachinesStore implements DetachedMachinesStore {
  readonly #rows = new Map<string, Set<string>>();
  add(userId: string, projectId: string, machineId: string): void {
    const key = `${userId}\0${projectId}`;
    const set = this.#rows.get(key) ?? new Set<string>();
    set.add(machineId);
    this.#rows.set(key, set);
  }
  remove(userId: string, projectId: string, machineId: string): void {
    this.#rows.get(`${userId}\0${projectId}`)?.delete(machineId);
  }
  list(userId: string, projectId: string): string[] {
    return [...(this.#rows.get(`${userId}\0${projectId}`) ?? [])];
  }
}

export class SqliteDetachedMachinesStore implements DetachedMachinesStore {
  readonly #db: Database.Database;
  readonly #now: () => Date;

  constructor(db: Database.Database, opts: { now?: () => Date } = {}) {
    db.exec(DESKTOP_RUNNER_DETACHED_SCHEMA);
    this.#db = db;
    this.#now = opts.now ?? (() => new Date());
  }

  add(userId: string, projectId: string, machineId: string): void {
    this.#db
      .prepare(
        `INSERT INTO desktop_runner_project_detached (owner_user_id, project_id, machine_id, detached_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_user_id, project_id, machine_id) DO UPDATE SET detached_at = excluded.detached_at`,
      )
      .run(userId, projectId, machineId, this.#now().toISOString());
  }

  remove(userId: string, projectId: string, machineId: string): void {
    this.#db
      .prepare(
        `DELETE FROM desktop_runner_project_detached
          WHERE owner_user_id = ? AND project_id = ? AND machine_id = ?`,
      )
      .run(userId, projectId, machineId);
  }

  list(userId: string, projectId: string): string[] {
    return (
      this.#db
        .prepare(
          `SELECT machine_id FROM desktop_runner_project_detached
            WHERE owner_user_id = ? AND project_id = ? ORDER BY machine_id`,
        )
        .all(userId, projectId) as Array<{ machine_id: string }>
    ).map((r) => r.machine_id);
  }
}
