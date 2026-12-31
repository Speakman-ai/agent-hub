/**
 * What a launch uses of the Hub's own hosting, behind one interface, so that tests put
 * a simulated platform in its place. Nothing here decides anything about a launch.
 */
import { DEPLOYMENT_WAITING_TYPE } from './deploy/deploy-orchestrator.js';
import { getHealthCheck, storedPolls } from './deploy/deploy-health-store.js';
import { ensureMergeTriggerFor } from './deploy/production-merge-trigger.js';
import { latestWaitingResolution } from './approvals-store.js';
import { getDb } from './db.js';
import { getActiveOrgId } from './orgs.js';
import {
  PRODUCTION_ENVIRONMENT,
  getProductionEnvironment,
} from './preview/production-environment.js';
import { ensureProductionDatabase, readProductionDatabase } from './preview/production-database.js';
import { getProjectDatabase } from './preview/production-database-store.js';
import { addressLabelOrNull } from './preview/production-domains-store.js';
import { publicUrlOf } from './preview/production-domains.js';
import { edgeSetup } from './preview/production-edge-settings.js';
import { productionPoolSettings } from './preview/production-pool-settings.js';
import {
  WATCH_WINDOW_SECONDS,
  hostedEnvironment,
  isLiveCommit,
  requestProductionDeploy,
} from './preview/production-release.js';
import { getQueuedDeploy } from './preview/production-release-store.js';
import { secondaryHubReason } from './second-hub.js';
import type { DeploymentRow, Project } from './types.js';

export const launchPlatform = {
  /** Why this Hub cannot host apps for people to visit, or null when it can. */
  hostingProblem(): string | null {
    const second = secondaryHubReason();
    if (second) return `The production hosts belong to the live Hub, and ${second}.`;
    const { enabled, cloud } = productionPoolSettings();
    if (!cloud) return 'The production hosts have not been set up with Terraform.';
    if (!enabled) return 'Production hosting is turned off on this Hub.';
    const edge = edgeSetup();
    if (edge.state === 'invalid') return edge.problem;
    return edge.state === 'off' ? 'The public addresses of apps are not set up on this Hub.' : null;
  },

  /** Where the app answers, or will. Gives it an address when it has none yet. */
  publicUrl(projectId: string): string | null {
    const known = publicUrlOf(projectId);
    if (known || edgeSetup().state !== 'ready') return known;
    addressLabelOrNull({ orgId: getActiveOrgId(), projectId }, Date.now());
    return publicUrlOf(projectId);
  },

  /** Make the app's database, unless it has one. */
  ensureDatabase: (project: Project) => ensureProductionDatabase({ project }),
  readDatabase(projectId: string): {
    state: 'none' | 'waiting' | 'ready' | 'failed';
    detail: string | null;
    failures: number;
  } {
    const { state, detail } = readProductionDatabase(projectId);
    const failures = getProjectDatabase(getActiveOrgId(), projectId)?.failures ?? 0;
    return { state, detail, failures };
  },

  /** Queue a deploy of a commit of the default branch, as a merge does. */
  requestDeploy: (project: Project, commit: { sha: string; branch: string | null }) =>
    requestProductionDeploy({
      project,
      environment: hostedEnvironment(),
      commit: commit.sha,
      meta: { triggeredByEvent: 'launch', branch: commit.branch },
    }),
  deployQueued: (projectId: string): boolean => getQueuedDeploy(projectId) !== null,

  /** A mark that every deployment made from now on comes after. */
  lastDeployment: (projectId: string): number =>
    getDb()
      .prepare('SELECT COALESCE(MAX(rowid), 0) FROM deployments WHERE project_id = ?')
      .pluck()
      .get(projectId) as number,

  /** The newest deployment of a version since that mark. */
  deploymentAfter: (projectId: string, mark: number): DeploymentRow | null =>
    (getDb()
      .prepare(
        `SELECT * FROM deployments
          WHERE project_id = ? AND environment = ? AND rowid > ?
            AND "trigger" NOT IN ('rollback', 'auto_rollback')
          ORDER BY rowid DESC LIMIT 1`,
      )
      .get(projectId, PRODUCTION_ENVIRONMENT, mark) as DeploymentRow | undefined) ?? null,

  /** How the last request to a person to allow this deployment ended. */
  approvalOf: (deploymentId: string) =>
    latestWaitingResolution({ type: DEPLOYMENT_WAITING_TYPE, ref: deploymentId }),

  /** How the check of the deployed version stands. Null: there is none. */
  healthOf(deploymentId: string): { state: string; detail: string | null } | null {
    const check = getHealthCheck(deploymentId);
    if (!check) return null;
    const last = storedPolls(check).at(-1);
    const answer = last && (last.error ?? `It answered ${last.status} at ${check.url}.`);
    return { state: check.state, detail: answer ?? null };
  },

  isLive: (projectId: string, commitSha: string): boolean => isLiveCommit(projectId, commitSha),

  /** Its host has found the app healthy for a whole watch window. */
  hostSaysHealthy(projectId: string, now: number): boolean {
    const app = getProductionEnvironment(projectId);
    return (
      app?.state === 'live' &&
      app.liveSince !== null &&
      now - app.liveSince >= WATCH_WINDOW_SECONDS * 1000
    );
  },

  /** From now on a merge to the default branch deploys. */
  startMergeDeploys: (project: Project, branch: string): void =>
    ensureMergeTriggerFor(project, branch),
};

export type LaunchPlatform = typeof launchPlatform;
