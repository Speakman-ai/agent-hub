/**
 * What a person's answer does to a production deployment that waited for it
 * because the project always asks (`always-ask.ts`). Imported and wired at boot.
 */
import { registerWaitingWork } from '../always-ask.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { getMembershipRole } from '../memberships-store.js';
import { heldForNewOwner } from '../project-autonomy-owner.js';
import {
  approveDeployment,
  cancelDeployment,
  DEPLOYMENT_WAITING_TYPE,
  DeploymentApprovalError,
  type DeployOrchestratorDeps,
} from './deploy-orchestrator.js';
import { getDeployment } from './deployment-store.js';

function refusedReason(approval: ApprovalRequest): string {
  return approval.resolution === 'timeout'
    ? 'Nobody allowed this deployment within 24 hours, so it was denied.'
    : 'A person denied this deployment.';
}

/** Recorded on the deployment, and how a second try sees that this ended it. */
function undeliveredReason(approval: ApprovalRequest): string {
  return approval.status === 'allowed'
    ? 'A person allowed this deployment, but Agent Hub could not start it, so it was cancelled. Start it again if it is still wanted.'
    : `${refusedReason(approval)} Agent Hub could not pass that on at first, so it was cancelled late.`;
}

export function initDeployPersonApproval(deps: DeployOrchestratorDeps): () => void {
  const tell = async (approval: ApprovalRequest) => {
    const deploymentId = approval.waiting!.ref;
    // Cancelled, already approved on the Deployments page, or deleted.
    const deployment = getDeployment(deploymentId);
    if (deployment?.status !== 'awaiting_approval') return true;
    const stop = (reason: string) => {
      cancelDeployment({ deploymentId, reason }, deps);
      return true;
    };
    if (approval.status !== 'allowed') return stop(refusedReason(approval));
    // Its steps use the sign-ins of this person.
    if (heldForNewOwner(deps.findProject?.(deployment.project_id), deployment.triggered_by)) {
      return false;
    }
    try {
      await approveDeployment(
        {
          deploymentId,
          approverUserId: approval.resolvedBy ?? 'unknown',
          approverRole:
            (approval.resolvedBy &&
              approval.orgId &&
              getMembershipRole(approval.resolvedBy, approval.orgId)) ||
            'User',
          approvedBy: 'project-owner',
          deferRun: true,
        },
        deps,
      );
    } catch (err) {
      if (!(err instanceof DeploymentApprovalError)) throw err;
      // Another approval got there first; anything else would hold the environment for good.
      if (getDeployment(deploymentId)?.status !== 'awaiting_approval') return true;
      return stop(`The approval could not be used: ${err.message}.`);
    }
    return true;
  };
  const end = (approval: ApprovalRequest) => {
    const deploymentId = approval.waiting!.ref;
    const deployment = getDeployment(deploymentId);
    const reason = undeliveredReason(approval);
    if (deployment?.status === 'awaiting_approval') {
      cancelDeployment({ deploymentId, reason }, deps);
    } else if (deployment?.status !== 'cancelled' || deployment.error !== reason) {
      return null;
    }
    return 'The deployment was cancelled, nothing was deployed, and the environment is free for the next one.';
  };
  return registerWaitingWork(DEPLOYMENT_WAITING_TYPE, { tell, end });
}
