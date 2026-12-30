/**
 * Logs. Ready: a log source with a live token has log lines stored. Missing: no
 * such source, or nothing arrived from it. Never failing: silence can be a quiet
 * app, and the Hub stores nothing about a delivery that was refused.
 */
import { listLogSources } from '../logs/log-sources-store.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

function checkLogs({ project }: SetupCheckContext): SetupCheckResult {
  const active = listLogSources(project.id).filter((s) => s.status === 'active');
  if (active.length === 0) return { state: 'missing', reason: 'The project has no log source.' };
  const last = Math.max(...active.map((s) => s.lastIngestAt ?? 0));
  return last > 0
    ? {
        state: 'ready',
        reason: `The last log line arrived on ${new Date(last).toISOString().slice(0, 10)}.`,
      }
    : { state: 'missing', reason: 'There is a log source, but no log lines from it are stored.' };
}

registerSetupItem({
  id: 'logs',
  label: 'Logs',
  order: 70,
  check: checkLogs,
  setupPath: 'logs/setup-wizard',
});
