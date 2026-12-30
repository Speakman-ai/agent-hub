/**
 * What a person's answer does to a production deployment that waited for it
 * because the project always asks (`always-ask.ts`). Imported and wired at boot.
 */
import { registerWaitingWork } from '../always-ask.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { getMembershipRole } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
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

export function initDeployPersonApproval(deps: DeployOrchestratorDeps): () => void {
  return registerWaitingWork(DEPLOYMENT_WAITING_TYPE, async (approval) => {
    const deploymentId = approval.waiting!.ref;
    // Cancelled, already approved on the Deployments page, or deleted.
    if (getDeployment(deploymentId)?.status !== 'awaiting_approval') return true;
    const stop = (reason: string) => {
      cancelDeployment({ deploymentId, reason }, deps);
      return true;
    };
    if (approval.status !== 'allowed') return stop(refusedReason(approval));
    try {
      await approveDeployment(
        {
          deploymentId,
          approverUserId: approval.resolvedBy ?? 'unknown',
          approverRole:
            (approval.resolvedBy && getMembershipRole(approval.resolvedBy, getActiveOrgId())) ||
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
  });
}
