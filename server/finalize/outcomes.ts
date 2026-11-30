/**
 * A terminal metric is also the outcome ledger row. Other metric events remain
 * append-only. Attribution is a completion-time snapshot, never a join against
 * today's agent defaults. card_labels preserves the board's comma-separated
 * representation; NULL means unavailable, while '' means no labels.
 */
import type Database from 'better-sqlite3';

const OUTCOME_COLUMNS = {
  agent_id: 'TEXT',
  engine: 'TEXT',
  model: 'TEXT',
  session_id: 'TEXT',
  card_labels: 'TEXT',
  final_status: 'TEXT',
  fix_round_count: 'INTEGER',
  reviewer_verdict: 'TEXT',
  failure_reason: 'TEXT',
} as const;

export function migrateFinalizeOutcomes(db: Database.Database): void {
  db.transaction(() => {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(finalize_metrics)').all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    for (const [name, type] of Object.entries(OUTCOME_COLUMNS)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE finalize_metrics ADD COLUMN ${name} ${type}`);
    }
    // Push/cancel/recovery can change the terminal state after the orchestrator
    // returned. Keep its one summary current atomically with that state write.
    // Legacy events stay untouched: they have no final_status snapshot.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS finalize_outcome_follow_run
      AFTER UPDATE OF status, failure_reason, reviewer_verdict ON finalize_runs
      WHEN NEW.ended_at IS NOT NULL
      BEGIN
        UPDATE finalize_metrics
           SET final_status = NEW.status,
               labels = json_set(labels, '$.status', NEW.status),
               failure_reason = NEW.failure_reason,
               reviewer_verdict = NEW.reviewer_verdict
         WHERE run_id = NEW.id AND metric_name = 'finalize_run_completed'
           AND final_status IS NOT NULL;
      END;
    `);
  })();
}

/**
 * One SQLite statement selects or inserts the row id, so concurrent/repeated
 * completion calls cannot append a second outcome. Unlike a new UNIQUE index,
 * this also tolerates historical duplicate events without deleting old data.
 *
 * messages.engine/model are the resolved spawn values (including failover).
 * Ignore reviewer/advisor messages in the development session. Legacy messages
 * have no agent_id; fall back to the session only when no attributed turn exists.
 * Keep the engine/model pair together rather than mixing two different sources.
 */
export const UPSERT_FINALIZE_OUTCOME_SQL = `
  INSERT INTO finalize_metrics (
    id, project_id, metric_name, labels, value, run_id, observed_at,
    agent_id, engine, model, session_id, card_labels,
    final_status, fix_round_count, reviewer_verdict, failure_reason
  )
  SELECT
    (SELECT id FROM finalize_metrics
      WHERE project_id = @projectId AND run_id = @runId
        AND metric_name = 'finalize_run_completed' ORDER BY id LIMIT 1),
    @projectId, 'finalize_run_completed',
    json_object('status', r.status, 'trigger_source', @triggerSource), 1, r.id, @observedAt,
    NULLIF(s.agent_id, ''),
    CASE WHEN m.id IS NOT NULL THEN m.engine ELSE NULLIF(s.engine, '') END,
    CASE WHEN m.id IS NOT NULL THEN NULLIF(m.model, '') ELSE NULLIF(s.model, '') END,
    r.session_id, c.labels, r.status, @fixRoundCount, r.reviewer_verdict, r.failure_reason
  FROM finalize_runs r
  LEFT JOIN sessions s ON s.id = r.session_id
  LEFT JOIN kanban_cards c ON c.id = r.card_id
  LEFT JOIN messages m ON m.rowid = (
    SELECT turn.rowid FROM messages turn
    WHERE turn.session_id = r.session_id AND turn.role = 'assistant'
      AND (turn.agent_id = s.agent_id OR turn.agent_id IS NULL)
      AND NULLIF(turn.engine, '') IS NOT NULL
    ORDER BY turn.created_at DESC, turn.rowid DESC LIMIT 1
  )
  WHERE r.id = @runId AND r.project_id = @projectId
  ON CONFLICT(id) DO UPDATE SET
    labels = excluded.labels,
    agent_id = COALESCE(finalize_metrics.agent_id, excluded.agent_id),
    engine = CASE WHEN finalize_metrics.final_status IS NULL THEN excluded.engine ELSE finalize_metrics.engine END,
    model = CASE WHEN finalize_metrics.final_status IS NULL THEN excluded.model ELSE finalize_metrics.model END,
    session_id = COALESCE(finalize_metrics.session_id, excluded.session_id),
    card_labels = COALESCE(finalize_metrics.card_labels, excluded.card_labels),
    final_status = excluded.final_status,
    fix_round_count = excluded.fix_round_count,
    reviewer_verdict = excluded.reviewer_verdict,
    failure_reason = excluded.failure_reason
`;
