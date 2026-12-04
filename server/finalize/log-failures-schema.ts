/** Kept import-free so db.ts can create the table without loading the store. */
export const LOG_FAILURES_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS finalize_run_log_failures (
    run_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    matrix_key TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    step_index INTEGER NOT NULL,
    kind TEXT NOT NULL,
    file TEXT,
    line INTEGER,
    col INTEGER,
    message TEXT NOT NULL,
    omitted INTEGER NOT NULL DEFAULT 0,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, job_id, matrix_key, seq)
  );
`;
