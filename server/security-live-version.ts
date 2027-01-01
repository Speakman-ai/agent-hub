/**
 * Which version of a self-running project's app visitors get now, from the stores that
 * know: the instance the production hosts run, and the deployment that is current. A scan
 * of the live site keeps what this said while it ran (`security-audit/run-all.ts`).
 */
import { getHealthCheck } from './deploy/deploy-health-store.js';
import { getDeployment, getDeploymentEnvironment } from './deploy/deployment-store.js';
import { getActiveOrgId } from './orgs.js';
import {
  getCurrentInstanceId,
  getInstance,
  type ProductionInstance,
} from './preview/production-environment-store.js';
import { PRODUCTION_ENVIRONMENT } from './preview/production-environment.js';
import { getRelease, listOpenReleases } from './preview/production-release-store.js';
import type { ScannedVersion } from './security-evidence-store.js';
import type { DeploymentRow } from './types.js';

export interface LiveVersion extends ScannedVersion {
  since: number;
  /**
   * `checking`: its health check has no verdict, or it is being switched back. `failed`:
   * it is unhealthy and stays. `ok` also when it has no health check.
   */
  health: 'ok' | 'checking' | 'failed';
}

export const sqlMs = (sql: string): number => Date.parse(`${sql.slice(0, 19).replace(' ', 'T')}Z`);

/** A rollback deploys what was chosen for the deployment it goes back to. */
export function versionOf(deployment: DeploymentRow): ScannedVersion {
  let chosen = deployment;
  for (let i = 0; i < 50 && chosen.source_deployment_id; i++) {
    const source = getDeployment(chosen.source_deployment_id);
    if (!source) break;
    chosen = source;
  }
  const { id: deploymentId, ref } = deployment;
  return { deploymentId, ref, chosenAt: sqlMs(chosen.created_at) };
}

function healthOf(deploymentId: string): LiveVersion['health'] {
  const check = getHealthCheck(deploymentId);
  if (check?.state === 'checking') return 'checking';
  if (check?.state !== 'unhealthy') return 'ok';
  return check.rollback_result === null ? 'checking' : 'failed';
}

function runningInstance(projectId: string): ProductionInstance | null {
  const id = getCurrentInstanceId(getActiveOrgId(), projectId);
  const instance = id ? getInstance(id) : null;
  return instance?.state === 'live' && instance.stopRequestedAt === null ? instance : null;
}

/** Null when nothing was ever put live. */
export function liveVersion(projectId: string): LiveVersion | null {
  const id = getDeploymentEnvironment(projectId, PRODUCTION_ENVIRONMENT)?.current_deployment_id;
  const deployment = id ? getDeployment(id) : null;
  const instance = runningInstance(projectId);
  // A person started the app, or a deploy is moving the visitors right now.
  if (
    instance?.commitSha &&
    (!deployment || getRelease(deployment.id)?.instanceId !== instance.id)
  ) {
    return {
      ...{ deploymentId: null, ref: instance.commitSha, chosenAt: instance.createdAt },
      since: instance.liveSince ?? instance.createdAt,
      health: listOpenReleases(projectId).length > 0 ? 'checking' : 'ok',
    };
  }
  if (!deployment) return null;
  return {
    ...versionOf(deployment),
    since: sqlMs(deployment.completed_at ?? deployment.created_at),
    health: healthOf(deployment.id),
  };
}

export const sameVersion = (a: ScannedVersion | null, b: ScannedVersion | null): boolean =>
  a?.deploymentId === b?.deploymentId && a?.ref === b?.ref;
