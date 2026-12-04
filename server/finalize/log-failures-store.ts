/**
 * Located lint and typecheck failures per Finalize job instance, parsed from
 * the output of the instance's failed step (see `onLogFailures` in
 * job-runner.ts). Like failed tests, only an instance's latest failure is
 * kept: each record replaces the instance's earlier rows.
 *
 * Bounded twice: per instance, and per run so one job with thousands of
 * errors cannot crowd out the others. When anything was left out (a cap, or
 * a step log already truncated before parsing) the instance gets one extra
 * `omitted` marker row, which is not a failure.
 */
import type Database from 'better-sqlite3';
import { clipLogFailureMessage, type LogFailure, type LogFailureKind } from './log-failures.js';

export { LOG_FAILURES_SCHEMA_SQL } from './log-failures-schema.js';

export const LOG_FAILURES_PER_JOB_MAX = 100;
export const LOG_FAILURES_PER_RUN_MAX = 300;

export interface LogFailureReport {
  jobId: string;
  matrixKey: string;
  stepIndex: number;
  failures: LogFailure[];
  /** The step's stored output was cut before parsing, so more may exist. */
  truncated: boolean;
}

export interface LogFailureRow {
  job_id: string;
  matrix_key: string;
  seq: number;
  step_index: number;
  kind: LogFailureKind | 'omitted';
  file: string | null;
  line: number | null;
  col: number | null;
  message: string;
  omitted: number;
}

/** Replace a job instance's lint and typecheck failures for a run. */
export function recordLogFailures(
  db: Database.Database,
  runId: string,
  report: LogFailureReport,
  now = Date.now(),
): void {
  const del = db.prepare(
    'DELETE FROM finalize_run_log_failures WHERE run_id = ? AND job_id = ? AND matrix_key = ?',
  );
  const others = db.prepare(
    `SELECT COUNT(*) AS n FROM finalize_run_log_failures
      WHERE run_id = ? AND kind != 'omitted'`,
  );
  const ins = db.prepare(
    `INSERT INTO finalize_run_log_failures
       (run_id, job_id, matrix_key, seq, step_index, kind, file, line, col, message, omitted, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    del.run(runId, report.jobId, report.matrixKey);
    const used = (others.get(runId) as { n: number }).n;
    const room = Math.max(0, Math.min(LOG_FAILURES_PER_JOB_MAX, LOG_FAILURES_PER_RUN_MAX - used));
    const kept = report.failures.slice(0, room);
    kept.forEach((f, seq) => {
      ins.run(
        runId,
        report.jobId,
        report.matrixKey,
        seq,
        report.stepIndex,
        f.kind,
        f.file,
        f.line,
        f.column,
        clipLogFailureMessage(f.message),
        0,
        now,
      );
    });
    const omitted = report.failures.length - kept.length;
    if (omitted > 0 || (report.truncated && report.failures.length > 0)) {
      ins.run(
        runId,
        report.jobId,
        report.matrixKey,
        kept.length,
        report.stepIndex,
        'omitted',
        null,
        null,
        null,
        report.truncated ? 'step output was truncated before parsing' : '',
        omitted,
        now,
      );
    }
  })();
}

export function listLogFailures(db: Database.Database, runId: string): LogFailureRow[] {
  return db
    .prepare(
      `SELECT job_id, matrix_key, seq, step_index, kind, file, line, col, message, omitted
         FROM finalize_run_log_failures WHERE run_id = ?
        ORDER BY job_id, matrix_key, seq`,
    )
    .all(runId) as LogFailureRow[];
}
