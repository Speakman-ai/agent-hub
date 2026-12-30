/**
 * The health watch as the Hub runs it: over every organization, whichever is
 * active. Everything here is called inside `runInOrg`, so `getActiveOrgId` is
 * the organization the deployment belongs to.
 */
import type { AppConfig, BroadcastFn, Project } from '../types.js';
import {
  handleBroadcastForNotifications,
  listProjectViewerUserIds,
} from '../notification-fanout.js';
import { insertNotification } from '../notifications-store.js';
import { outsideOrg } from '../org-context.js';
import { getActiveOrgId, orgDataDir } from '../orgs.js';
import { pauseAutomaticWork } from '../project-autonomy-pause.js';
import { changeProjectIn, findProjectIn } from '../project-model.js';
import { createDeployHealthWatch, type DeployHealthWatchDeps } from './deploy-health-watch.js';
import type { DeployOrchestratorDeps } from './deploy-orchestrator.js';
import { buildDeployOrchestratorDeps } from './deploy-trigger-hook.js';
import { prepareDeploymentCheckout } from './deployment-checkout.js';

export function createHubDeployHealthWatch(input: {
  broadcast: BroadcastFn;
  config: AppConfig;
  /** Test seams. */
  overrides?: Pick<
    Partial<DeployHealthWatchDeps>,
    'prepareCheckout' | 'loadConfig' | 'poll' | 'now' | 'orgs'
  > & { orchestrator?: Partial<DeployOrchestratorDeps> };
}): ReturnType<typeof createDeployHealthWatch> {
  const { config } = input;
  const { orchestrator, ...seams } = input.overrides ?? {};
  const prepareCheckout = seams.prepareCheckout ?? prepareDeploymentCheckout;
  const dataDir = () => orgDataDir(getActiveOrgId());
  const findProject = (id: string): Project | null => findProjectIn(dataDir(), id);
  // Open pages show the active organization, where another project can have the same id.
  const broadcast: BroadcastFn = (event) => {
    if (outsideOrg(getActiveOrgId) === getActiveOrgId()) input.broadcast(event);
  };
  return createDeployHealthWatch({
    broadcast,
    findProject,
    prepareCheckout,
    orchestrator: buildDeployOrchestratorDeps({
      broadcast,
      config,
      findProject,
      prepareCheckout,
      ...(orchestrator && { overrides: orchestrator }),
    }),
    pause: (projectId, reason) =>
      changeProjectIn(dataDir(), projectId, (project, saveProjects) =>
        pauseAutomaticWork(project, reason, { saveProjects, broadcast }),
      ),
    // The inbox is one for all organizations.
    notify: (event) =>
      handleBroadcastForNotifications(event, {
        broadcast: input.broadcast,
        findProjectById: findProject,
        insert: (notification) => insertNotification({ ...notification, orgId: getActiveOrgId() }),
      }),
    projectViewers: (id) => listProjectViewerUserIds(id, findProject),
    ...seams,
  });
}
