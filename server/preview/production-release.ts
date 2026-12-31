/**
 * What a deploy of a production app is in the deployment model, and what other modules
 * may ask of it. `production-deploy.ts` carries the deploys out.
 *
 *   - {@link requestProductionDeploy}: deploy a commit, for work no person asked for
 *   - {@link productionWatch}: how a deployed version is, for the health check
 *
 * Only for projects created with the self-running option, whose environment
 * `production` Agent Hub hosts itself. Every other deployment has no release row.
 */
import { DeployConfigError } from '../deploy/deploy-config-error.js';
import type { DeployConfig, DeployEnvironmentConfig } from '../deploy/deploy-config.js';
import { DEFAULT_SECONDS, type HealthPoll } from '../deploy/deploy-health.js';
import {
  checksDeployHealth,
  getHealthCheck,
  patchHealthCheck,
  startHealthCheck,
} from '../deploy/deploy-health-store.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  getDeployment,
  getDeploymentEnvironment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { getDb } from '../db.js';
import { getActiveOrgId } from '../orgs.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import { secondaryHubReason } from '../second-hub.js';
import type { DeploymentRow, Project } from '../types.js';
import {
  getCurrentInstanceId,
  getInstance,
  type ProductionInstance,
} from './production-environment-store.js';
import {
  getRelease,
  insertRelease,
  listOpenReleases,
  patchRelease,
  queueDeploy,
} from './production-release-store.js';

/** The one environment Agent Hub hosts. Its settings and secrets are the app's. */
const PRODUCTION = 'production';

const SECOND = 1000;
/** Watched this long after the switch when the environment has no `health` block. */
export const WATCH_WINDOW_SECONDS = DEFAULT_SECONDS;
/** It was healthy before it got visitors, so it does not get the time a start may take. */
export const FAILING_SECONDS = 30;
/** Hosts report every 10 seconds. What an older report says may no longer be so. */
const FRESH_REPORT_MS = 60 * SECOND;

export const RELEASE_STEPS = {
  build: 'Build the new version',
  migrate: 'Migrate the database',
  health: 'Start it beside the running one and check its health',
  traffic: 'Switch the traffic',
  back: 'Switch the traffic back',
} as const;

let wake: () => void = () => {};
/** Called after a change the deploys should act on now rather than at their next tick. */
export function onProductionDeployChange(fn: () => void): void {
  wake = fn;
}
export const wakeProductionDeploys = (): void => wake();

/** A project without a `production` environment in deploy.yaml has its app hosted all the same. */
export function hostedEnvironment(): DeployEnvironmentConfig {
  return {
    ...{ name: PRODUCTION, approval: false, runsOn: '', timeoutMinutes: 0 },
    ...{ origin: null, readiness: null, hosting: 'hub', steps: [] },
  };
}

/** Null when this environment is not declared, and is not the app of this project either. */
export function undeclaredHostedEnvironment(
  config: DeployConfig,
  environment: string,
  project: Project | null | undefined,
): DeployEnvironmentConfig | null {
  return project?.autonomy &&
    environment === PRODUCTION &&
    config.preview &&
    !config.environments.has(environment)
    ? hostedEnvironment()
    : null;
}

/** Throws when this Hub cannot deploy a hosted environment for this project. */
export function requireHosted(
  project: Project | null | undefined,
  env: DeployEnvironmentConfig,
): void {
  const refuse = (message: string): never => {
    throw new DeployConfigError('hosted_by_hub', `environment "${env.name}": ${message}`);
  };
  if (!project?.autonomy) {
    refuse('"hosting" is only available in projects created with the self-running option.');
  }
  if (env.name !== PRODUCTION) {
    refuse(`Agent Hub hosts one environment per project, and it is named "${PRODUCTION}".`);
  }
  const second = secondaryHubReason();
  if (second) refuse(`the production hosts belong to the live Hub, and ${second}.`);
}

/** The deploy of this project's app that is not over, its watch window included. */
export function deployUnderWay(projectId: string): string | null {
  return listOpenReleases(projectId)[0]?.deploymentId ?? null;
}

export const releaseSteps = (env: DeployEnvironmentConfig, switchesBack: boolean): string[] =>
  switchesBack
    ? [RELEASE_STEPS.back]
    : [
        RELEASE_STEPS.build,
        ...(env.migrate ? [RELEASE_STEPS.migrate] : []),
        RELEASE_STEPS.health,
        RELEASE_STEPS.traffic,
      ];

/** Part of creating the deployment, in its transaction. */
export function addRelease(
  deployment: DeploymentRow,
  opts: {
    env: DeployEnvironmentConfig;
    /** The deployment whose failed health check this one answers. */
    undoes: string | null;
    /** The verified deployment it goes back to, whose health check it takes over. */
    restores: string | null;
  },
): void {
  const about = {
    deploymentId: deployment.id,
    projectId: deployment.project_id,
  };
  const failed = opts.undoes === null ? null : getRelease(opts.undoes);
  if (failed) {
    insertRelease({
      ...about,
      kind: 'switch_back',
      instanceId: failed.previousInstanceId,
      previousInstanceId: failed.instanceId,
      fromRef: getDeployment(failed.deploymentId)!.ref,
      migration: failed.migration,
      watchedBy: (opts.restores && getRelease(opts.restores)?.watchedBy) || 'host',
    });
    return;
  }
  const live = getDeploymentEnvironment(deployment.project_id, deployment.environment);
  insertRelease({
    ...about,
    kind: 'deploy',
    fromRef: live?.current_ref ?? null,
    watchedBy: opts.env.health ? 'url' : 'host',
  });
}

const liveInstance = (projectId: string): ProductionInstance | null => {
  const id = getCurrentInstanceId(getActiveOrgId(), projectId);
  const instance = id ? getInstance(id) : null;
  return instance?.state === 'live' && instance.stopRequestedAt === null ? instance : null;
};

/** Whether visitors get this commit now. */
export const isLiveCommit = (projectId: string, commitSha: string): boolean =>
  liveInstance(projectId)?.commitSha === commitSha;

/**
 * Give an app a person started a deployment of its own, so that a deploy has a commit to
 * count from and a version to go back to. Its host has watched it since it went live, which
 * is recorded as what was observed. Going back to it is watched for the normal window.
 */
export function recordStartedApp(project: Project, now: number): void {
  const instance = liveInstance(project.id);
  if (!instance?.commitSha || instance.liveSince === null) return;
  const live = ensureDeploymentEnvironment(project.id, PRODUCTION);
  const last = live.current_deployment_id && getRelease(live.current_deployment_id);
  if (last && last.instanceId === instance.id) return;
  const { commitSha, startedBy, liveSince } = instance;
  getDb().transaction(() => {
    const { id } = createDeployment({
      projectId: project.id,
      environment: PRODUCTION,
      ref: commitSha,
      triggeredBy: startedBy,
    });
    const deployment = updateDeploymentStatus(id, 'success')!;
    setEnvironmentCurrentRef(project.id, PRODUCTION, commitSha, id);
    insertRelease({
      ...{ deploymentId: id, projectId: project.id, kind: 'started', instanceId: instance.id },
      ...{ fromRef: live.current_ref, watchedBy: 'host', finished: true },
    });
    if (!checksDeployHealth(project)) return;
    startHealthCheck({
      deployment,
      health: {
        url: HOST_CHECK,
        status: 200,
        startTimeoutSeconds: FAILING_SECONDS,
        windowSeconds: WATCH_WINDOW_SECONDS,
      },
      observedSeconds: Math.max(1, Math.floor((now - liveSince) / SECOND)),
      ...{ from: null, rangeLinks: null, deployLog: '', now },
    });
    patchHealthCheck(id, {
      ...{ state: 'verified', finished: 1, settled_at: new Date(now).toISOString() },
    });
  })();
}

/** Shown as the address of a check the host makes, when the app has no public one. */
export const HOST_CHECK = 'The health path, asked from its production host';

/** The version to go back to from here, when it was verified. */
export function verifiedDeploymentOf(instanceId: string | null): DeploymentRow | null {
  if (!instanceId) return null;
  const id = getDb()
    .prepare(
      `SELECT r.deployment_id FROM production_releases r
         JOIN deployment_health_checks h ON h.deployment_id = r.deployment_id
         JOIN deployments d ON d.id = r.deployment_id
        WHERE r.instance_id = ? AND h.state = 'verified' AND d.status = 'success'
        ORDER BY r.rowid DESC LIMIT 1`,
    )
    .pluck()
    .get(instanceId) as string | undefined;
  return id ? getDeployment(id) : null;
}

export const reportIsFresh = (i: ProductionInstance, now: number): boolean =>
  i.reportedAt !== null && now - i.reportedAt <= FRESH_REPORT_MS;

/**
 * How a version that has the visitors is, for its health check.
 *
 *   - `ended`: a person stopped it, so there is nothing to check
 *   - `unseen`: its host is not in contact, so this time does not count
 *   - `down`: its host gave it up after a wait of its own, so no second wait is needed
 *   - `answer`: null means that the check has to ask the address itself
 */
export type ProductionWatch =
  | { kind: 'ended' }
  | { kind: 'unseen' }
  | { kind: 'down'; answer: HealthPoll }
  | { kind: 'answer'; answer: HealthPoll | null };

/** Null for a deployment that is not one of a production app. */
export function productionWatch(deploymentId: string, now: number): ProductionWatch | null {
  const release = getRelease(deploymentId);
  if (!release) return null;
  const i = release.instanceId ? getInstance(release.instanceId) : null;
  if (!i || i.stopRequestedAt !== null || i.endedAt !== null || i.purge) return { kind: 'ended' };
  const byUrl = release.watchedBy === 'url';
  // Nobody knows whether it runs, unless its address can be asked.
  if (i.reason === 'production_host_unreachable') {
    return byUrl ? { kind: 'answer', answer: null } : { kind: 'unseen' };
  }
  if (i.state !== 'live') {
    const error = i.detail ?? 'the app is not up on its host';
    const answer = { status: null, error };
    return { kind: i.state === 'unhealthy' ? 'down' : 'answer', answer };
  }
  const fresh = reportIsFresh(i, now);
  // Its host gives it up soon, whatever its address still answers.
  if (fresh && i.silent) {
    const error = 'the health path does not answer its production host';
    return { kind: 'answer', answer: { status: null, error } };
  }
  if (byUrl) return { kind: 'answer', answer: null };
  if (!fresh) return { kind: 'unseen' };
  const status = getHealthCheck(deploymentId)?.expected_status ?? 200;
  return { kind: 'answer', answer: { status, error: null } };
}

export type ProductionDeployRequest = { ok: true } | { ok: false; reason: string; message: string };

/**
 * Deploy a commit of the default branch without a person behind it, such as after a
 * merge. It starts at once, or when the deploy before it is over; of several commits
 * that arrive meanwhile only the last one is deployed. A commit that arrives while
 * automatic work is held is refused, as with every other deploy trigger.
 *
 * `environment` is the one the caller was asked to deploy. Any other than the one Agent
 * Hub hosts is refused, and never deployed as if it were that one.
 *
 * `meta` is stored on the deployment. `triggeredByEvent` and `branch` in it name what
 * started it to a person who has to allow it.
 */
export function requestProductionDeploy(args: {
  project: Project;
  environment: DeployEnvironmentConfig;
  /** Full SHA. */
  commit: string;
  meta?: Record<string, unknown>;
  now?: number;
}): ProductionDeployRequest {
  const { project, environment, commit } = args;
  const refuse = (reason: string, message: string) => ({ ok: false as const, reason, message });
  if (!project.autonomy) {
    return refuse(
      'project_not_self_running',
      'Only a project created with the self-running option can run on the production hosts.',
    );
  }
  const second = secondaryHubReason();
  if (second) {
    return refuse(
      'production_pool_not_on_this_hub',
      `The production hosts belong to the live Hub, and ${second}.`,
    );
  }
  try {
    requireHosted(project, environment);
  } catch (err) {
    if (!(err instanceof DeployConfigError)) throw err;
    return refuse('environment_not_hosted', err.message);
  }
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    return refuse('not_a_commit', 'A production deploy needs the full SHA of a commit.');
  }
  const held = automaticWorkRefusal(project, 'deploy', PRODUCTION);
  if (held) return refuse(held, `Automatic work on this project is held: ${held}.`);
  queueDeploy({
    ...{ projectId: project.id, commitSha: commit, meta: args.meta },
    now: args.now ?? Date.now(),
  });
  wakeProductionDeploys();
  return { ok: true };
}

/** A deployment that may start now: nobody has to allow it, or somebody did. */
export function beginRelease(deploymentId: string, now: number): void {
  const release = getRelease(deploymentId);
  if (release && release.beganAt === null) patchRelease(deploymentId, { beganAt: now });
  wakeProductionDeploys();
}
