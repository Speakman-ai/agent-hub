/**
 * Deploy on merge. Ready: a merge to the default branch starts a production deploy.
 * Missing: the trigger Agent Hub made was turned off, changed or deleted, or there is no
 * default branch yet.
 */
import { PRODUCTION_DEPLOY, asksPersonFor } from '../always-ask-kinds.js';
import { withDbHandle } from '../db.js';
import { mergeTriggerFor } from '../deploy/production-merge-trigger.js';
import { launchHoldsMergeDeploys } from '../launch-run-store.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

async function checkDeployTrigger(ctx: SetupCheckContext): Promise<SetupCheckResult> {
  const branch = (await ctx.defaultBranch())?.branch;
  if (!branch) return { state: 'missing', reason: 'The repository has no default branch yet.' };
  const trigger = withDbHandle(ctx.org, () => mergeTriggerFor(ctx.project.id, branch));
  if (trigger?.enabled === 1) {
    const waits = asksPersonFor(ctx.project, PRODUCTION_DEPLOY);
    return {
      state: 'ready',
      reason: `A merge to ${branch} starts a production deploy${waits ? ', which waits for approval' : ''}.`,
    };
  }
  if (!trigger && withDbHandle(ctx.org, () => launchHoldsMergeDeploys(ctx.project.id))) {
    return {
      state: 'missing',
      reason: `The project is being launched. Merges to ${branch} are deployed once its first deploy is verified.`,
    };
  }
  return {
    state: 'missing',
    reason: trigger
      ? `The trigger for merges to ${branch} is turned off on the Deployments page.`
      : `No trigger on the Deployments page deploys a merge to ${branch}.`,
  };
}

registerSetupItem({
  id: 'deploy_trigger',
  label: 'Deploy on merge',
  order: 45,
  check: checkDeployTrigger,
});
