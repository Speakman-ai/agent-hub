/** Rows of the product owner (`product-owner-schema.ts`). No decisions: those are in `product-owner.ts`. */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import type { ProductRunRow } from './product-owner-schema.js';
import { latestGoalReading, measureKey } from './project-goals-store.js';
import type { GoalMeasure } from '../shared/utils/projectGoals.js';

export const OPEN_RUN_STATES = ['planning', 'starting', 'waiting'] as const;
const OPEN = OPEN_RUN_STATES.map((s) => `'${s}'`).join(',');

export const getProductRun = (id: string): ProductRunRow | null =>
  (getDb().prepare('SELECT * FROM product_owner_runs WHERE id = ?').get(id) as
    | ProductRunRow
    | undefined) ?? null;

/** The run that is under way. There is at most one per project. */
export const openProductRun = (projectId: string): ProductRunRow | null =>
  (getDb()
    .prepare(`SELECT * FROM product_owner_runs WHERE project_id = ? AND state IN (${OPEN})`)
    .get(projectId) as ProductRunRow | undefined) ?? null;

/** Newest first. */
export const listProductRuns = (projectId: string, limit = 200): ProductRunRow[] =>
  getDb()
    .prepare(
      `SELECT * FROM product_owner_runs WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, limit) as ProductRunRow[];

export function insertProductRun(
  row: Pick<ProductRunRow, 'project_id' | 'trigger' | 'created_at'> & Partial<ProductRunRow>,
): ProductRunRow {
  const full = { id: randomUUID(), state: 'planning', ...row };
  const columns = Object.keys(full);
  getDb()
    .prepare(
      `INSERT INTO product_owner_runs (${columns.join(', ')})
       VALUES (${columns.map((c) => `@${c}`).join(', ')})`,
    )
    .run(full);
  return getProductRun(full.id)!;
}

/** Writes the given columns. Names come from the code, never from input. */
export function patchProductRun(id: string, patch: Partial<Omit<ProductRunRow, 'id'>>): void {
  const columns = Object.keys(patch);
  getDb()
    .prepare(
      `UPDATE product_owner_runs SET ${columns.map((c) => `${c} = @${c}`).join(', ')}
        WHERE id = @_id`,
    )
    .run({ ...patch, _id: id });
}

/** The run this session is planning for now, with nobody there to answer it. */
export const productPlannedIn = (sessionId: string | null | undefined): ProductRunRow | null =>
  sessionId
    ? ((getDb()
        .prepare(`SELECT * FROM product_owner_runs WHERE session_id = ? AND state = 'planning'`)
        .get(sessionId) as ProductRunRow | undefined) ?? null)
    : null;

/**
 * The epic of a run starts now, whoever starts it. Stored here and not when the run is next
 * looked at, which can be days later: by then the epic may have moved its own measure.
 */
export function stampProductEpicStart(epicId: string, now = Date.now()): void {
  const db = getDb();
  const run = db
    .prepare(
      `SELECT * FROM product_owner_runs
        WHERE epic_id = ? AND state IN ('starting','waiting') AND epic_started_at IS NULL`,
    )
    .get(epicId) as ProductRunRow | undefined;
  if (!run) return;
  const measure = run.measure_json ? (JSON.parse(run.measure_json) as GoalMeasure) : null;
  const before =
    measure &&
    latestGoalReading(db, run.project_id, measureKey(measure), new Date(now).toISOString());
  const value = before?.value ?? null;
  patchProductRun(run.id, {
    ...{ epic_started_at: now, measure_before: value },
    measure_before_at: before && value !== null ? Date.parse(before.readAt) : null,
    measure_before_basis: value === null ? null : before!.basis,
  });
}

export interface CompletedEpicRow {
  epic_id: string;
  project_id: string;
  completed_at: number;
  run_id: string | null;
}

export const completedEpics = (projectId: string): CompletedEpicRow[] =>
  getDb()
    .prepare('SELECT * FROM product_owner_epics WHERE project_id = ? ORDER BY completed_at')
    .all(projectId) as CompletedEpicRow[];

export function noteCompletedEpic(projectId: string, epicId: string, now: number): void {
  getDb()
    .prepare(
      `INSERT INTO product_owner_epics (epic_id, project_id, completed_at) VALUES (?, ?, ?)
       ON CONFLICT(epic_id) DO NOTHING`,
    )
    .run(epicId, projectId, now);
}

/** It got open tickets again before anything followed it. */
export const forgetCompletedEpic = (epicId: string): void =>
  void getDb()
    .prepare('DELETE FROM product_owner_epics WHERE epic_id = ? AND run_id IS NULL')
    .run(epicId);

/** This run follows every completion that was waiting. */
export const claimCompletedEpics = (projectId: string, runId: string): void =>
  void getDb()
    .prepare('UPDATE product_owner_epics SET run_id = ? WHERE project_id = ? AND run_id IS NULL')
    .run(runId, projectId);

/** Since when the schedule counts: from the first time the project was looked at. */
export function productOwnerSince(projectId: string, now: number): number {
  const db = getDb();
  db.prepare(
    'INSERT INTO product_owner_projects (project_id, since) VALUES (?, ?) ON CONFLICT DO NOTHING',
  ).run(projectId, now);
  return db
    .prepare('SELECT since FROM product_owner_projects WHERE project_id = ?')
    .pluck()
    .get(projectId) as number;
}

export function deleteProductOwnerRows(projectId: string): void {
  for (const table of [
    'product_owner_runs',
    'product_owner_epics',
    'product_owner_projects',
  ] as const) {
    getDb().prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
}
