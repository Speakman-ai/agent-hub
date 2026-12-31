/** How many of the lines on the Logs page are errors. */
import { registerGoalMeasureSource } from '../goal-measure-registry.js';
import { getLogsDb } from '../logs/logs-db.js';
import { ERROR_SEVERITY_FLOOR } from '../logs/logs-schema.js';

const DAY_MS = 24 * 60 * 60_000;

registerGoalMeasureSource({
  key: 'log_error_rate',
  label: 'Error rate in logs',
  description: 'Share of the log lines of the last 24 hours that are errors.',
  unit: 'percent',
  order: 20,
  read: ({ project, now }) => {
    // As text, because the nanoseconds are past what a JS number holds exactly.
    const since = `${now - DAY_MS}000000`;
    const db = getLogsDb();
    // Answered from the time index alone, however much the app prints.
    const lines = db
      .prepare(
        `SELECT COUNT(*) FROM log_records
          WHERE project_id = ? AND time_unix_nano >= CAST(? AS INTEGER)`,
      )
      .pluck()
      .get(project.id, since) as number;
    if (lines === 0) return { unreadable: 'No log line arrived in the last 24 hours.' };
    const errors = db
      .prepare(
        `SELECT COUNT(*) FROM log_records INDEXED BY idx_log_records_project_severity
          WHERE project_id = ? AND severity_number >= ?
            AND time_unix_nano >= CAST(? AS INTEGER)`,
      )
      .pluck()
      .get(project.id, ERROR_SEVERITY_FLOOR, since) as number;
    return { value: (errors / lines) * 100 };
  },
});
