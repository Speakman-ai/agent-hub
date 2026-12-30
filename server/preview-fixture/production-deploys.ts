/**
 * Deploys of the live production apps of two self-running projects. In one: verified
 * ones, one that was switched back after its migration had run, and one whose migration
 * failed. In the other: a verified one, and one that waits for approval for good, with no
 * request in an inbox that would end after a day. The rows are written directly, because
 * a preview is a second Hub and deploys nothing there.
 */
import { getDb } from '../db.js';
import {
  patchHealthCheck,
  recordPoll,
  getHealthCheck,
  startHealthCheck,
} from '../deploy/deploy-health-store.js';
import { saveDeploySettings } from '../deploy/deploy-settings-store.js';
import {
  acquireEnvironmentLock,
  addDeploymentStep,
  createDeployment,
  ensureDeploymentEnvironment,
  listDeployments,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
  updateDeploymentStepStatus,
} from '../deploy/deployment-store.js';
import { insertRelease, type ProductionRelease } from '../preview/production-release-store.js';
import { RELEASE_STEPS } from '../preview/production-release.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { AUTO_ROLLBACK_TRIGGER } from '../../shared/utils/deployHealth.js';

export const PRODUCTION_DEPLOYS_PROJECT = 'self-running-paused';
export const DEPLOY_WAITS_PROJECT = 'self-running-deploy-waits';
const MINUTE = 60_000;
const DEPLOY_STEPS = [
  RELEASE_STEPS.build,
  RELEASE_STEPS.migrate,
  RELEASE_STEPS.health,
  RELEASE_STEPS.traffic,
];
const MIGRATION_ERROR =
  'The migration failed: The migration ended with exit code 1. The new version was not started. Visitors stay on the version they had. Agent Hub does not undo what a migration changed before it stopped.';

const sha = (start: string) => start.padEnd(40, '0');

/** `live` is the commit the app runs. */
export function seedProductionDeploys(projectId: string, live: string, now = Date.now()): void {
  const waits = projectId === DEPLOY_WAITS_PROJECT;
  if (!waits && projectId !== PRODUCTION_DEPLOYS_PROJECT) return;
  if (listDeployments(projectId).length) return;
  const project = findProject(projectId)!;
  saveDeploySettings(
    project,
    { production: { approval: waits, hosting: 'hub', migrate: { run: 'npm run db:migrate' } } },
    { compose: 'docker-compose.preview.yml', service: 'web', port: 3000, health: '/healthz' },
    automaticWorkOwner(project),
  );
  ensureDeploymentEnvironment(projectId, 'production');

  function deploy(
    ref: string,
    minutesAgo: number,
    seconds: number,
    release: Pick<ProductionRelease, 'kind' | 'fromRef' | 'commits' | 'migration'>,
    how: 'verified' | 'unhealthy' | 'migration_failed',
  ): string {
    const back = release.kind === 'switch_back';
    const { id } = createDeployment({
      projectId,
      environment: 'production',
      ref,
      trigger: back ? AUTO_ROLLBACK_TRIGGER : 'push',
      triggeredBy: automaticWorkOwner(project),
    });
    const failed = how === 'migration_failed';
    (back ? [RELEASE_STEPS.back] : DEPLOY_STEPS).forEach((name, i) => {
      const step = addDeploymentStep({ deploymentId: id, name, stepOrder: i + 1 });
      const status = !failed || i === 0 ? 'success' : i === 1 ? 'error' : 'skipped';
      updateDeploymentStepStatus(step.id, status, {
        ...(status === 'error' && {
          error: `${MIGRATION_ERROR}\n\n==> migrating the database: npm run db:migrate\nERROR: column "total" of relation "orders" already exists`,
        }),
      });
    });
    const deployment = updateDeploymentStatus(id, failed ? 'error' : 'success', {
      error: failed ? MIGRATION_ERROR : null,
    })!;
    const began = now - minutesAgo * MINUTE;
    const iso = (at: number) => new Date(at).toISOString().slice(0, 19).replace('T', ' ');
    getDb()
      .prepare(
        `UPDATE deployments SET created_at = @from, started_at = @from, completed_at = @to,
                updated_at = @to WHERE id = @id`,
      )
      .run({ id, from: iso(began), to: iso(began + seconds * 1000) });
    insertRelease({ ...release, deploymentId: id, projectId, watchedBy: 'host', finished: true });
    if (failed) return id;
    setEnvironmentCurrentRef(projectId, 'production', ref, id);
    const at = began + seconds * 1000;
    startHealthCheck({
      deployment,
      health: {
        url: `https://${projectId}.example-apps.com/healthz`,
        status: 200,
        startTimeoutSeconds: 30,
        windowSeconds: 300,
      },
      ...{ from: null, rangeLinks: null, deployLog: '', now: at, wasHealthy: true },
    });
    const ok = how === 'verified';
    recordPoll(
      getHealthCheck(id)!,
      ok
        ? { status: 200, error: null }
        : { status: null, error: 'web:3000/healthz does not answer.' },
      { lastPolledAt: at + 5 * MINUTE, lastOk: ok, everHealthy: true, streakMs: 0, watchedMs: 0 },
    );
    patchHealthCheck(id, {
      ...{ state: how, finished: 1, settled_at: new Date(at + 5 * MINUTE).toISOString() },
    });
    return id;
  }

  const first = sha('1a7c0de');
  if (waits) {
    const verified = { kind: 'deploy', fromRef: null, commits: null, migration: 'none' } as const;
    deploy(live, 180, 287, verified, 'verified');
    const { id } = createDeployment({
      projectId,
      environment: 'production',
      ref: sha('5add1e5'),
      trigger: 'push',
      triggeredBy: automaticWorkOwner(project),
      status: 'awaiting_approval',
    });
    DEPLOY_STEPS.forEach((name, i) =>
      addDeploymentStep({ deploymentId: id, name, stepOrder: i + 1 }),
    );
    acquireEnvironmentLock(projectId, 'production', id);
    insertRelease({
      ...{ deploymentId: id, projectId, kind: 'deploy', watchedBy: 'host' },
      ...{ fromRef: live, commits: 2 },
    });
    return;
  }
  const bad = sha('2bad5e7');
  const broken = sha('3c0ffee');
  deploy(
    first,
    600,
    312,
    { kind: 'deploy', fromRef: null, commits: null, migration: 'none' },
    'verified',
  );
  const failed = deploy(
    bad,
    420,
    268,
    { kind: 'deploy', fromRef: first, commits: 2, migration: 'done' },
    'unhealthy',
  );
  const back = deploy(
    first,
    414,
    4,
    { kind: 'switch_back', fromRef: bad, commits: null, migration: 'done' },
    'verified',
  );
  patchHealthCheck(failed, { rollback_deployment_id: back, rollback_result: 'verified' });
  deploy(
    broken,
    240,
    151,
    { kind: 'deploy', fromRef: first, commits: 3, migration: 'failed' },
    'migration_failed',
  );
  deploy(
    live,
    96,
    344,
    { kind: 'deploy', fromRef: first, commits: 5, migration: 'done' },
    'verified',
  );
}
