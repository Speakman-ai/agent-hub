/** Rows of the evidence log (`security-evidence-schema.ts`). No decisions here. */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import { DEFAULT_EVIDENCE_RETENTION_DAYS } from '../shared/utils/securityEvidence.js';

const DAY_MS = 86_400_000;

/** A version of the app. `chosenAt`: when its commit was picked to be deployed. */
export interface ScannedVersion {
  /** Null for an app a person started without a deployment. */
  deploymentId: string | null;
  ref: string;
  chosenAt: number;
}

/** One scan, whatever started it. */
export interface ScanEvidence {
  trigger: string;
  startedAt: number;
  commit: string | null;
  deploymentId: string | null;
  /**
   * What visitors got while the live site was scanned. Null when that changed during the
   * scan. Absent when the live site was not scanned.
   */
  live?: ScannedVersion | null;
  /**
   * Ids of the findings it saw on the live site. The findings themselves only keep their
   * last sighting. Absent when the live site was not scanned, and on older rows.
   */
  found?: string[];
  runs: Array<{
    category: string;
    scanner: string;
    status: 'succeeded' | 'failed' | 'unavailable';
    findings: number;
    new: number;
    reopened: number;
    fixed: number;
  }>;
}

export interface FindingEvidence {
  change: 'opened' | 'reopened' | 'fixed' | 'dismissed';
  title: string;
  severity: string;
  category: string;
  controls: string[];
  by: string | null;
}

/** A change of the self-running option. `by` is null when Agent Hub made it itself. */
export interface AutonomyEvidence {
  changes: string[];
  by: string | null;
}

export type EvidenceEvent =
  | { kind: 'scan'; data: ScanEvidence }
  | { kind: 'finding'; data: FindingEvidence }
  | { kind: 'autonomy'; data: AutonomyEvidence };

export type StoredEvidence = EvidenceEvent & { id: string; at: number };

/** The same `sourceKey` is recorded once, so telling it twice is harmless. */
export function recordEvidence(
  projectId: string,
  event: EvidenceEvent & { at: number; sourceKey: string },
): void {
  getDb()
    .prepare(
      `INSERT INTO evidence_events (id, project_id, at, kind, source_key, data)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(
      ...[randomUUID(), projectId, event.at, event.kind, event.sourceKey],
      JSON.stringify(event.data),
    );
}

/** What happened in [from, to), oldest first. */
export const listEvidenceEvents = (projectId: string, from: number, to: number): StoredEvidence[] =>
  (
    getDb()
      .prepare(
        `SELECT id, at, kind, data FROM evidence_events
          WHERE project_id = ? AND at >= ? AND at < ? ORDER BY at, rowid`,
      )
      .all(projectId, from, to) as Array<{ id: string; at: number; kind: string; data: string }>
  ).map((row) => ({ ...row, data: JSON.parse(row.data) }) as StoredEvidence);

export function evidenceSettings(projectId: string): { retentionDays: number; since: number } {
  const row = getDb()
    .prepare('SELECT retention_days, since FROM evidence_settings WHERE project_id = ?')
    .get(projectId) as { retention_days: number | null; since: number | null } | undefined;
  return {
    retentionDays: row?.retention_days ?? DEFAULT_EVIDENCE_RETENTION_DAYS,
    since: row?.since ?? 0,
  };
}

/** From when on there are entries: everything before is over for good, in every source. */
export function evidenceStart(projectId: string, now: number): number {
  const { retentionDays, since } = evidenceSettings(projectId);
  return Math.max(since, now - retentionDays * DAY_MS);
}

/**
 * Change how long entries are kept. What the time before or the new one leaves out is
 * gone: the start is stored and never goes back, so a longer time later brings nothing
 * back, also of what other tables still hold.
 */
export function saveEvidenceRetention(projectId: string, days: number, now = Date.now()): void {
  const db = getDb();
  db.transaction(() => {
    const since = Math.max(evidenceStart(projectId, now), now - days * DAY_MS);
    db.prepare(
      `INSERT INTO evidence_settings (project_id, retention_days, since) VALUES (?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         retention_days = excluded.retention_days, since = excluded.since`,
    ).run(projectId, days, since);
    pruneEvidence(projectId, now);
  })();
}

export function pruneEvidence(projectId: string, now: number): void {
  getDb()
    .prepare('DELETE FROM evidence_events WHERE project_id = ? AND at < ?')
    .run(projectId, evidenceStart(projectId, now));
}

/** The project is deleted, and its log with it. A later one with this id starts with an empty log. */
export function forgetEvidence(projectId: string, now = Date.now()): void {
  const db = getDb();
  db.transaction(() => {
    for (const table of ['evidence_events', 'security_finding_work', 'security_check_state']) {
      db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
    }
    db.prepare(
      `INSERT OR REPLACE INTO evidence_settings (project_id, retention_days, since)
       VALUES (?, NULL, ?)`,
    ).run(projectId, now);
  })();
}
