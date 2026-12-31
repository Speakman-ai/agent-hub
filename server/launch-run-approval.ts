/** The approval request a launch waits for, so that a page can offer the answer. */
import { findPendingWaiting } from './approvals-store.js';
import { DEPLOYMENT_WAITING_TYPE } from './deploy/deploy-orchestrator.js';
import { pendingEpicStartApproval } from './epic-plan-approval.js';
import type { LaunchWaitCode } from '../shared/utils/launchRun.js';

/** Null when it waits for something else, or its request has ended and is not raised again yet. */
export function openLaunchApproval(
  code: LaunchWaitCode,
  epicId: string | null,
  deploymentId: string | null,
): string | null {
  if (code === 'plan_approval') return epicId && pendingEpicStartApproval(epicId);
  if (code !== 'deploy_approval' || !deploymentId) return null;
  const waiting = { type: DEPLOYMENT_WAITING_TYPE, ref: deploymentId };
  return findPendingWaiting({ waiting })?.id ?? null;
}
