/**
 * What the Reports page shows, on projects of their own:
 *
 *   - `REPORTS_PROJECT`: three weekly reports, each with an inbox item. The newest is of a
 *     full week: an epic and cards shipped, a deploy that was verified, one that was rolled
 *     back, costs against caps, signals, a pause, a failed restore test and a deploy that
 *     waits for approval, and security findings that are open and one that was fixed. The one before has no summary, because that call failed. The
 *     oldest is of a week in which nothing happened;
 *   - `REPORTS_OFF_PROJECT`: its option is off, and its last report was due weeks ago.
 *
 * The records are written with past dates, and the real reporter then makes the reports
 * with a clock that is set. A preview is a second Hub and never sends one itself.
 */
import { randomUUID } from 'node:crypto';
import { getDb, currentDbHandle } from '../db.js';
import config from '../config.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import { createDeployment, updateDeploymentStatus } from '../deploy/deployment-store.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { createOperationsReports, type OperationsReportDeps } from '../operations-report.js';
import { listReports, readReportSettings, saveReportSettings } from '../operations-report-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import {
  finishDrill,
  getProjectDatabase,
  insertDrill,
  saveDrillResult,
} from '../preview/production-database-store.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import type { BroadcastFn } from '../types.js';
import { AUTO_ROLLBACK_TRIGGER } from '../../shared/utils/deployHealth.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  lastReportBoundary,
  reportSendTime,
} from '../../shared/utils/operationsReport.js';
import { DEPLOY_UNHEALTHY } from '../../shared/utils/projectAutonomy.js';
import type { Send } from './always-ask.js';
import { database, place, run } from './project-costs.js';
import { seedReportedFindings } from './security.js';

export const REPORTS_PROJECT = 'self-running-reports';
export const REPORTS_OFF_PROJECT = 'self-running-off';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const sqlTime = (at: number): string => new Date(at).toISOString().slice(0, 19).replace('T', ' ');

/** Chooses as a model would. */
const standInModel = async (): Promise<string> => '["shipped_1","deploys_1","costs_1"]';

export function seedDeploys(projectId: string, week: number): void {
  const ref = (start: string) => start.padEnd(40, '0');
  const deploy = (
    at: number,
    commit: string,
    state: 'verified' | 'unhealthy',
    trigger = 'push',
  ): string => {
    const { id } = createDeployment({ projectId, environment: 'production', ref: commit, trigger });
    const deployment = updateDeploymentStatus(id, 'success', {})!;
    getDb()
      .prepare(
        `UPDATE deployments SET created_at = @from, started_at = @from, completed_at = @to,
                updated_at = @to WHERE id = @id`,
      )
      .run({ id, from: sqlTime(at - 5 * 60_000), to: sqlTime(at) });
    const health = {
      ...{ url: `https://${projectId}.example-apps.com/healthz`, status: 200 },
      ...{ startTimeoutSeconds: 30, windowSeconds: 300 },
    };
    startHealthCheck({
      ...{ deployment, health, from: null, rangeLinks: null, deployLog: '', now: at },
    });
    patchHealthCheck(id, {
      ...{ state, finished: 1, settled_at: new Date(at + 5 * 60_000).toISOString() },
    });
    return id;
  };
  deploy(week - WEEK + 2 * DAY, ref('1a7c0de'), 'verified');
  deploy(week + DAY + 10 * HOUR, ref('2b8d1ef'), 'verified');
  const failed = deploy(week + 3 * DAY + 14 * HOUR, ref('3c9e2f0'), 'unhealthy');
  const back = deploy(
    week + 3 * DAY + 15 * HOUR,
    ref('2b8d1ef'),
    'verified',
    AUTO_ROLLBACK_TRIGGER,
  );
  patchHealthCheck(failed, { rollback_deployment_id: back, rollback_result: 'verified' });
}

async function seedBoard(send: Send, projectId: string, week: number): Promise<void> {
  const base = `/api/projects/${projectId}/board`;
  const { columns } = await send<{ columns: Array<{ id: string; name: string }> }>('GET', base);
  const column = (name: string) => columns.find((c) => c.name === name)!.id;
  const { id: epicId } = await send<{ id: string }>('POST', `${base}/epics`, {
    name: 'Table reservations',
    description: 'Guests reserve a table on the start page.',
    color: '#0EA5E9',
  });
  const card = async (title: string, over: Record<string, unknown>, doneAt: number | null) => {
    const { id } = await send<{ id: string }>('POST', `${base}/cards`, {
      ...{ title, columnId: column(doneAt === null ? 'To Do' : 'Done'), priority: 'medium' },
      ...over,
    });
    if (doneAt !== null) {
      getDb()
        .prepare('UPDATE kanban_cards SET created_at = ?, completed_at = ? WHERE id = ?')
        .run(sqlTime(week - 4 * WEEK), sqlTime(doneAt), id);
    }
    return id;
  };
  await card('Show free tables for a day', { epicId }, week + DAY);
  await card('Send a confirmation after a reservation', { epicId }, week + 2 * DAY);
  await card('Load the menu faster', {}, week - WEEK + DAY);
  getDb()
    .prepare('UPDATE kanban_epics SET created_at = ?, completed_at = ? WHERE id = ?')
    .run(sqlTime(week - 4 * WEEK), sqlTime(week + 2 * DAY), epicId);

  const signal = getDb().prepare(
    'UPDATE kanban_cards SET source_type = ?, created_at = ? WHERE id = ?',
  );
  const closed = await card('Reservations for today fail', {}, week + 5 * DAY);
  signal.run('signal', sqlTime(week + 4 * DAY), closed);
  const open = await card('The release of Thursday did not stay healthy', {}, null);
  signal.run('deploy_health', sqlTime(week + 3 * DAY + 14 * HOUR), open);
}

function seedFailedDrill(projectId: string, at: number): void {
  const drillId = randomUUID();
  insertDrill({
    ...{ id: drillId, temporaryId: `fixture-${drillId}` },
    ...{ startedAt: at - 50 * 60_000, restoreTime: at - 55 * 60_000 },
  });
  finishDrill(drillId, false, at);
  saveDrillResult({
    ...{ drillId, databaseId: getProjectDatabase(getActiveOrgId(), projectId)!.id, ok: false },
    detail:
      'The backup could not be restored and read: the restored database is empty, and the app had 9 tables.',
    checkedAt: at,
  });
}

/** The real reporter for one project, which sends nothing outside of this Hub. */
export const reporterOf = (
  projectId: string,
  broadcast: BroadcastFn,
  over: Partial<OperationsReportDeps> = {},
) =>
  createOperationsReports({
    cfg: config,
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => [findProject(projectId)!],
    notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
    projectViewers: () => [automaticWorkOwner(findProject(projectId)!)].filter((id) => id !== null),
    sendEmail: async () => ({ sent: false, reason: 'smtp_not_configured' }),
    publicUrl: () => null,
    runModel: standInModel,
    ...over,
  });

/** Once, after the project's own epic was started and its deploy asked for. */
export async function seedOperationsReports(opts: {
  send: Send;
  broadcast: BroadcastFn;
  projectId: string;
  now?: number;
}): Promise<void> {
  const { send, broadcast, projectId, now = Date.now() } = opts;
  if (readReportSettings(projectId)) return;
  const end = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now);
  const covered = (coveredTo: number) =>
    saveReportSettings(projectId, {
      ...{ schedule: DEFAULT_REPORT_SCHEDULE, coveredTo, changedAt: coveredTo },
    });
  if (projectId === REPORTS_OFF_PROJECT) return covered(end - 3 * WEEK);
  if (projectId !== REPORTS_PROJECT || listReports(projectId, 1).length > 0) return;

  const week = end - WEEK;
  await seedBoard(send, projectId, week);
  seedDeploys(projectId, week);
  seedReportedFindings(projectId, week);
  for (let day = 0; day < 14; day++) {
    run(projectId, 1.5 + (day % 4) * 0.7, week - WEEK + day * DAY + 9 * HOUR);
  }
  place(projectId, week - WEEK);
  database(projectId, week - WEEK);
  seedFailedDrill(projectId, week + 2 * DAY + 4 * HOUR);
  const paused = week + 3 * DAY + 14 * HOUR;
  getDb()
    .prepare(
      `INSERT INTO automatic_work_stops (id, project_id, reason, detail, started_at, ended_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
    )
    .run(randomUUID(), projectId, DEPLOY_UNHEALTHY, paused, paused + 3 * HOUR);
  // The earlier reports were made before anyone asked for it.
  const asked = getOrgsDb().prepare(
    `UPDATE approval_requests SET requested_at = ?, expires_at = ?, project_id = ?
        WHERE project_id = ? AND status = 'pending'`,
  );
  const notYet = `${projectId}-later`;
  asked.run(now - 5 * HOUR, now + 19 * HOUR, notYet, projectId);

  let clock = now;
  let modelWorks = true;
  const reports = reporterOf(projectId, broadcast, {
    runModel: async () => {
      if (!modelWorks) throw new Error('The stand-in model fails for this week.');
      return standInModel();
    },
    now: () => clock,
  });
  covered(end - 3 * WEEK);
  for (const [boundary, works] of [
    [end - 2 * WEEK, true],
    [end - WEEK, false],
    [end, true],
  ] as const) {
    clock = boundary === end ? now : reportSendTime(DEFAULT_REPORT_SCHEDULE, boundary);
    modelWorks = works;
    if (boundary === end) asked.run(now - 5 * HOUR, now + 19 * HOUR, projectId, notYet);
    await reports.tick();
  }
  if (listReports(projectId, 5).length !== 3) {
    throw new Error(`Preview fixture: ${projectId} did not get its three reports`);
  }
}
