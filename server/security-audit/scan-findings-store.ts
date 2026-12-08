/**
 * Persistence for the non-dependency security scanners (secret, code, iac,
 * cloud). Dependency findings stay in `findings-store.ts`; the list API merges
 * both.
 *
 *   security_scan_findings  one row per (project, scanner, rule, fingerprint).
 *                           open -> fixed when a later successful run of the
 *                           same scanner no longer reports it; dismissed is
 *                           sticky across re-scans.
 *   security_scan_runs      one row per scanner run with its outcome, so a
 *                           failed or unavailable engine is visible instead of
 *                           looking like a clean scan.
 *
 * The fixed sweep uses the run id stamped in `last_scan_id`, scoped to the
 * scanner that ran, and only after a successful run: a failed or unavailable
 * run records itself and touches no finding. Findings in files the run could
 * not fully read (`incompletePaths`) are not swept either.
 */

import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { Severity } from './types.js';
import {
  SCAN_CATEGORIES,
  type ScanCategory,
  type ScanFindingInput,
  type ScanRunResult,
} from './scan-types.js';

export const SECURITY_SCAN_SCHEMA = `
  CREATE TABLE IF NOT EXISTS security_scan_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    category TEXT NOT NULL,
    scanner TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'unknown',
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    file_path TEXT,
    line INTEGER,
    resource TEXT,
    fingerprint TEXT NOT NULL,
    controls TEXT NOT NULL DEFAULT '[]',
    snippet TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    dismiss_reason TEXT,
    dismissed_by TEXT,
    dismissed_at INTEGER,
    triage TEXT,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    last_scan_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_security_scan_findings_key
    ON security_scan_findings(project_id, scanner, rule_id, fingerprint);
  CREATE INDEX IF NOT EXISTS idx_security_scan_findings_project
    ON security_scan_findings(project_id, status, category);

  CREATE TABLE IF NOT EXISTS security_scan_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    category TEXT NOT NULL,
    scanner TEXT NOT NULL,
    status TEXT NOT NULL,
    ref TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    finding_count INTEGER NOT NULL DEFAULT 0,
    new_count INTEGER NOT NULL DEFAULT 0,
    reopened_count INTEGER NOT NULL DEFAULT 0,
    fixed_count INTEGER NOT NULL DEFAULT 0,
    tool_version TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_security_scan_runs_project
    ON security_scan_runs(project_id, scanner, finished_at);
`;

export type ScanFindingStatus = 'open' | 'fixed' | 'dismissed';
export type ScanRunStatus = 'succeeded' | 'failed' | 'unavailable';

/** Advisory AI verdict on a finding. Never changes the finding's status. */
export interface ScanFindingTriage {
  verdict: 'likely_real' | 'likely_false_positive' | 'needs_review';
  explanation: string;
  suggestedFix?: string;
  triagedAt: number;
}

export interface ScanFinding {
  id: string;
  project_id: string;
  category: ScanCategory;
  scanner: string;
  rule_id: string;
  severity: Severity;
  title: string;
  description: string;
  file_path: string | null;
  line: number | null;
  resource: string | null;
  fingerprint: string;
  controls: string[];
  snippet: string | null;
  status: ScanFindingStatus;
  dismiss_reason: string | null;
  dismissed_by: string | null;
  dismissed_at: number | null;
  triage: ScanFindingTriage | null;
  first_seen_at: number;
  last_seen_at: number;
  last_scan_id: string | null;
}

interface ScanFindingRow extends Omit<ScanFinding, 'controls' | 'triage'> {
  controls: string;
  triage: string | null;
}

export interface ScanRun {
  id: string;
  project_id: string;
  category: ScanCategory;
  scanner: string;
  status: ScanRunStatus;
  ref: string | null;
  started_at: number;
  finished_at: number;
  finding_count: number;
  new_count: number;
  reopened_count: number;
  fixed_count: number;
  tool_version: string | null;
  error: string | null;
}

export interface RecordRunSummary {
  run: ScanRun;
  /** Findings first seen this run, open (card-worthy). */
  newFindings: ScanFinding[];
  /** Previously fixed findings that reappeared (regressions, card-worthy). */
  reopenedFindings: ScanFinding[];
  /** Known findings refreshed in place (includes sticky dismissed ones). */
  updated: number;
  /** Open findings of this scanner the run no longer reported. */
  fixed: number;
}

const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'unknown'];

export type SeverityCounts = Record<Severity, number>;
export type CategorySeverityCounts = Record<ScanCategory, SeverityCounts>;

export function emptySeverityCounts(): SeverityCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
}

/** Visible characters kept from a secret match; everything else is masked. */
export const SECRET_SNIPPET_PREFIX = 4;
const SECRET_MASK = '****';
/** Upper bound for non-secret snippets so a scanner cannot dump a whole file. */
export const MAX_SNIPPET_LENGTH = 500;

/**
 * Mask a secret match to its first few characters. The result never holds
 * more than {@link SECRET_SNIPPET_PREFIX} characters of the original, so the
 * stored value cannot be used as the credential.
 */
export function redactSecretSnippet(snippet: string): string {
  const trimmed = snippet.trim();
  // Short matches keep nothing: a 4-character prefix of a 6-character token
  // gives most of it away.
  if (trimmed.length <= SECRET_SNIPPET_PREFIX * 2) return SECRET_MASK;
  return trimmed.slice(0, SECRET_SNIPPET_PREFIX) + SECRET_MASK;
}

function storedSnippet(category: ScanCategory, snippet: string | undefined): string | null {
  if (snippet === undefined || snippet === '') return null;
  if (category === 'secret') return redactSecretSnippet(snippet);
  return snippet.length > MAX_SNIPPET_LENGTH ? snippet.slice(0, MAX_SNIPPET_LENGTH) : snippet;
}

function normalizeSeverity(s: string): Severity {
  return (SEVERITIES as readonly string[]).includes(s) ? (s as Severity) : 'unknown';
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function fromRow(row: ScanFindingRow): ScanFinding {
  const controls = parseJson<unknown>(row.controls, []);
  return {
    ...row,
    controls: Array.isArray(controls) ? controls.filter((c) => typeof c === 'string') : [],
    triage: parseJson<ScanFindingTriage | null>(row.triage, null),
  };
}

export interface RecordRunArgs {
  projectId: string;
  scanner: string;
  category: ScanCategory;
  ref?: string | null;
  startedAt: number;
  finishedAt: number;
  /** The scanner's result. Omit when the run threw; pass `error` instead. */
  result?: ScanRunResult;
  /** Set when the run threw or timed out. Recorded as a failed run. */
  error?: string;
}

export interface ScanFindingsStore {
  recordRun(args: RecordRunArgs): RecordRunSummary;
  listFindings(
    projectId: string,
    opts?: { status?: ScanFindingStatus; category?: ScanCategory },
  ): ScanFinding[];
  getFinding(projectId: string, id: string): ScanFinding | null;
  /** Open findings per category and severity. Every bucket is present. */
  countOpenByCategory(projectId: string): CategorySeverityCounts;
  dismissFinding(args: {
    projectId: string;
    id: string;
    reason?: string | null;
    dismissedBy?: string | null;
    now?: number;
  }): ScanFinding | null;
  setTriage(projectId: string, id: string, triage: ScanFindingTriage | null): ScanFinding | null;
  listRuns(projectId: string, opts?: { scanner?: string; limit?: number }): ScanRun[];
}

/**
 * Build a store on a better-sqlite3 handle. The caller must have exec'd
 * {@link SECURITY_SCAN_SCHEMA} first (db.ts does at boot; tests do it inline).
 */
export function createScanFindingsStore(db: Database.Database): ScanFindingsStore {
  const getByKey = db.prepare(
    `SELECT * FROM security_scan_findings
      WHERE project_id = ? AND scanner = ? AND rule_id = ? AND fingerprint = ?`,
  );
  const selectFinding = db.prepare(
    `SELECT * FROM security_scan_findings WHERE project_id = ? AND id = ?`,
  );
  const insertFinding = db.prepare(`
    INSERT INTO security_scan_findings
      (id, project_id, category, scanner, rule_id, severity, title, description,
       file_path, line, resource, fingerprint, controls, snippet, status,
       first_seen_at, last_seen_at, last_scan_id)
    VALUES
      (@id, @project_id, @category, @scanner, @rule_id, @severity, @title, @description,
       @file_path, @line, @resource, @fingerprint, @controls, @snippet, 'open',
       @now, @now, @last_scan_id)
  `);
  // Dismissed stays dismissed; open and fixed both become open (a fixed
  // finding that is reported again is a regression).
  const updateFinding = db.prepare(`
    UPDATE security_scan_findings
       SET category = @category,
           severity = @severity,
           title = @title,
           description = @description,
           file_path = @file_path,
           line = @line,
           resource = @resource,
           controls = @controls,
           snippet = @snippet,
           last_seen_at = @now,
           last_scan_id = @last_scan_id,
           status = CASE WHEN status = 'dismissed' THEN 'dismissed' ELSE 'open' END
     WHERE id = @id
  `);
  const sweepFixed = db.prepare(`
    UPDATE security_scan_findings
       SET status = 'fixed'
     WHERE project_id = ? AND scanner = ? AND status = 'open'
       AND (last_scan_id IS NULL OR last_scan_id <> ?)
  `);
  const sweepCandidates = db.prepare(`
    SELECT id, file_path FROM security_scan_findings
     WHERE project_id = ? AND scanner = ? AND status = 'open'
       AND (last_scan_id IS NULL OR last_scan_id <> ?)
  `);
  const markFixed = db.prepare(`UPDATE security_scan_findings SET status = 'fixed' WHERE id = ?`);
  const insertRun = db.prepare(`
    INSERT INTO security_scan_runs
      (id, project_id, category, scanner, status, ref, started_at, finished_at,
       finding_count, new_count, reopened_count, fixed_count, tool_version, error)
    VALUES
      (@id, @project_id, @category, @scanner, @status, @ref, @started_at, @finished_at,
       @finding_count, @new_count, @reopened_count, @fixed_count, @tool_version, @error)
  `);
  const selectRun = db.prepare(`SELECT * FROM security_scan_runs WHERE id = ?`);
  const setDismissed = db.prepare(`
    UPDATE security_scan_findings
       SET status = 'dismissed', dismiss_reason = ?, dismissed_by = ?, dismissed_at = ?
     WHERE project_id = ? AND id = ?
  `);
  const setTriageStmt = db.prepare(
    `UPDATE security_scan_findings SET triage = ? WHERE project_id = ? AND id = ?`,
  );
  const countOpen = db.prepare(`
    SELECT category, severity, COUNT(*) AS n FROM security_scan_findings
     WHERE project_id = ? AND status = 'open'
     GROUP BY category, severity
  `);

  const get = (projectId: string, id: string): ScanFinding | null => {
    const row = selectFinding.get(projectId, id) as ScanFindingRow | undefined;
    return row ? fromRow(row) : null;
  };

  const recordRun: ScanFindingsStore['recordRun'] = (args) => {
    const { projectId, scanner, category, startedAt, finishedAt, result, error } = args;
    if (!SCAN_CATEGORIES.includes(category)) {
      throw new Error(`Unknown scan category: ${String(category)}`);
    }
    const runId = uuidv4();
    const status: ScanRunStatus =
      error !== undefined || !result ? 'failed' : result.unavailable ? 'unavailable' : 'succeeded';

    return db.transaction((): RecordRunSummary => {
      const newFindings: ScanFinding[] = [];
      const reopenedFindings: ScanFinding[] = [];
      let updated = 0;
      let fixed = 0;

      // Only a successful run is evidence about which findings exist. A failed
      // run may have stopped halfway and an unavailable one saw nothing, so
      // neither upserts nor sweeps.
      if (status === 'succeeded' && result) {
        for (const f of result.findings) {
          const params = toParams(f, category, finishedAt, runId);
          const existing = getByKey.get(projectId, scanner, f.ruleId, f.fingerprint) as
            | ScanFindingRow
            | undefined;
          if (existing) {
            updateFinding.run({ ...params, id: existing.id });
            updated++;
            if (existing.status === 'fixed') {
              reopenedFindings.push(get(projectId, existing.id) as ScanFinding);
            }
          } else {
            const id = uuidv4();
            insertFinding.run({ ...params, id, project_id: projectId, scanner });
            newFindings.push(get(projectId, id) as ScanFinding);
          }
        }
        const incomplete = new Set(result.incompletePaths ?? []);
        if (incomplete.size === 0) {
          fixed = sweepFixed.run(projectId, scanner, runId).changes;
        } else {
          const candidates = sweepCandidates.all(projectId, scanner, runId) as Array<{
            id: string;
            file_path: string | null;
          }>;
          for (const c of candidates) {
            if (c.file_path !== null && incomplete.has(c.file_path)) continue;
            fixed += markFixed.run(c.id).changes;
          }
        }
      }

      insertRun.run({
        id: runId,
        project_id: projectId,
        category,
        scanner,
        status,
        ref: args.ref ?? null,
        started_at: startedAt,
        finished_at: finishedAt,
        finding_count: status === 'succeeded' && result ? result.findings.length : 0,
        new_count: newFindings.length,
        reopened_count: reopenedFindings.length,
        fixed_count: fixed,
        tool_version: result?.toolVersion ?? null,
        error: error ?? result?.unavailable ?? null,
      });
      const run = selectRun.get(runId) as ScanRun;
      return { run, newFindings, reopenedFindings, updated, fixed };
    })();
  };

  return {
    recordRun,
    listFindings(projectId, opts) {
      const where = ['project_id = ?'];
      const params: unknown[] = [projectId];
      if (opts?.status) {
        where.push('status = ?');
        params.push(opts.status);
      }
      if (opts?.category) {
        where.push('category = ?');
        params.push(opts.category);
      }
      const rows = db
        .prepare(
          `SELECT * FROM security_scan_findings WHERE ${where.join(' AND ')}
            ORDER BY last_seen_at DESC, id`,
        )
        .all(...params) as ScanFindingRow[];
      return rows.map(fromRow);
    },
    getFinding: get,
    countOpenByCategory(projectId) {
      const counts = Object.fromEntries(
        SCAN_CATEGORIES.map((c) => [c, emptySeverityCounts()]),
      ) as CategorySeverityCounts;
      const rows = countOpen.all(projectId) as Array<{
        category: string;
        severity: string;
        n: number;
      }>;
      for (const r of rows) {
        const bucket = counts[r.category as ScanCategory];
        if (bucket) bucket[normalizeSeverity(r.severity)] += r.n;
      }
      return counts;
    },
    dismissFinding({ projectId, id, reason = null, dismissedBy = null, now = Date.now() }) {
      if (!selectFinding.get(projectId, id)) return null;
      setDismissed.run(reason, dismissedBy, now, projectId, id);
      return get(projectId, id);
    },
    setTriage(projectId, id, triage) {
      if (!selectFinding.get(projectId, id)) return null;
      setTriageStmt.run(triage === null ? null : JSON.stringify(triage), projectId, id);
      return get(projectId, id);
    },
    listRuns(projectId, opts) {
      const limit = Math.max(1, Math.min(opts?.limit ?? 50, 500));
      if (opts?.scanner) {
        return db
          .prepare(
            `SELECT * FROM security_scan_runs WHERE project_id = ? AND scanner = ?
              ORDER BY finished_at DESC, id LIMIT ?`,
          )
          .all(projectId, opts.scanner, limit) as ScanRun[];
      }
      return db
        .prepare(
          `SELECT * FROM security_scan_runs WHERE project_id = ?
            ORDER BY finished_at DESC, id LIMIT ?`,
        )
        .all(projectId, limit) as ScanRun[];
    },
  };
}

function toParams(f: ScanFindingInput, category: ScanCategory, now: number, runId: string) {
  return {
    category,
    rule_id: f.ruleId,
    severity: normalizeSeverity(f.severity),
    title: f.title,
    description: f.description,
    file_path: f.filePath ?? null,
    line: typeof f.line === 'number' && Number.isFinite(f.line) ? Math.trunc(f.line) : null,
    resource: f.resource ?? null,
    fingerprint: f.fingerprint,
    controls: JSON.stringify(Array.isArray(f.controls) ? f.controls : []),
    snippet: storedSnippet(category, f.snippet),
    now,
    last_scan_id: runId,
  };
}
