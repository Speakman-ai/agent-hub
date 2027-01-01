/** Rows of `project-acquisition-schema.ts`. */
import { getOrgsDb } from './orgs.js';
import type { ProjectKey } from './preview/production-domains-store.js';
import type { SourceKind, VisitBatch } from './visit-counter/visit-wire.js';

/** Counts are kept this long. */
export const VISIT_RETENTION_DAYS = 400;
/** Names kept per app and day. The edge has a limit too, but per batch. */
export const MAX_NAMES_PER_DAY = 1_000;

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const oldestDay = (now: number): string => utcDay(now - VISIT_RETENTION_DAYS * DAY_MS);

export interface StoredSourceCount {
  day: string;
  kind: SourceKind;
  name: string;
  visits: number;
  signUps: number | null;
}

/**
 * Add a report of the edge to the counts, once per batch id. What is about no known app,
 * or a day that is too old or not yet begun, is left out. False: it was counted before.
 */
export function recordVisitBatch(batch: VisitBatch, now = Date.now()): boolean {
  const db = getOrgsDb();
  // Only projects with the self-running option ever get an address.
  const isApp = db
    .prepare('SELECT 1 FROM production_addresses WHERE org_id = ? AND project_id = ?')
    .pluck();
  const known = (r: { org: string; project: string; day: string }) =>
    r.day >= oldestDay(now) && r.day <= utcDay(now + DAY_MS) && !!isApp.get(r.org, r.project);
  const room = (table: 'visit_counts' | 'visit_landings', name: 'name' | 'page') => {
    const has = db
      .prepare(
        `SELECT COUNT(*) < ${MAX_NAMES_PER_DAY} OR SUM(${name} = @name) > 0 FROM ${table}
          WHERE org_id = @org AND project_id = @project AND day = @day`,
      )
      .pluck();
    return (r: { org: string; project: string; day: string }, text: string): boolean =>
      has.get({ org: r.org, project: r.project, day: r.day, name: text }) === 1;
  };
  const roomForSource = room('visit_counts', 'name');
  const roomForPage = room('visit_landings', 'page');
  const addSource = db.prepare(
    `INSERT INTO visit_counts (org_id, project_id, day, kind, name, visits, sign_ups)
     VALUES (@org, @project, @day, @kind, @name, @visits, @signUps)
     ON CONFLICT DO UPDATE SET
       visits = visits + excluded.visits,
       -- Null stays null: some visits of the day were not measured.
       sign_ups = sign_ups + excluded.sign_ups`,
  );
  const addLanding = db.prepare(
    `INSERT INTO visit_landings (org_id, project_id, day, page, visits)
     VALUES (@org, @project, @day, @page, @visits)
     ON CONFLICT DO UPDATE SET visits = visits + excluded.visits`,
  );
  return db
    .transaction(() => {
      const isNew = db
        .prepare('INSERT OR IGNORE INTO visit_batches (id, received_at) VALUES (?, ?)')
        .run(batch.id, now).changes;
      if (!isNew) return false;
      for (const row of batch.sources.filter(known)) {
        const kept = roomForSource(row, row.name) ? row : { ...row, kind: 'other', name: '' };
        addSource.run(kept);
      }
      for (const row of batch.landings.filter(known)) {
        addLanding.run(roomForPage(row, row.page) ? row : { ...row, page: '' });
      }
      db.prepare(
        `INSERT INTO visit_apps (org_id, project_id, counted_until)
         SELECT org_id, project_id, @now FROM visit_counts
          WHERE true GROUP BY org_id, project_id
         ON CONFLICT DO UPDATE SET counted_until = @now`,
      ).run({ now });
      return true;
    })
    .immediate();
}

/** From one UTC day to another, both included. */
export const sourceCounts = (key: ProjectKey, from: string, to: string): StoredSourceCount[] =>
  getOrgsDb()
    .prepare(
      `SELECT day, kind, name, visits, sign_ups AS signUps FROM visit_counts
        WHERE org_id = ? AND project_id = ? AND day BETWEEN ? AND ?`,
    )
    .all(key.orgId, key.projectId, from, to) as StoredSourceCount[];

/** Days with visits whose sign-ups were not measured, oldest first. */
export const unmeasuredDays = (key: ProjectKey): string[] =>
  getOrgsDb()
    .prepare(
      `SELECT DISTINCT day FROM visit_counts
        WHERE org_id = ? AND project_id = ? AND sign_ups IS NULL ORDER BY day`,
    )
    .pluck()
    .all(key.orgId, key.projectId) as string[];

export const landingCounts = (
  key: ProjectKey,
  from: string,
  to: string,
): Array<{ day: string; page: string; visits: number }> =>
  getOrgsDb()
    .prepare(
      `SELECT day, page, visits FROM visit_landings
        WHERE org_id = ? AND project_id = ? AND day BETWEEN ? AND ?`,
    )
    .all(key.orgId, key.projectId, from, to) as Array<{
    day: string;
    page: string;
    visits: number;
  }>;

export interface VisitApp {
  signUpPath: string | null;
  signUpProblem: string | null;
  /** When the edge last reported, epoch ms. Null while the app was never visited. */
  countedUntil: number | null;
}

export const getVisitApp = (key: ProjectKey): VisitApp | null =>
  (getOrgsDb()
    .prepare(
      `SELECT sign_up_path AS signUpPath, sign_up_problem AS signUpProblem,
              counted_until AS countedUntil
         FROM visit_apps WHERE org_id = ? AND project_id = ?`,
    )
    .get(key.orgId, key.projectId) as VisitApp | undefined) ?? null;

export function saveSignUpPage(
  key: ProjectKey,
  page: { path: string | null; problem: string | null },
): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO visit_apps (org_id, project_id, sign_up_path, sign_up_problem)
       VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET sign_up_path = excluded.sign_up_path,
                                 sign_up_problem = excluded.sign_up_problem`,
    )
    .run(key.orgId, key.projectId, page.path, page.problem);
}

const TABLES = ['visit_counts', 'visit_landings', 'visit_apps'] as const;

/** Everything of a deleted project. */
export function forgetProjectVisits(key: ProjectKey): void {
  const db = getOrgsDb();
  for (const table of TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE org_id = ? AND project_id = ?`).run(
      key.orgId,
      key.projectId,
    );
  }
}

export function deleteOldVisits(now = Date.now()): void {
  const db = getOrgsDb();
  db.prepare('DELETE FROM visit_counts WHERE day < ?').run(oldestDay(now));
  db.prepare('DELETE FROM visit_landings WHERE day < ?').run(oldestDay(now));
  db.prepare('DELETE FROM visit_batches WHERE received_at < ?').run(
    now - VISIT_RETENTION_DAYS * DAY_MS,
  );
}
