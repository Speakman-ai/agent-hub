import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  VERIFICATION_EVIDENCE_TABLE_SQL,
  migrateVerificationEvidenceResultCheck,
} from './verification-evidence-schema.js';

const OLD_DDL = `CREATE TABLE verification_evidence (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, artifact_id TEXT,
  feature_id TEXT NOT NULL, feature_name TEXT NOT NULL, proof TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('pass', 'fail')),
  commit_sha TEXT, fingerprint TEXT, note TEXT, created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX idx_verification_evidence_session ON verification_evidence(session_id, created_at DESC);`;

const insert = (db: Database.Database, id: string, result: string) =>
  db
    .prepare(
      `INSERT INTO verification_evidence (id, session_id, feature_id, feature_name, proof, result)
       VALUES (?, 's1', 'f', 'F', '[]', ?)`,
    )
    .run(id, result);

describe('migrateVerificationEvidenceResultCheck', () => {
  it('widens a pass/fail table to accept unverifiable and keeps the rows', () => {
    const db = new Database(':memory:');
    db.exec(OLD_DDL);
    insert(db, 'a', 'pass');
    expect(() => insert(db, 'b', 'unverifiable')).toThrow(/CHECK/);
    migrateVerificationEvidenceResultCheck(db);
    insert(db, 'b', 'unverifiable');
    expect(() => insert(db, 'c', 'maybe')).toThrow(/CHECK/);
    const rows = db.prepare('SELECT id, result FROM verification_evidence ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'a', result: 'pass' },
      { id: 'b', result: 'unverifiable' },
    ]);
    // Running it again is a no-op.
    migrateVerificationEvidenceResultCheck(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM verification_evidence').get()).toEqual({ c: 2 });
  });

  it('leaves a fresh table alone', () => {
    const db = new Database(':memory:');
    db.exec(VERIFICATION_EVIDENCE_TABLE_SQL);
    migrateVerificationEvidenceResultCheck(db);
    insert(db, 'a', 'unverifiable');
  });
});
