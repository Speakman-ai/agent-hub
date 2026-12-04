/** Kept import-free so db.ts can create the table without loading the store. */
export const FAILED_TESTS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS finalize_run_failed_tests (
    run_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    matrix_key TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    file TEXT,
    line INTEGER,
    col INTEGER,
    message TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, job_id, matrix_key, seq)
  );
`;
