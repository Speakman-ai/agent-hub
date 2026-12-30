/** Per-project log settings (`log_project_settings` in logs.db). */
import { LOG_SPIKE_THRESHOLD } from '../../shared/utils/logIssueSignal.js';
import { getLogsDb } from './logs-db.js';

export interface LogProjectSettings {
  /** Fewest errors of one issue within the spike window that can be a spike. */
  spikeThreshold: number;
}

export function getLogProjectSettings(projectId: string): LogProjectSettings {
  const stored = getLogsDb()
    .prepare('SELECT spike_threshold FROM log_project_settings WHERE project_id = ?')
    .pluck()
    .get(projectId) as number | undefined;
  return { spikeThreshold: stored ?? LOG_SPIKE_THRESHOLD.default };
}

export function setLogProjectSettings(
  projectId: string,
  settings: LogProjectSettings,
  nowMs: number,
): LogProjectSettings {
  getLogsDb()
    .prepare(
      `INSERT INTO log_project_settings (project_id, spike_threshold, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         spike_threshold = excluded.spike_threshold,
         updated_at      = excluded.updated_at`,
    )
    .run(projectId, settings.spikeThreshold, nowMs);
  return settings;
}
