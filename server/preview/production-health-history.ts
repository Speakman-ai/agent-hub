/**
 * How a production app has been: whether it was up in each minute of the last week, how
 * often its containers were started again, and what it used of its size.
 *
 * Everything is the platform's own. The supervisor notes the state of the version
 * visitors get, and its host measures the containers. Nothing here asks AWS.
 */
import type { ProductionAppUsage } from '../finalize/production-job-wire.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import type { ProductionHealthWire } from '../../shared/utils/productionHealth.js';
import { PRODUCTION_APP_SIZES } from './production-app-size.js';
import {
  getCurrentInstanceId,
  getInstance,
  type ProductionInstance,
} from './production-environment-store.js';

const MINUTE = 60_000;
const DAY_MINUTES = 24 * 60;
export const KEPT_MINUTES = 7 * DAY_MINUTES;
/** One point of the chart. */
const POINT_MINUTES = 10;
/** Hosts measure once a minute. Older figures say nothing about now. */
export const FIGURES_FRESH_MS = 5 * MINUTE;

const minuteOf = (ms: number): number => Math.floor(ms / MINUTE);

const isCurrent = (i: ProductionInstance): boolean =>
  getCurrentInstanceId(i.orgId, i.projectId) === i.id;

/** The first minute that counts is one in which it was up. */
function wasEverUp(i: ProductionInstance): boolean {
  return !!getOrgsDb()
    .prepare(
      'SELECT 1 FROM production_minutes WHERE org_id = ? AND project_id = ? AND up IS NOT NULL',
    )
    .get(i.orgId, i.projectId);
}

/** 1 or 0, or null when this moment does not count. */
function upNow(i: ProductionInstance): 0 | 1 | null {
  if (i.state === 'live') return 1;
  // Stopped by a person, or nobody knows whether it runs.
  if (i.stopRequestedAt !== null || i.reason === 'production_host_unreachable') return null;
  // An app that is on its way up for the first time is not down.
  return wasEverUp(i) ? 0 : null;
}

/** Called at each round of the supervisor for the version visitors of an app get. */
export function noteAppState(i: ProductionInstance, now: number): void {
  const up = upNow(i);
  if (up === null) return;
  const db = getOrgsDb();
  db.prepare(
    `INSERT INTO production_minutes (org_id, project_id, minute, up) VALUES (?, ?, ?, ?)
     ON CONFLICT(org_id, project_id, minute) DO UPDATE SET
       up = MIN(COALESCE(up, excluded.up), excluded.up)`,
  ).run(i.orgId, i.projectId, minuteOf(now), up);
  db.prepare(
    'DELETE FROM production_minutes WHERE org_id = ? AND project_id = ? AND minute <= ?',
  ).run(i.orgId, i.projectId, minuteOf(now) - KEPT_MINUTES);
}

/** `seen` is the total of its host now, `i` has the one before. */
export function noteRestarts(
  i: ProductionInstance,
  seen: { since: number; total: number },
  now: number,
): void {
  // Another host, or an agent that was started again, counts from 0.
  const before = seen.since === i.restartedSince ? i.restartedTotal : 0;
  const restarts = seen.total - before;
  if (restarts <= 0 || !isCurrent(i)) return;
  getOrgsDb()
    .prepare(
      `INSERT INTO production_minutes (org_id, project_id, minute, up, restarts)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(org_id, project_id, minute) DO UPDATE SET
         restarts = restarts + excluded.restarts`,
    )
    .run(i.orgId, i.projectId, minuteOf(now), upNow(i), restarts);
}

export function noteUsage(i: ProductionInstance, usage: ProductionAppUsage, now: number): void {
  if (!isCurrent(i)) return;
  getOrgsDb()
    .prepare(
      `INSERT INTO production_minutes
         (org_id, project_id, minute, up, cpus, memory_mib, disk_mib)
       VALUES (@orgId, @projectId, @minute, @up, @cpus, @memoryMib, @diskMib)
       ON CONFLICT(org_id, project_id, minute) DO UPDATE SET
         cpus = excluded.cpus, memory_mib = excluded.memory_mib,
         disk_mib = COALESCE(excluded.disk_mib, disk_mib)`,
    )
    .run({
      ...{ orgId: i.orgId, projectId: i.projectId, minute: minuteOf(now) },
      ...{ up: upNow(i), cpus: usage.cpus, memoryMib: usage.memoryMib },
      diskMib: usage.diskMib,
    });
}

/** From a request body. Null when it is not a list of figures. */
export function parseUsage(raw: unknown): ProductionAppUsage[] | null {
  const apps = (raw as { apps?: unknown } | null)?.apps;
  if (!Array.isArray(apps) || apps.length > 1000) return null;
  const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  return apps.flatMap((a: Partial<ProductionAppUsage> | null) =>
    typeof a?.instanceId === 'string' && amount(a.cpus) && amount(a.memoryMib)
      ? [
          {
            ...{ instanceId: a.instanceId, cpus: a.cpus, memoryMib: a.memoryMib },
            diskMib: amount(a.diskMib) ? a.diskMib : null,
          },
        ]
      : [],
  );
}

/** When its host last sent what the app uses, or null. */
export function lastFiguresAt(orgId: string, projectId: string): number | null {
  const minute = getOrgsDb()
    .prepare(
      `SELECT MAX(minute) FROM production_minutes
        WHERE org_id = ? AND project_id = ? AND cpus IS NOT NULL`,
    )
    .pluck()
    .get(orgId, projectId) as number | null;
  return minute === null ? null : minute * MINUTE;
}

export function readProductionHealth(
  projectId: string,
  now = Date.now(),
  orgId = getActiveOrgId(),
): ProductionHealthWire {
  const db = getOrgsDb();
  const currentId = getCurrentInstanceId(orgId, projectId);
  const i = currentId ? getInstance(currentId) : null;
  const since = (minutes: number): number => minuteOf(now) - minutes;
  const over = (minutes: number) =>
    db
      .prepare(
        `SELECT AVG(up) AS up, COALESCE(SUM(restarts), 0) AS restarts FROM production_minutes
          WHERE org_id = ? AND project_id = ? AND minute > ?`,
      )
      .get(orgId, projectId, since(minutes)) as { up: number | null; restarts: number };
  const day = over(DAY_MINUTES);
  const week = over(KEPT_MINUTES);
  const running = i !== null && i.endedAt === null && i.stopRequestedAt === null;
  const latest = db
    .prepare(
      `SELECT minute, cpus, memory_mib AS memoryMib FROM production_minutes
        WHERE org_id = ? AND project_id = ? AND cpus IS NOT NULL ORDER BY minute DESC LIMIT 1`,
    )
    .get(orgId, projectId) as { minute: number; cpus: number; memoryMib: number } | undefined;
  const fresh = running && latest && now - latest.minute * MINUTE <= FIGURES_FRESH_MS;
  // Measured less often than the others.
  const diskMib = db
    .prepare(
      `SELECT disk_mib FROM production_minutes
        WHERE org_id = ? AND project_id = ? AND minute > ? AND disk_mib IS NOT NULL
        ORDER BY minute DESC LIMIT 1`,
    )
    .pluck()
    .get(orgId, projectId, since(POINT_MINUTES)) as number | undefined;
  const points = db
    .prepare(
      `SELECT (minute / ${POINT_MINUTES}) * ${POINT_MINUTES} * ${MINUTE} AS at, MIN(up) AS up,
              AVG(cpus) AS cpus, AVG(memory_mib) AS memoryMib, AVG(disk_mib) AS diskMib
         FROM production_minutes
        WHERE org_id = ? AND project_id = ? AND minute > ?
        GROUP BY minute / ${POINT_MINUTES} ORDER BY 1`,
    )
    .all(orgId, projectId, since(DAY_MINUTES)) as Array<
    Omit<ProductionHealthWire['history'][number], 'up'> & { up: number | null }
  >;
  return {
    state: i?.state ?? null,
    stopping: i !== null && i.stopRequestedAt !== null && i.endedAt === null,
    detail: i?.detail ?? null,
    commit: i?.commitSha ?? null,
    liveSince: i?.liveSince ?? null,
    size: i && { name: i.size, ...PRODUCTION_APP_SIZES[i.size] },
    now: fresh
      ? {
          ...{ at: latest.minute * MINUTE, cpus: latest.cpus, memoryMib: latest.memoryMib },
          diskMib: diskMib ?? null,
        }
      : null,
    day: { uptime: day.up, restarts: day.restarts },
    week: { uptime: week.up, restarts: week.restarts },
    history: points.map((p) => ({ ...p, up: p.up !== 0 })),
  };
}
