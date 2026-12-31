/**
 * Uptime and usage. Ready: the host of the production app sends what it uses. Missing:
 * no app runs, or its host has sent nothing for a while. That the app is down is said by
 * the row of the production environment.
 */
import { orgIdOfHandle } from '../org-databases.js';
import { getProductionEnvironment } from '../preview/production-environment.js';
import { FIGURES_FRESH_MS, lastFiguresAt } from '../preview/production-health-history.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

function checkInfrastructure({ project, org }: SetupCheckContext): SetupCheckResult {
  const orgId = orgIdOfHandle(org);
  const app = getProductionEnvironment(project.id, orgId);
  if (!app || app.endedAt !== null || app.stopRequestedAt !== null) {
    return {
      state: 'missing',
      reason: 'Agent Hub measures the production app by itself once it runs.',
    };
  }
  const last = lastFiguresAt(orgId, project.id);
  if (last !== null && Date.now() - last <= FIGURES_FRESH_MS) {
    return {
      state: 'ready',
      reason: 'Uptime, restarts, CPU, memory and disk are on the Infrastructure page.',
    };
  }
  return { state: 'missing', reason: 'No figures from its host in the last five minutes.' };
}

registerSetupItem({
  id: 'infrastructure',
  label: 'Uptime and usage',
  order: 75,
  check: checkInfrastructure,
});
