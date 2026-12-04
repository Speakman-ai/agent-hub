/**
 * Failed testcases per Finalize job instance, read from the instance's JUnit
 * reports when it fails (see `onFailedTests` in job-runner.ts). Only the
 * latest attempt of an instance is kept: each report replaces the
 * instance's earlier rows. Bounded by JUNIT_FAILED_TESTS_MAX per instance.
 */
import type Database from 'better-sqlite3';
import { JUNIT_FAILED_TESTS_MAX, type JunitFailedTest } from './test-inventory.js';

export { FAILED_TESTS_SCHEMA_SQL } from './failed-tests-schema.js';

export interface FailedTestRow {
  job_id: string;
  matrix_key: string;
  seq: number;
  name: string;
  file: string | null;
  line: number | null;
  col: number | null;
  message: string;
}

/** Replace a job instance's failed tests for a run. */
export function recordFailedTests(
  db: Database.Database,
  runId: string,
  report: { jobId: string; matrixKey: string; tests: JunitFailedTest[] },
  now = Date.now(),
): void {
  const del = db.prepare(
    'DELETE FROM finalize_run_failed_tests WHERE run_id = ? AND job_id = ? AND matrix_key = ?',
  );
  const ins = db.prepare(
    `INSERT INTO finalize_run_failed_tests
       (run_id, job_id, matrix_key, seq, name, file, line, col, message, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    del.run(runId, report.jobId, report.matrixKey);
    report.tests.slice(0, JUNIT_FAILED_TESTS_MAX).forEach((t, seq) => {
      ins.run(
        runId,
        report.jobId,
        report.matrixKey,
        seq,
        t.name,
        t.file,
        t.line,
        t.column,
        t.message,
        now,
      );
    });
  })();
}

export function listFailedTests(db: Database.Database, runId: string): FailedTestRow[] {
  return db
    .prepare(
      `SELECT job_id, matrix_key, seq, name, file, line, col, message
         FROM finalize_run_failed_tests WHERE run_id = ?
        ORDER BY job_id, matrix_key, seq`,
    )
    .all(runId) as FailedTestRow[];
}
