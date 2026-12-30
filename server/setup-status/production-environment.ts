/**
 * Production environment. Ready: the app visitors are meant to get is live. Failing:
 * it was started and is down, or its build failed. Anything else is missing, also
 * one a person stopped.
 */
import { orgIdOfHandle } from '../org-databases.js';
import { getProductionEnvironment } from '../preview/production-environment.js';
import { productionPoolSettings } from '../preview/production-pool-settings.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

const START = 'Start it under Production app on the Deployments page.';

function checkProductionEnvironment({ project, org }: SetupCheckContext): SetupCheckResult {
  const app = getProductionEnvironment(project.id, orgIdOfHandle(org));
  switch (app?.state) {
    case 'live':
      return { state: 'ready', reason: `Commit ${app.commitSha?.slice(0, 7)} is live.` };
    case 'unhealthy':
      return { state: 'failing', reason: app.detail ?? 'The production app is down.' };
    case 'building':
    case 'starting':
      return { state: 'missing', reason: `The production app is ${app.state}.` };
  }
  const { enabled, cloud } = productionPoolSettings();
  if (!enabled || !cloud) {
    return { state: 'missing', reason: 'Production hosting is not turned on for this Hub.' };
  }
  return {
    state: 'missing',
    reason: `${app ? 'The production app is stopped.' : 'Nothing is running in production.'} ${START}`,
  };
}

registerSetupItem({
  id: 'production_environment',
  label: 'Production environment',
  order: 40,
  check: checkProductionEnvironment,
});
