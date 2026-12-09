import type Database from 'better-sqlite3';

const RESULT_CHECK = "CHECK (result IN ('pass', 'fail', 'unverifiable'))";

/** DDL of `verification_evidence`; see server/verification-evidence.ts. */
export const VERIFICATION_EVIDENCE_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS verification_evidence (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      artifact_id TEXT,
      feature_id TEXT NOT NULL,
      feature_name TEXT NOT NULL,
      proof TEXT NOT NULL,
      result TEXT NOT NULL ${RESULT_CHECK},
      commit_sha TEXT,
      fingerprint TEXT,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_verification_evidence_session
      ON verification_evidence(session_id, created_at DESC);
`;

/**
 * Widen an existing table's result CHECK to allow `unverifiable`. SQLite cannot
 * alter a CHECK, so the table is rebuilt with every row kept.
 */
export function migrateVerificationEvidenceResultCheck(db: Database.Database): void {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'verification_evidence'",
    )
    .get() as { sql?: string } | undefined;
  const ddl = row?.sql ?? '';
  if (!ddl || ddl.includes("'unverifiable'")) return;
  db.transaction(() => {
    db.exec('ALTER TABLE verification_evidence RENAME TO verification_evidence_old');
    db.exec('DROP INDEX IF EXISTS idx_verification_evidence_session');
    db.exec(VERIFICATION_EVIDENCE_TABLE_SQL);
    db.exec(`INSERT INTO verification_evidence
      (id, session_id, artifact_id, feature_id, feature_name, proof, result,
       commit_sha, fingerprint, note, created_by, created_at)
      SELECT id, session_id, artifact_id, feature_id, feature_name, proof, result,
       commit_sha, fingerprint, note, created_by, created_at
      FROM verification_evidence_old`);
    db.exec('DROP TABLE verification_evidence_old');
  })();
}
