/**
 * Persistence for the non-dependency security scanners (secret, code, iac,
 * cloud). Dependency findings stay in `findings-store.ts`; the list API merges
 * both.
 *
 *   security_scan_findings  one row per (project, scanner, rule, fingerprint).
 *                           open -> fixed when a later successful run of the
 *                           same scanner no longer reports it; dismissed is
 *                           sticky across re-scans. A finding the project's
 *                           allowlist matches (`suppressedBy`) is dismissed
 *                           with `dismissed_by = 'allowlist'` instead of
 *                           being left out, and reopens once no entry
 *                           matches; a person's dismissal is never touched.
 *   security_scan_runs      one row per scanner run with its outcome, so a
 *                           failed or unavailable engine is visible instead of
 *                           looking like a clean scan.
 *
 * The fixed sweep uses the run id stamped in `last_scan_id`, scoped to the
 * scanner that ran, and only after a successful run: a failed or unavailable
 * run records itself and touches no finding. Findings in files the run could
 * not fully read (`incompletePaths`) are not swept either, nor findings in a
 * scope the run did not cover (`coveredScopes`: another account or a region
 * no longer scanned), and neither are
 * findings of a rule the run could not evaluate (`notEvaluated`, e.g. a cloud
 * check that hit AccessDenied): losing a permission must not read as a fix.
 */

import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { Severity } from './types.js';
import {
  SCAN_CATEGORIES,
  type ScanCategory,
  type ScanFindingInput,
  type ScanNotEvaluated,
  type ScanRunResult,
  type SecurityRunCategory,
} from './scan-types.js';
import { ALLOWLIST_DISMISSED_BY } from '../../shared/utils/secretsAllowlist.js';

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
    scope TEXT,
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
    error TEXT,
    not_evaluated TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_security_scan_runs_project
    ON security_scan_runs(project_id, scanner, finished_at);

  CREATE TABLE IF NOT EXISTS security_scan_card_pending (
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, kind, finding_id)
  );

  -- Findings an Auto-fix session was handed, so later scans do not hand them
  -- again. A row lives only while its finding is open: every write here that
  -- changes a finding's status drops the rows of findings that are not open,
  -- in the same transaction, so a finding that reopens is due again whichever
  -- path reopened it.
  CREATE TABLE IF NOT EXISTS security_scan_autofix_handed (
    project_id TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    handed_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, finding_id)
  );
`;

/**
 * Heal installs whose tables predate security_scan_runs.not_evaluated or
 * security_scan_findings.scope. CREATE TABLE IF NOT EXISTS never adds a
 * column, so a probe per column decides. Idempotent; call after exec'ing
 * {@link SECURITY_SCAN_SCHEMA}.
 */
export function migrateSecurityScanSchema(db: Database.Database): void {
  try {
    db.prepare('SELECT not_evaluated FROM security_scan_runs LIMIT 1').get();
  } catch {
    db.exec('ALTER TABLE security_scan_runs ADD COLUMN not_evaluated TEXT');
  }
  try {
    db.prepare('SELECT scope FROM security_scan_findings LIMIT 1').get();
  } catch {
    db.exec('ALTER TABLE security_scan_findings ADD COLUMN scope TEXT');
  }
}

export type ScanFindingStatus = 'open' | 'fixed' | 'dismissed';
export type ScanRunStatus = 'succeeded' | 'failed' | 'unavailable';

/** Advisory AI verdict on a finding. Never changes the finding's status. */
export interface ScanFindingTriage {
  verdict: 'likely_real' | 'likely_false_positive' | 'needs_review';
  explanation: string;
  suggestedFix?: string;
  /** Model that produced the verdict. */
  model?: string;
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
  /** Sweep scope (cloud: `<account>/<region>`), null for repo scanners. */
  scope: string | null;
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
  /** `dependency` rows come from {@link ScanFindingsStore.recordDependencyRun}. */
  category: SecurityRunCategory;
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
  /** Rules this run could not evaluate, with why. Null when every rule ran. */
  not_evaluated: ScanNotEvaluated[] | null;
}

interface ScanRunRow extends Omit<ScanRun, 'not_evaluated'> {
  not_evaluated: string | null;
}

export interface RecordRunSummary {
  run: ScanRun;
  /** Findings first seen this run, open (card-worthy). Allowlisted ones are not here. */
  newFindings: ScanFinding[];
  /**
   * Findings open again: fixed ones that reappeared (regressions) and
   * allowlisted ones no entry matches any more. Card-worthy.
   */
  reopenedFindings: ScanFinding[];
  /** Known findings refreshed in place (includes sticky dismissed ones). */
  updated: number;
  /** Open or allowlisted findings of this scanner the run no longer reported. */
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
  /**
   * Queue this run's new and reopened high/critical findings for the scan
   * card, in the same transaction that persists them (see
   * {@link ScanFindingsStore.deliverPendingCard}).
   */
  queueCard?: boolean;
}

/** Which table a finding owed a card lives in. */
export type PendingCardKind = 'dependency' | 'scan';

/** Findings persisted by a scan whose card has not been created yet. */
export interface PendingCardFindings {
  dependency: string[];
  scan: string[];
}

const CARD_QUEUE_SEVERITIES: ReadonlySet<string> = new Set(['critical', 'high']);

/** Scanner name the dependency (OSV) audit's runs are recorded under. */
export const DEPENDENCY_SCANNER = 'osv';

/**
 * Outcome of one dependency (OSV) scan, recorded next to the scanner runs so
 * every category's latest run reads from one table. Findings stay in
 * `security_findings`; this writes the run row only.
 */
export interface RecordDependencyRunArgs {
  projectId: string;
  status: ScanRunStatus;
  ref?: string | null;
  startedAt: number;
  finishedAt: number;
  findingCount?: number;
  newCount?: number;
  reopenedCount?: number;
  fixedCount?: number;
  /** Failure message (failed) or why the scan could not run (unavailable). */
  error?: string | null;
}

export interface ScanFindingsStore {
  recordRun(args: RecordRunArgs): RecordRunSummary;
  recordDependencyRun(args: RecordDependencyRunArgs): ScanRun;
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
  /** The most recent run of every scanner that has run for the project. */
  latestRuns(projectId: string): ScanRun[];
  /**
   * Remember findings that are owed a card. Call it inside the transaction
   * that persists them, so a finding is never stored without either a card
   * or a queued one.
   */
  queueCardFindings(projectId: string, kind: PendingCardKind, ids: string[], now?: number): void;
  /**
   * Hand every queued finding to `deliver` inside one transaction. The queue
   * is cleared only when `deliver` returns normally; when it throws, the
   * transaction rolls back and the findings stay queued for the next scan.
   */
  deliverPendingCard<T>(projectId: string, deliver: (pending: PendingCardFindings) => T): T;
  /** Record that an Auto-fix session was handed these findings. */
  markAutofixHanded(projectId: string, ids: string[], sessionId: string, now?: number): void;
  /** Findings an Auto-fix session has been handed. */
  autofixHandedIds(projectId: string): Set<string>;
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
       file_path, line, resource, scope, fingerprint, controls, snippet, status,
       first_seen_at, last_seen_at, last_scan_id)
    VALUES
      (@id, @project_id, @category, @scanner, @rule_id, @severity, @title, @description,
       @file_path, @line, @resource, @scope, @fingerprint, @controls, @snippet, 'open',
       @now, @now, @last_scan_id)
  `);
  // Dismissed stays dismissed; open and fixed both become open (a fixed
  // finding that is reported again is a regression). A reopened finding
  // loses its triage: the verdict was about code that has since changed.
  // SQLite evaluates every SET expression against the old row, so the triage
  // CASE sees the status before this update.
  const updateFinding = db.prepare(`
    UPDATE security_scan_findings
       SET category = @category,
           severity = @severity,
           title = @title,
           description = @description,
           file_path = @file_path,
           line = @line,
           resource = @resource,
           scope = @scope,
           controls = @controls,
           snippet = @snippet,
           last_seen_at = @now,
           last_scan_id = @last_scan_id,
           triage = CASE WHEN status = 'fixed' THEN NULL ELSE triage END,
           status = CASE WHEN status = 'dismissed' THEN 'dismissed' ELSE 'open' END
     WHERE id = @id
  `);
  // Allowlist-dismissed findings are swept too: the scan still reports them,
  // so one that is no longer reported is gone from the code.
  const SWEEPABLE = `(status = 'open' OR (status = 'dismissed' AND dismissed_by = '${ALLOWLIST_DISMISSED_BY}'))`;
  const FIXED_SET = `status = 'fixed', dismiss_reason = NULL, dismissed_by = NULL, dismissed_at = NULL`;
  const sweepFixed = db.prepare(`
    UPDATE security_scan_findings
       SET ${FIXED_SET}
     WHERE project_id = ? AND scanner = ? AND ${SWEEPABLE}
       AND (last_scan_id IS NULL OR last_scan_id <> ?)
  `);
  const sweepCandidates = db.prepare(`
    SELECT id, file_path, rule_id, scope FROM security_scan_findings
     WHERE project_id = ? AND scanner = ? AND ${SWEEPABLE}
       AND (last_scan_id IS NULL OR last_scan_id <> ?)
  `);
  const markFixed = db.prepare(`UPDATE security_scan_findings SET ${FIXED_SET} WHERE id = ?`);
  // A changed reason (another entry now matches) restamps the time.
  const setAllowlisted = db.prepare(`
    UPDATE security_scan_findings
       SET dismissed_at = CASE
             WHEN status = 'dismissed' AND dismissed_by = '${ALLOWLIST_DISMISSED_BY}'
              AND dismiss_reason = @reason THEN dismissed_at
             ELSE @now END,
           status = 'dismissed',
           dismiss_reason = @reason,
           dismissed_by = '${ALLOWLIST_DISMISSED_BY}'
     WHERE id = @id
  `);
  const reopenAllowlisted = db.prepare(`
    UPDATE security_scan_findings
       SET status = 'open', dismiss_reason = NULL, dismissed_by = NULL, dismissed_at = NULL,
           triage = NULL
     WHERE id = ? AND status = 'dismissed' AND dismissed_by = '${ALLOWLIST_DISMISSED_BY}'
  `);
  const insertRun = db.prepare(`
    INSERT INTO security_scan_runs
      (id, project_id, category, scanner, status, ref, started_at, finished_at,
       finding_count, new_count, reopened_count, fixed_count, tool_version, error,
       not_evaluated)
    VALUES
      (@id, @project_id, @category, @scanner, @status, @ref, @started_at, @finished_at,
       @finding_count, @new_count, @reopened_count, @fixed_count, @tool_version, @error,
       @not_evaluated)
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

  const insertPending = db.prepare(`
    INSERT OR IGNORE INTO security_scan_card_pending (project_id, kind, finding_id, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const selectPending = db.prepare(
    `SELECT kind, finding_id FROM security_scan_card_pending WHERE project_id = ?
      ORDER BY created_at, finding_id`,
  );
  const clearPending = db.prepare(`DELETE FROM security_scan_card_pending WHERE project_id = ?`);
  const queueCard = (
    projectId: string,
    kind: PendingCardKind,
    ids: string[],
    now: number = Date.now(),
  ): void => {
    for (const id of ids) insertPending.run(projectId, kind, id, now);
  };

  const insertAutofixHanded = db.prepare(`
    INSERT OR REPLACE INTO security_scan_autofix_handed (project_id, finding_id, session_id, handed_at)
    VALUES (?, ?, ?, ?)
  `);
  const selectAutofixHanded = db.prepare(
    `SELECT finding_id FROM security_scan_autofix_handed WHERE project_id = ?`,
  );
  const pruneAutofixHanded = db.prepare(`
    DELETE FROM security_scan_autofix_handed
     WHERE project_id = ?
       AND finding_id NOT IN (
         SELECT id FROM security_scan_findings WHERE project_id = ? AND status = 'open'
       )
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
          const reason = f.suppressedBy || null;
          if (existing) {
            updateFinding.run({ ...params, id: existing.id });
            updated++;
            const byAllowlist =
              existing.status === 'dismissed' && existing.dismissed_by === ALLOWLIST_DISMISSED_BY;
            if (reason) {
              // A person's dismissal stays theirs.
              if (existing.status !== 'dismissed' || byAllowlist) {
                setAllowlisted.run({ id: existing.id, reason, now: finishedAt });
              }
            } else if (byAllowlist) {
              reopenAllowlisted.run(existing.id);
              reopenedFindings.push(get(projectId, existing.id) as ScanFinding);
            } else if (existing.status === 'fixed') {
              reopenedFindings.push(get(projectId, existing.id) as ScanFinding);
            }
          } else {
            const id = uuidv4();
            insertFinding.run({ ...params, id, project_id: projectId, scanner });
            if (reason) setAllowlisted.run({ id, reason, now: finishedAt });
            else newFindings.push(get(projectId, id) as ScanFinding);
          }
        }
        if (args.queueCard) {
          queueCard(
            projectId,
            'scan',
            [...newFindings, ...reopenedFindings]
              .filter((f) => CARD_QUEUE_SEVERITIES.has(f.severity))
              .map((f) => f.id),
            finishedAt,
          );
        }
        const incomplete = new Set(result.incompletePaths ?? []);
        const skippedRules = new Set((result.notEvaluated ?? []).map((n) => n.ruleId));
        const covered = result.coveredScopes ? new Set(result.coveredScopes) : null;
        if (incomplete.size === 0 && skippedRules.size === 0 && covered === null) {
          fixed = sweepFixed.run(projectId, scanner, runId).changes;
        } else {
          const candidates = sweepCandidates.all(projectId, scanner, runId) as Array<{
            id: string;
            file_path: string | null;
            rule_id: string;
            scope: string | null;
          }>;
          for (const c of candidates) {
            if (c.file_path !== null && incomplete.has(c.file_path)) continue;
            if (skippedRules.has(c.rule_id)) continue;
            // A scope the run did not inspect (an unscoped region, another
            // account, or a row written before scopes existed) proves nothing.
            if (covered !== null && (c.scope === null || !covered.has(c.scope))) continue;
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
        not_evaluated:
          status === 'succeeded' && result?.notEvaluated?.length
            ? JSON.stringify(result.notEvaluated)
            : null,
      });
      // Only a successful run changes statuses. A finding it fixed or
      // allowlisted loses its Auto-fix handed record here, so one that comes
      // back later starts with none.
      if (status === 'succeeded') pruneAutofixHanded.run(projectId, projectId);
      const run = runFromRow(selectRun.get(runId) as ScanRunRow);
      return { run, newFindings, reopenedFindings, updated, fixed };
    })();
  };

  const latestRunsStmt = db.prepare(`
    SELECT * FROM (
      SELECT r.*, ROW_NUMBER() OVER (
        PARTITION BY scanner ORDER BY finished_at DESC, started_at DESC, id
      ) AS rn
      FROM security_scan_runs r WHERE project_id = ?
    ) WHERE rn = 1 ORDER BY category, scanner
  `);

  return {
    recordRun,
    queueCardFindings: queueCard,
    markAutofixHanded(projectId, ids, sessionId, now = Date.now()) {
      db.transaction(() => {
        for (const id of ids) insertAutofixHanded.run(projectId, id, sessionId, now);
      })();
    },
    autofixHandedIds(projectId) {
      return new Set(
        (selectAutofixHanded.all(projectId) as Array<{ finding_id: string }>).map(
          (r) => r.finding_id,
        ),
      );
    },
    deliverPendingCard(projectId, deliver) {
      return db.transaction(() => {
        const rows = selectPending.all(projectId) as Array<{ kind: string; finding_id: string }>;
        const pending: PendingCardFindings = { dependency: [], scan: [] };
        for (const r of rows) {
          if (r.kind === 'dependency') pending.dependency.push(r.finding_id);
          else if (r.kind === 'scan') pending.scan.push(r.finding_id);
        }
        const out = deliver(pending);
        clearPending.run(projectId);
        return out;
      })();
    },
    recordDependencyRun(args) {
      const id = uuidv4();
      insertRun.run({
        id,
        project_id: args.projectId,
        category: 'dependency',
        scanner: DEPENDENCY_SCANNER,
        status: args.status,
        ref: args.ref ?? null,
        started_at: args.startedAt,
        finished_at: args.finishedAt,
        finding_count: args.findingCount ?? 0,
        new_count: args.newCount ?? 0,
        reopened_count: args.reopenedCount ?? 0,
        fixed_count: args.fixedCount ?? 0,
        tool_version: null,
        error: args.error ?? null,
        not_evaluated: null,
      });
      return runFromRow(selectRun.get(id) as ScanRunRow);
    },
    latestRuns(projectId) {
      const rows = latestRunsStmt.all(projectId) as Array<ScanRunRow & { rn?: number }>;
      return rows.map((row) => {
        delete row.rn;
        return runFromRow(row);
      });
    },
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
      db.transaction(() => {
        setDismissed.run(reason, dismissedBy, now, projectId, id);
        pruneAutofixHanded.run(projectId, projectId);
      })();
      return get(projectId, id);
    },
    setTriage(projectId, id, triage) {
      if (!selectFinding.get(projectId, id)) return null;
      setTriageStmt.run(triage === null ? null : JSON.stringify(triage), projectId, id);
      return get(projectId, id);
    },
    listRuns(projectId, opts) {
      const limit = Math.max(1, Math.min(opts?.limit ?? 50, 500));
      const rows = opts?.scanner
        ? (db
            .prepare(
              `SELECT * FROM security_scan_runs WHERE project_id = ? AND scanner = ?
                ORDER BY finished_at DESC, id LIMIT ?`,
            )
            .all(projectId, opts.scanner, limit) as ScanRunRow[])
        : (db
            .prepare(
              `SELECT * FROM security_scan_runs WHERE project_id = ?
                ORDER BY finished_at DESC, id LIMIT ?`,
            )
            .all(projectId, limit) as ScanRunRow[]);
      return rows.map(runFromRow);
    },
  };
}

function runFromRow(row: ScanRunRow): ScanRun {
  const parsed = parseJson<unknown>(row.not_evaluated, null);
  const notEvaluated = Array.isArray(parsed)
    ? parsed.filter(
        (n): n is ScanNotEvaluated =>
          typeof n === 'object' &&
          n !== null &&
          typeof (n as ScanNotEvaluated).ruleId === 'string' &&
          typeof (n as ScanNotEvaluated).reason === 'string',
      )
    : null;
  return { ...row, not_evaluated: notEvaluated };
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
    scope: f.scope ?? null,
    fingerprint: f.fingerprint,
    controls: JSON.stringify(Array.isArray(f.controls) ? f.controls : []),
    snippet: storedSnippet(category, f.snippet),
    now,
    last_scan_id: runId,
  };
}
