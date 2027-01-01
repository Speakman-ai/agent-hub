/** Rows of the operations report (`operations-report-schema.ts`). No decisions here. */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import type { ReportFact } from './operations-report-summary.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  nextReportTime,
  type OperationsReportListItem,
  type OperationsReportWire,
  type ReportContent,
  type ReportSchedule,
} from '../shared/utils/operationsReport.js';

export interface ReportRow {
  id: string;
  project_id: string;
  period_start: number;
  period_end: number;
  created_at: number;
  headline: string;
  content: string;
  /** JSON list of `ReportFact`. */
  facts: string;
  summary: string | null;
  summary_state: 'pending' | 'writing' | 'written' | 'held' | 'failed';
  settled_users: string;
  told_at: number | null;
  email_state:
    | 'pending'
    | 'sending'
    | 'sent'
    | 'not_configured'
    | 'no_address'
    | 'failed'
    | 'unknown'
    | 'skipped';
  email_tries: number;
  email_retry_at: number;
}

export interface ReportSettings {
  schedule: ReportSchedule;
  coveredTo: number;
  changedAt: number;
}

export function readReportSettings(projectId: string): ReportSettings | null {
  const row = getDb()
    .prepare('SELECT * FROM operations_report_settings WHERE project_id = ?')
    .get(projectId) as (ReportSchedule & { covered_to: number; changed_at: number }) | undefined;
  if (!row) return null;
  const { every, weekday, hour, covered_to, changed_at } = row;
  return { schedule: { every, weekday, hour }, coveredTo: covered_to, changedAt: changed_at };
}

export function saveReportSettings(projectId: string, settings: ReportSettings): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO operations_report_settings
         (project_id, every, weekday, hour, covered_to, changed_at)
       VALUES (@projectId, @every, @weekday, @hour, @coveredTo, @changedAt)`,
    )
    .run({
      ...settings.schedule,
      ...{ projectId, coveredTo: settings.coveredTo, changedAt: settings.changedAt },
    });
}

/**
 * Stores the report and that its period is covered, both or neither. Null when the period
 * has one already.
 */
export function insertReport(
  report: {
    projectId: string;
    from: number;
    to: number;
    now: number;
    headline: string;
    content: ReportContent;
    facts: ReportFact[];
  },
  settings: ReportSettings,
): string | null {
  const db = getDb();
  return db.transaction(() => {
    const id = randomUUID();
    const { changes } = db
      .prepare(
        `INSERT INTO operations_reports
           (id, project_id, period_start, period_end, created_at, headline, content, facts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, period_end) DO NOTHING`,
      )
      .run(
        ...[id, report.projectId, report.from, report.to, report.now, report.headline],
        JSON.stringify(report.content),
        JSON.stringify(report.facts),
      );
    saveReportSettings(report.projectId, { ...settings, coveredTo: report.to });
    return changes === 1 ? id : null;
  })();
}

export const getReport = (projectId: string, id: string): ReportRow | null =>
  (getDb()
    .prepare('SELECT * FROM operations_reports WHERE project_id = ? AND id = ?')
    .get(projectId, id) as ReportRow | undefined) ?? null;

/** Newest first. */
export const listReports = (projectId: string, limit: number): ReportRow[] =>
  getDb()
    .prepare(
      'SELECT * FROM operations_reports WHERE project_id = ? ORDER BY period_end DESC LIMIT ?',
    )
    .all(projectId, limit) as ReportRow[];

export function patchReport(
  id: string,
  patch: Partial<Omit<ReportRow, 'id' | 'project_id' | 'content' | 'facts'>>,
): void {
  const sets = Object.keys(patch).map((column) => `${column} = @${column}`);
  getDb()
    .prepare(`UPDATE operations_reports SET ${sets.join(', ')} WHERE id = @id`)
    .run({ ...patch, id });
}

/** Nobody is to be told of these any more: all of a project's, or all but its newest. */
export function closeReports(projectId: string, now: number, exceptId: string | null = null): void {
  getDb()
    .prepare(
      `UPDATE operations_reports
          SET told_at = COALESCE(told_at, @now),
              summary_state = IIF(summary_state IN ('pending', 'writing'), 'failed', summary_state),
              email_state = IIF(email_state = 'pending', 'skipped',
                IIF(email_state = 'sending', 'unknown', email_state))
        WHERE project_id = @projectId AND id IS NOT @exceptId
          AND (told_at IS NULL OR email_state IN ('pending', 'sending')
            OR summary_state IN ('pending', 'writing'))`,
    )
    .run({ projectId, now, exceptId });
}

export function deleteProjectReports(projectId: string): void {
  for (const table of ['operations_reports', 'operations_report_settings']) {
    getDb().prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
}

// What the API shows

const iso = (at: number): string => new Date(at).toISOString();

const SUMMARY_NOTES: Partial<Record<ReportRow['summary_state'], string>> = {
  held: 'There is no written summary, because automatic work was on hold when this report was made. The figures below are complete.',
  failed: 'There is no written summary for this report. The figures below are complete.',
};

const EMAIL_NOTES: Partial<Record<ReportRow['email_state'], string>> = {
  not_configured: 'Not sent by email: this Hub has no outgoing email set up.',
  no_address: 'Not sent by email: the account it reports to has no email address.',
  failed: 'The email with this report could not be sent.',
  unknown: 'Agent Hub stopped while it sent the email, so it may not have arrived.',
};

export const reportListItem = (row: ReportRow): OperationsReportListItem => ({
  id: row.id,
  periodStart: iso(row.period_start),
  periodEnd: iso(row.period_end),
  createdAt: iso(row.created_at),
  headline: row.headline,
  waiting: (JSON.parse(row.content) as ReportContent).waiting.length,
});

export function reportWire(row: ReportRow): OperationsReportWire {
  const { waiting: _waiting, ...item } = reportListItem(row);
  return {
    ...item,
    projectId: row.project_id,
    summary: row.summary,
    summaryNote: SUMMARY_NOTES[row.summary_state] ?? null,
    emailNote: EMAIL_NOTES[row.email_state] ?? null,
    settling:
      ['pending', 'writing'].includes(row.summary_state) ||
      ['pending', 'sending'].includes(row.email_state),
    content: JSON.parse(row.content) as ReportContent,
  };
}

/** The schedule as set, or the default before anyone looked at the project. */
export function reportScheduleOf(projectId: string, now: number) {
  const schedule = readReportSettings(projectId)?.schedule ?? DEFAULT_REPORT_SCHEDULE;
  return { schedule, nextAt: iso(nextReportTime(schedule, now)) };
}
