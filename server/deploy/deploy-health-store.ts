/**
 * Stored health checks of deployments (`deployment_health_checks`, DDL in
 * `deployment-schema.ts`). `deploy-health-watch.ts` moves them along.
 */
import { getDb } from '../db.js';
import {
  AUTO_ROLLBACK_TRIGGER,
  type DeployHealthState,
  type DeploymentHealthWire,
} from '../../shared/utils/deployHealth.js';
import type { BroadcastFn, DeploymentRow, Project } from '../types.js';
import {
  startHealthProgress,
  type DeployHealthConfig,
  type HealthPoll,
  type HealthProgress,
} from './deploy-health.js';
import type { ReleaseRangeLinks } from './release-range.js';
import { productionReleaseWire } from '../preview/production-release-store.js';
import type { ProductionReleaseWire } from '../../shared/utils/productionDeploy.js';

export const DEPLOYMENT_HEALTH_EVENT = 'deployment_health_update';

/** Polls kept for the card and the page. */
const KEPT_POLLS = 20;

export interface DeploymentHealthRow {
  deployment_id: string;
  project_id: string;
  environment: string;
  url: string;
  expected_status: number;
  start_timeout_seconds: number;
  /** How long it is watched for. Always the setting, never how long something ran. */
  window_seconds: number;
  /** How long an app a person started had been up when its row was made. */
  observed_seconds: number | null;
  state: 'checking' | 'verified' | 'unhealthy' | 'stopped';
  progress: string;
  polls: string;
  is_rollback: 0 | 1;
  from_deployment_id: string | null;
  from_ref: string | null;
  range_links: string | null;
  deploy_log: string | null;
  rollback_deployment_id: string | null;
  rollback_attempts: number;
  rollback_error: string | null;
  rollback_result: 'none' | 'verified' | 'failed' | 'stopped' | null;
  card_id: string | null;
  card_attempts: number;
  told_unhealthy: 0 | 1;
  told_rollback: 0 | 1;
  finished: 0 | 1;
  started_at: string;
  settled_at: string | null;
}

export interface StoredPoll extends HealthPoll {
  /** ISO time. */
  at: string;
}

/** Deployments of this project are checked. With the option turned off it works like any other. */
export function checksDeployHealth(project: Project | null | undefined): boolean {
  return project?.autonomy?.enabled === true;
}

export function getHealthCheck(deploymentId: string): DeploymentHealthRow | null {
  return (
    (getDb()
      .prepare('SELECT * FROM deployment_health_checks WHERE deployment_id = ?')
      .get(deploymentId) as DeploymentHealthRow | undefined) ?? null
  );
}

/** Checks that still have something to do, oldest first. */
export function listOpenHealthChecks(): DeploymentHealthRow[] {
  return getDb()
    .prepare('SELECT * FROM deployment_health_checks WHERE finished = 0 ORDER BY started_at, rowid')
    .all() as DeploymentHealthRow[];
}

/** The failed deployment this one was started to undo. */
export function healthCheckRolledBackBy(deploymentId: string): DeploymentHealthRow | null {
  return (
    (getDb()
      .prepare('SELECT * FROM deployment_health_checks WHERE rollback_deployment_id = ?')
      .get(deploymentId) as DeploymentHealthRow | undefined) ?? null
  );
}

export function lastVerifiedDeployment(
  projectId: string,
  environment: string,
): DeploymentRow | null {
  return (
    (getDb()
      .prepare(
        `SELECT d.* FROM deployment_health_checks h
           JOIN deployments d ON d.id = h.deployment_id
          WHERE h.project_id = ? AND h.environment = ? AND h.state = 'verified'
            AND d.status = 'success'
          ORDER BY d.rowid DESC LIMIT 1`,
      )
      .get(projectId, environment) as DeploymentRow | undefined) ?? null
  );
}

export function startHealthCheck(input: {
  deployment: Pick<DeploymentRow, 'id' | 'project_id' | 'environment' | 'trigger'>;
  health: DeployHealthConfig;
  from: Pick<DeploymentRow, 'id' | 'ref'> | null;
  rangeLinks: ReleaseRangeLinks | null;
  deployLog: string;
  now: number;
  /** It was seen healthy before the check starts. */
  wasHealthy?: boolean;
  observedSeconds?: number;
}): void {
  const { deployment, health, from } = input;
  getDb()
    .prepare(
      `INSERT INTO deployment_health_checks
         (deployment_id, project_id, environment, url, expected_status, start_timeout_seconds,
          window_seconds, observed_seconds, progress, is_rollback, from_deployment_id, from_ref, range_links,
          deploy_log, started_at)
       VALUES (@id, @projectId, @environment, @url, @status, @startTimeoutSeconds, @windowSeconds,
          @observedSeconds, @progress, @isRollback, @fromId, @fromRef, @rangeLinks, @deployLog, @startedAt)`,
    )
    .run({
      ...health,
      observedSeconds: input.observedSeconds ?? null,
      id: deployment.id,
      projectId: deployment.project_id,
      environment: deployment.environment,
      progress: JSON.stringify({
        ...startHealthProgress(input.now),
        ...(input.wasHealthy && { everHealthy: true, lastOk: true }),
      }),
      isRollback: ['rollback', AUTO_ROLLBACK_TRIGGER].includes(deployment.trigger) ? 1 : 0,
      fromId: from?.id ?? null,
      fromRef: from?.ref ?? null,
      rangeLinks: input.rangeLinks ? JSON.stringify(input.rangeLinks) : null,
      deployLog: input.deployLog || null,
      startedAt: new Date(input.now).toISOString(),
    });
}

export type HealthCheckPatch = Partial<
  Pick<
    DeploymentHealthRow,
    | 'state'
    | 'progress'
    | 'polls'
    | 'rollback_deployment_id'
    | 'rollback_attempts'
    | 'rollback_error'
    | 'rollback_result'
    | 'card_id'
    | 'card_attempts'
    | 'told_unhealthy'
    | 'told_rollback'
    | 'finished'
    | 'settled_at'
  >
>;

export function patchHealthCheck(deploymentId: string, patch: HealthCheckPatch): void {
  const sets = Object.keys(patch).map((column) => `${column} = @${column}`);
  getDb()
    .prepare(
      `UPDATE deployment_health_checks SET ${sets.join(', ')} WHERE deployment_id = @deploymentId`,
    )
    .run({ ...patch, deploymentId });
}

export function storedPolls(row: Pick<DeploymentHealthRow, 'polls'>): StoredPoll[] {
  return JSON.parse(row.polls) as StoredPoll[];
}

/** Store one poll and how far the check got. */
export function recordPoll(
  row: DeploymentHealthRow,
  poll: HealthPoll,
  progress: HealthProgress,
): void {
  const polls = [
    ...storedPolls(row),
    { at: new Date(progress.lastPolledAt).toISOString(), status: poll.status, error: poll.error },
  ];
  patchHealthCheck(row.deployment_id, {
    progress: JSON.stringify(progress),
    polls: JSON.stringify(polls.slice(-KEPT_POLLS)),
  });
}

function shownState(row: DeploymentHealthRow): DeployHealthState {
  if (row.state !== 'unhealthy') return row.state;
  // Before the deployment: a rollback that could not be started has none.
  if (row.rollback_result === 'failed') return 'rollback_failed';
  if (!row.rollback_deployment_id) return row.state;
  const rollback = getDb()
    .prepare('SELECT status FROM deployments WHERE id = ?')
    .get(row.rollback_deployment_id) as Pick<DeploymentRow, 'status'> | undefined;
  if (rollback?.status === 'success') return 'rolled_back';
  return rollback && ['pending', 'running'].includes(rollback.status)
    ? 'rolling_back'
    : 'rollback_failed';
}

/** What the API shows of a deployment's check, or null when it has none. */
export function deploymentHealth(deploymentId: string): DeploymentHealthWire | null {
  const row = getHealthCheck(deploymentId);
  if (!row) return null;
  const last = storedPolls(row).at(-1);
  const undone = healthCheckRolledBackBy(deploymentId);
  const undoneRef = undone
    ? (getDb().prepare('SELECT ref FROM deployments WHERE id = ?').get(undone.deployment_id) as
        | { ref: string }
        | undefined)
    : undefined;
  return {
    state: shownState(row),
    url: row.url,
    expectedStatus: row.expected_status,
    startTimeoutSeconds: row.start_timeout_seconds,
    windowSeconds: row.window_seconds,
    observedSeconds: row.observed_seconds,
    startedAt: row.started_at,
    settledAt: row.settled_at,
    lastPolledAt: last?.at ?? null,
    lastStatus: last?.status ?? null,
    lastError: last?.error ?? null,
    rollbackDeploymentId: row.rollback_deployment_id,
    rollbackRef:
      row.rollback_deployment_id || row.rollback_result === 'failed' ? row.from_ref : null,
    rollsBack:
      undone && undoneRef ? { deploymentId: undone.deployment_id, ref: undoneRef.ref } : null,
    cardId: row.card_id,
  };
}

/**
 * The deployment as the API and the live updates send it: with its check, and with its
 * release when it is one of a production app.
 */
export function withDeploymentHealth<T extends DeploymentRow>(
  deployment: T,
): T & { health?: DeploymentHealthWire; release?: ProductionReleaseWire } {
  const health = deploymentHealth(deployment.id);
  const release = productionReleaseWire(deployment.id);
  return { ...deployment, ...(health && { health }), ...(release && { release }) };
}

/**
 * Tell open pages. Not a `deployment_update`: that one says a deployment
 * changed what is live, and notifies people of its outcome.
 */
export function broadcastDeploymentHealth(broadcast: BroadcastFn, deploymentId: string): void {
  try {
    const row = getHealthCheck(deploymentId);
    if (!row) return;
    broadcast({
      type: DEPLOYMENT_HEALTH_EVENT,
      projectId: row.project_id,
      environment: row.environment,
      deploymentId,
      health: deploymentHealth(deploymentId),
    });
  } catch (err) {
    console.error(`[deploy-health] update for ${deploymentId} not sent:`, err);
  }
}

/** A new project with the same id has no verified release to go back to. */
export function deleteProjectHealthChecks(projectId: string): void {
  getDb().prepare('DELETE FROM deployment_health_checks WHERE project_id = ?').run(projectId);
}
