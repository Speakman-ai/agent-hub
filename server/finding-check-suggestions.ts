/**
 * Repeated review findings become check suggestions.
 *
 * A finding key (`finalize_review_findings.fingerprint`, a hash of file path +
 * category) raised in at least the project's threshold of separate sessions is
 * a missing check. Counting sessions rather than rounds or runs keeps one long
 * Finalize loop from tripping it on its own.
 *
 * A key stops being suggested once any `correction_checks` row carries it
 * (started or shipped: a running check session already covers it) or a person
 * dismissed it. Dismissals are permanent until undone.
 *
 * Computed on read, so the reviewer pass never pays for it.
 */
import {
  DEFAULT_FINDING_CHECK_THRESHOLD,
  MAX_FINDING_CHECK_EXAMPLES,
  type FindingCheckSuggestion,
} from '../shared/utils/correctionCheck.js';
import { getDb } from './db.js';

export interface FindingCheckSettings {
  threshold: number;
  updatedBy: string | null;
  updatedAt: number | null;
}

export interface FindingCheckDismissal {
  projectId: string;
  findingKey: string;
  dismissedBy: string | null;
  dismissedAt: number;
}

export function getFindingCheckSettings(projectId: string): FindingCheckSettings {
  const row = getDb()
    .prepare(
      'SELECT session_threshold, updated_by, updated_at FROM finding_check_suggestion_settings WHERE project_id = ?',
    )
    .get(projectId) as
    | { session_threshold: number; updated_by: string | null; updated_at: number }
    | undefined;
  if (!row) return { threshold: DEFAULT_FINDING_CHECK_THRESHOLD, updatedBy: null, updatedAt: null };
  return { threshold: row.session_threshold, updatedBy: row.updated_by, updatedAt: row.updated_at };
}

export function setFindingCheckThreshold(
  projectId: string,
  threshold: number,
  updatedBy: string | null,
  now = Date.now(),
): FindingCheckSettings {
  getDb()
    .prepare(
      `INSERT INTO finding_check_suggestion_settings (project_id, session_threshold, updated_by, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         session_threshold = excluded.session_threshold,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .run(projectId, threshold, updatedBy, now);
  return getFindingCheckSettings(projectId);
}

export function dismissFindingCheckSuggestion(
  projectId: string,
  findingKey: string,
  dismissedBy: string | null,
  now = Date.now(),
): FindingCheckDismissal {
  getDb()
    .prepare(
      `INSERT INTO finding_check_suggestion_dismissals (project_id, finding_key, dismissed_by, dismissed_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, finding_key) DO NOTHING`,
    )
    .run(projectId, findingKey, dismissedBy, now);
  const row = getDb()
    .prepare(
      'SELECT * FROM finding_check_suggestion_dismissals WHERE project_id = ? AND finding_key = ?',
    )
    .get(projectId, findingKey) as {
    project_id: string;
    finding_key: string;
    dismissed_by: string | null;
    dismissed_at: number;
  };
  return {
    projectId: row.project_id,
    findingKey: row.finding_key,
    dismissedBy: row.dismissed_by,
    dismissedAt: row.dismissed_at,
  };
}

/** Undo a dismissal. Returns false when there was none. */
export function undismissFindingCheckSuggestion(projectId: string, findingKey: string): boolean {
  return (
    getDb()
      .prepare(
        'DELETE FROM finding_check_suggestion_dismissals WHERE project_id = ? AND finding_key = ?',
      )
      .run(projectId, findingKey).changes > 0
  );
}

/** True when the project has persisted findings under this key. */
export function findingKeyExists(projectId: string, findingKey: string): boolean {
  return !!getDb()
    .prepare(
      'SELECT 1 FROM finalize_review_findings WHERE project_id = ? AND fingerprint = ? LIMIT 1',
    )
    .get(projectId, findingKey);
}

// Each finding with the session its review belonged to. Rounds carry the
// session; older rounds without one fall back to the run's session.
// Environment findings are about the runner, not the code, so no check fixes them.
const FINDINGS_WITH_SESSION = `
  SELECT f.id, f.fingerprint, f.file_path, f.category, f.body, f.thread_id,
         f.run_id, f.round, f.created_at,
         COALESCE(r.session_id, fr.session_id) AS session_id
    FROM finalize_review_findings f
    LEFT JOIN finalize_review_rounds r ON r.id = f.round_id
    LEFT JOIN finalize_runs fr ON fr.id = f.run_id
   WHERE f.project_id = @projectId AND f.category != 'environment'
`;

export interface ListFindingCheckSuggestionsOptions {
  threshold?: number;
  /** Only patterns this Finalize run raised; adds `latestRoundInRun`. */
  runId?: string;
  /**
   * Whether the caller may read a session. The source finding (its id and
   * body) only comes from a readable session, and examples from other
   * sessions lose their name and agent. Omit to treat every session as readable.
   */
  canReadSession?: (sessionId: string) => boolean;
}

export function listFindingCheckSuggestions(
  projectId: string,
  opts: ListFindingCheckSuggestionsOptions = {},
): FindingCheckSuggestion[] {
  const db = getDb();
  const threshold = opts.threshold ?? getFindingCheckSettings(projectId).threshold;
  const runFilter = opts.runId
    ? 'AND fingerprint IN (SELECT fingerprint FROM finalize_review_findings WHERE run_id = @runId)'
    : '';
  const groups = db
    .prepare(
      `WITH f AS (${FINDINGS_WITH_SESSION})
       SELECT fingerprint,
              COUNT(DISTINCT session_id) AS session_count,
              MAX(created_at) AS last_at
         FROM f
        WHERE session_id IS NOT NULL ${runFilter}
          AND NOT EXISTS (SELECT 1 FROM correction_checks c
                           WHERE c.project_id = @projectId AND c.finding_key = f.fingerprint)
          AND NOT EXISTS (SELECT 1 FROM finding_check_suggestion_dismissals d
                           WHERE d.project_id = @projectId AND d.finding_key = f.fingerprint)
        GROUP BY fingerprint
       HAVING session_count >= @threshold
        ORDER BY session_count DESC, last_at DESC`,
    )
    .all({ projectId, threshold, runId: opts.runId ?? null }) as Array<{
    fingerprint: string;
    session_count: number;
    last_at: number;
  }>;
  if (groups.length === 0) return [];

  // Newest threaded findings first; the first one the caller can read is the source.
  const sources = db.prepare(
    `WITH f AS (${FINDINGS_WITH_SESSION})
     SELECT id, file_path, category, body, session_id FROM f
      WHERE fingerprint = @key AND thread_id IS NOT NULL
      ORDER BY created_at DESC, id DESC`,
  );
  const examples = db.prepare(
    `WITH f AS (${FINDINGS_WITH_SESSION})
     SELECT f.session_id, MAX(f.created_at) AS last_at, s.name, s.agent_id
       FROM f LEFT JOIN sessions s ON s.id = f.session_id
      WHERE f.fingerprint = @key AND f.session_id IS NOT NULL
      GROUP BY f.session_id
      ORDER BY last_at DESC
      LIMIT ${MAX_FINDING_CHECK_EXAMPLES}`,
  );
  const canRead = opts.canReadSession ?? (() => true);
  const latestRound = db.prepare(
    'SELECT MAX(round) AS round FROM finalize_review_findings WHERE run_id = ? AND fingerprint = ?',
  );

  const out: FindingCheckSuggestion[] = [];
  for (const g of groups) {
    let src: { id: string; file_path: string; category: string; body: string } | undefined;
    let fallback: { file_path: string; category: string } | undefined;
    for (const row of sources.all({ projectId, key: g.fingerprint }) as Array<{
      id: string;
      file_path: string;
      category: string;
      body: string;
      session_id: string | null;
    }>) {
      fallback ??= row;
      if (row.session_id && canRead(row.session_id)) {
        src = row;
        break;
      }
    }
    // "Turn into a check" needs a finding it can resolve back to its thread.
    if (!fallback) continue;
    const ex = examples.all({ projectId, key: g.fingerprint }) as Array<{
      session_id: string;
      last_at: number;
      name: string | null;
      agent_id: string | null;
    }>;
    const suggestion: FindingCheckSuggestion = {
      findingKey: g.fingerprint,
      filePath: fallback.file_path,
      category: fallback.category,
      sessionCount: g.session_count,
      lastRaisedAt: g.last_at,
      sourceFindingId: src?.id ?? null,
      sourceBody: src?.body ?? null,
      examples: ex.map((e) => {
        const readable = canRead(e.session_id);
        return {
          sessionId: e.session_id,
          name: readable ? e.name : null,
          agentId: readable ? e.agent_id : null,
          lastRaisedAt: e.last_at,
        };
      }),
    };
    if (opts.runId) {
      const r = latestRound.get(opts.runId, g.fingerprint) as { round: number | null } | undefined;
      suggestion.latestRoundInRun = r?.round ?? null;
    }
    out.push(suggestion);
  }
  return out;
}

/** The project a Finalize run belongs to, else null. */
export function projectIdForFinalizeRun(runId: string): string | null {
  const row = getDb().prepare('SELECT project_id FROM finalize_runs WHERE id = ?').get(runId) as
    | { project_id: string }
    | undefined;
  if (row) return row.project_id;
  // Review history can outlive its run row.
  const hist = getDb()
    .prepare('SELECT project_id FROM finalize_review_rounds WHERE run_id = ? LIMIT 1')
    .get(runId) as { project_id: string } | undefined;
  return hist?.project_id ?? null;
}
