/**
 * What the Costs page shows, on projects of their own:
 *
 *   - `month`: five weeks of model runs, some for two epics, an app and a database
 *     for the last 20 days, AWS figures for the days that settled, and two deploys;
 *   - `warned` and `capped`: 82% and all of a monthly total cap, spent today.
 *
 * Rows are written directly: a preview is a second Hub, which has no production
 * hosts and never syncs AWS. `month` and `capped` share one machine.
 */
import { randomUUID } from 'node:crypto';
import config from '../config.js';
import { getDb } from '../db.js';
import { recordEpicStart } from '../epic-plan-approval.js';
import { isInfraDbInitialized } from '../infra/infra-db.js';
import { replaceProductionCosts, type ProductionCostRow } from '../infra/production-cost-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { PRODUCTION_APP_SIZES } from '../preview/production-app-size.js';
import { recordPlacements } from '../preview/production-placements.js';
import { newDatabaseName, newPassword } from '../preview/production-database-sql.js';
import {
  getProjectDatabase,
  insertDatabase,
  patchDatabase,
} from '../preview/production-database-store.js';
import { DAY_MS, HOUR_MS, utcDay } from '../production-costs.js';
import { findProject } from '../project-model.js';

export type SeedCosts = 'month' | 'warned' | 'capped';

export const COST_EPICS = { person: 'Online ordering', agent: 'Faster start page' };
/** Used by the seeds of `warned` and `capped`. */
export const SEEDED_TOTAL_CAP_USD = 50;

function run(projectId: string, usd: number | null, at: number, epicId: string | null = null) {
  getDb()
    .prepare(
      `INSERT INTO model_spend_turns
         (turn_id, project_id, epic_id, session_id, agent_id, engine, cost_usd, recorded_at)
       VALUES (?, ?, ?, ?, ?, 'claude-code', ?, ?)`,
    )
    .run(
      ...[randomUUID(), projectId, epicId, `${projectId}-earlier-session`, `${projectId}-dev`],
      ...[usd, new Date(at).toISOString().slice(0, 19).replace('T', ' ')],
    );
}

/** A place on the hosts, reserved since `at`. */
function place(projectId: string, at: number): void {
  const { cpus, memoryMib, diskGib } = PRODUCTION_APP_SIZES.small;
  getOrgsDb()
    .prepare(
      `INSERT OR IGNORE INTO production_pool_reservations
         (id, org_id, project_id, slot, size, cpus, memory_mib, disk_gib, host_id, reserved_at)
       VALUES (?, ?, ?, 'live', 'small', ?, ?, ?, ?, ?)`,
    )
    .run(
      ...[`fixture-${projectId}`, getActiveOrgId(), projectId, cpus, memoryMib, diskGib],
      ...['fixture-costs-host', at],
    );
  recordPlacements(at);
}

function database(projectId: string, at: number): void {
  const orgId = getActiveOrgId();
  if (getProjectDatabase(orgId, projectId)) return;
  const id = randomUUID();
  insertDatabase({
    ...{ id, orgId, projectId, name: newDatabaseName(), password: newPassword(), now: at },
    limitBytes: 5 * 1024 ** 3,
  });
  const bytes = 640 * 1024 ** 2;
  patchDatabase(id, { state: 'ready', readyAt: at, sizeBytes: bytes, storedBytes: bytes });
}

/** Once, after the project's epics were made. */
export function seedProjectCosts(
  projectId: string,
  ownerUserId: string | null,
  kind: SeedCosts,
  now = Date.now(),
): void {
  // Not in config.json: a preview never syncs, and only this seed has AWS figures.
  if (kind === 'month' && !config.productionCostProjectId) {
    Object.defineProperty(config, 'productionCostProjectId', {
      value: projectId,
      writable: true,
      configurable: true,
    });
  }
  const known = getDb()
    .prepare('SELECT 1 FROM model_spend_turns WHERE project_id = ? LIMIT 1')
    .get(projectId);
  if (known) return;
  if (kind !== 'month') {
    run(projectId, SEEDED_TOTAL_CAP_USD * (kind === 'capped' ? 1 : 0.82), now);
    if (kind === 'capped') place(projectId, now - 2 * HOUR_MS);
    return;
  }

  const project = findProject(projectId)!;
  const epicId = (name: string) =>
    getDb()
      .prepare(
        `SELECT e.id FROM kanban_epics e JOIN kanban_boards b ON b.id = e.board_id
          WHERE b.project_id = ? AND e.name = ?`,
      )
      .pluck()
      .get(projectId, name) as string;
  const [byPerson, byAgent] = [epicId(COST_EPICS.person), epicId(COST_EPICS.agent)];
  recordEpicStart(project, byPerson, { approvedBy: ownerUserId });
  recordEpicStart(project, byAgent, {
    agent: { agentId: `${projectId}-dev`, sessionId: `${projectId}-earlier-session` },
  });
  for (let day = 0; day < 35; day++) {
    const at = now - day * DAY_MS;
    run(projectId, 1.2 + (day % 5) * 0.8, at, byPerson);
    if (day % 3 === 0) run(projectId, 0.9, at, byAgent);
    run(projectId, 0.35, at);
  }
  // No cost and no tokens, so it counts at the fixed estimate.
  run(projectId, null, now);

  const since = now - 20 * DAY_MS;
  place(projectId, since);
  database(projectId, since);
  if (isInfraDbInitialized()) {
    const rows: ProductionCostRow[] = [];
    for (let day = 1; day <= 30; day++) {
      const at = utcDay(now - day * DAY_MS);
      rows.push({ day: at, part: 'hosting', amountUsd: 4.9 + (day % 3) * 0.1 });
      rows.push({ day: at, part: 'database', amountUsd: 3.4 });
    }
    // The newest are stored too, and not used before they have settled.
    replaceProductionCosts(
      projectId,
      { startDay: utcDay(now - 30 * DAY_MS), endDay: utcDay(now) },
      rows,
      now,
    );
  }
  const deploy = getDb().prepare(
    `INSERT INTO deployments (id, project_id, environment, ref, status, created_at, completed_at)
     VALUES (?, ?, 'production', 'main', 'success', datetime(?, 'unixepoch'), datetime(?, 'unixepoch'))`,
  );
  for (const at of [now - 6 * DAY_MS, now - 5 * HOUR_MS]) {
    const seconds = Math.floor(at / 1000);
    deploy.run(randomUUID(), projectId, seconds - 120, seconds);
  }
}
