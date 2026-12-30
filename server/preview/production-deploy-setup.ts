/**
 * Production deploys as the Hub runs them: over every organization, whichever is active.
 * Everything here is called inside `runInOrg`.
 */
import { buildDeployOrchestratorDeps } from '../deploy/deploy-trigger-hook.js';
import { prepareDeploymentCheckout } from '../deploy/deployment-checkout.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { insertNotification } from '../notifications-store.js';
import { outsideOrg } from '../org-context.js';
import { getActiveOrgId, orgDataDir } from '../orgs.js';
import { findProjectIn } from '../project-model.js';
import type { AppConfig, BroadcastFn, Project } from '../types.js';
import { createProductionDeploys, type ProductionDeploysDeps } from './production-deploy.js';

export function createHubProductionDeploys(input: {
  broadcast: BroadcastFn;
  config: AppConfig;
  /** Test seams. */
  overrides?: Partial<ProductionDeploysDeps>;
}): ReturnType<typeof createProductionDeploys> {
  const { config } = input;
  const findProject = (id: string): Project | null =>
    findProjectIn(orgDataDir(getActiveOrgId()), id);
  const broadcast: BroadcastFn = (event) => {
    const orgId = getActiveOrgId();
    if (outsideOrg(getActiveOrgId) === orgId) return input.broadcast(event);
    // Open pages show another organization. Its people are told all the same.
    void handleBroadcastForNotifications(event, {
      broadcast: input.broadcast,
      findProjectById: findProject,
      insert: (notification) => insertNotification({ ...notification, orgId }),
    }).catch((err: unknown) => console.error('[production-deploy] notice failed:', err));
  };
  return createProductionDeploys({
    findProject,
    orchestrator: buildDeployOrchestratorDeps({
      broadcast,
      config,
      findProject,
      prepareCheckout: prepareDeploymentCheckout,
    }),
    ...input.overrides,
  });
}
