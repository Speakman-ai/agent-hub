/**
 * Logs. Ready: the host of the production app reads its output, which needs no setup.
 * Lines that arrive from a source somebody added count too. Missing: no app runs whose
 * output could be read. Never failing: silence can be a quiet app.
 */
import { listLogSources } from '../logs/log-sources-store.js';
import { orgIdOfHandle } from '../org-databases.js';
import { getProductionEnvironment } from '../preview/production-environment.js';
import { outputState } from '../preview/production-output.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

function checkLogs({ project, org }: SetupCheckContext): SetupCheckResult {
  const app = getProductionEnvironment(project.id, orgIdOfHandle(org));
  const running = app && app.endedAt === null && app.stopRequestedAt === null;
  const last = Math.max(
    0,
    ...listLogSources(project.id)
      .filter((s) => s.status === 'active')
      .map((s) => s.lastIngestAt ?? 0),
  );
  if (last > 0) {
    const day = new Date(last).toISOString().slice(0, 10);
    return { state: 'ready', reason: `The last log line arrived on ${day}.` };
  }
  if (running && outputState(app.id) !== 'not_read') {
    return {
      state: 'ready',
      reason: 'The app has printed nothing yet. Its output goes to the Logs page.',
    };
  }
  return {
    state: 'missing',
    reason: 'The output of the production app shows on the Logs page by itself once the app runs.',
  };
}

registerSetupItem({ id: 'logs', label: 'Logs', order: 70, check: checkLogs });
