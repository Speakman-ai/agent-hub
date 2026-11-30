import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { FINALIZE_METRICS_SCHEMA } from './metrics-schema.js';
import { migrateFinalizeOutcomes, UPSERT_FINALIZE_OUTCOME_SQL } from './outcomes.js';
import { recordRunCompleted } from './metrics.js';
import type { FinalizeMetricRow } from '../types.js';

const databases: Database.Database[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

function fixture() {
  const db = new Database(':memory:');
  databases.push(db);
  db.exec(FINALIZE_METRICS_SCHEMA);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT, engine TEXT, model TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, agent_id TEXT, engine TEXT, model TEXT, created_at TEXT);
    CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, labels TEXT);
    CREATE TABLE finalize_runs (id TEXT PRIMARY KEY, project_id TEXT, session_id TEXT, card_id TEXT, status TEXT, reviewer_verdict TEXT, failure_reason TEXT, ended_at INTEGER);
    INSERT INTO sessions VALUES ('s', 'dev', 'configured-engine', 'configured-model');
    INSERT INTO kanban_cards VALUES ('c', 'self-improvement,backend');
    INSERT INTO messages VALUES ('m1', 's', 'assistant', 'dev', 'actual-engine', 'actual-model', '2026-11-30 01:00:00');
    INSERT INTO messages VALUES ('m2', 's', 'assistant', 'reviewer', 'review-engine', 'review-model', '2026-11-30 02:00:00');
  `);
  return db;
}

function complete(db: Database.Database, runId: string, fixRoundCount = 2) {
  recordRunCompleted(
    { stmts: { upsertFinalizeOutcome: db.prepare(UPSERT_FINALIZE_OUTCOME_SQL) }, now: () => 1234 },
    { projectId: 'p', runId, triggerSource: 'ui_button', fixRoundCount },
  );
}

function outcome(db: Database.Database, runId: string) {
  return db
    .prepare('SELECT * FROM finalize_metrics WHERE run_id = ?')
    .get(runId) as FinalizeMetricRow;
}

describe('Finalize outcome persistence', () => {
  it('migrates legacy rows without changing their values and can run twice', () => {
    const db = fixture();
    db.exec(`INSERT INTO finalize_metrics (project_id, metric_name, labels, run_id, observed_at)
      VALUES ('p', 'finalize_run_completed', '{"status":"failed"}', 'old', 42)`);
    migrateFinalizeOutcomes(db);
    migrateFinalizeOutcomes(db);
    expect(outcome(db, 'old')).toMatchObject({
      id: 1,
      observed_at: 42,
      labels: '{"status":"failed"}',
      value: 1,
      agent_id: null,
      engine: null,
      model: null,
      session_id: null,
      card_labels: null,
      final_status: null,
      fix_round_count: null,
      reviewer_verdict: null,
      failure_reason: null,
    });
  });

  it.each([
    ['ready_to_push', 'approved', null],
    ['failed', 'changes_requested', 'fix_dispatch_failed'],
  ])('writes attribution and summary for %s', (status, verdict, reason) => {
    const db = fixture();
    migrateFinalizeOutcomes(db);
    db.prepare('INSERT INTO finalize_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'r',
      'p',
      's',
      'c',
      status,
      verdict,
      reason,
      1234,
    );
    complete(db, 'r');
    expect(outcome(db, 'r')).toMatchObject({
      agent_id: 'dev',
      engine: 'actual-engine',
      model: 'actual-model',
      session_id: 's',
      card_labels: 'self-improvement,backend',
      final_status: status,
      fix_round_count: 2,
      reviewer_verdict: verdict,
      failure_reason: reason,
    });
    expect(JSON.parse(outcome(db, 'r').labels)).toEqual({ status, trigger_source: 'ui_button' });
    complete(db, 'r');
    expect(db.prepare('SELECT COUNT(*) AS n FROM finalize_metrics').get()).toEqual({ n: 1 });
  });

  it('updates the same outcome after push or a late failure without changing attribution', () => {
    const db = fixture();
    migrateFinalizeOutcomes(db);
    db.exec(
      "INSERT INTO finalize_runs VALUES ('r', 'p', 's', 'c', 'ready_to_push', 'approved', NULL, 1234)",
    );
    complete(db, 'r');
    db.exec("UPDATE sessions SET engine = 'later-engine', model = 'later-model'");
    db.exec("UPDATE finalize_runs SET status = 'pushed', ended_at = 2000 WHERE id = 'r'");
    expect(outcome(db, 'r')).toMatchObject({
      final_status: 'pushed',
      engine: 'actual-engine',
      observed_at: 1234,
    });
    expect(JSON.parse(outcome(db, 'r').labels).status).toBe('pushed');
    db.exec(
      "UPDATE finalize_runs SET status = 'infra_error', failure_reason = 'github_push_5xx' WHERE id = 'r'",
    );
    expect(outcome(db, 'r')).toMatchObject({
      final_status: 'infra_error',
      failure_reason: 'github_push_5xx',
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM finalize_metrics').get()).toEqual({ n: 1 });
  });

  it('uses the latest same-second turn, including legacy untagged turns, without mixing models', () => {
    const db = fixture();
    migrateFinalizeOutcomes(db);
    db.exec(`
      INSERT INTO messages VALUES ('m3', 's', 'assistant', NULL, 'failover-engine', NULL, '2026-11-30 01:00:00');
      UPDATE kanban_cards SET labels = '';
      INSERT INTO finalize_runs VALUES ('r', 'p', 's', 'c', 'failed', NULL, 'error', 1234);
    `);
    complete(db, 'r');
    expect(outcome(db, 'r')).toMatchObject({
      engine: 'failover-engine',
      model: null,
      card_labels: '',
    });
    db.exec(`
      UPDATE messages SET engine = 'later-engine', model = 'later-model';
      UPDATE kanban_cards SET labels = 'later-label';
    `);
    complete(db, 'r');
    expect(outcome(db, 'r')).toMatchObject({
      engine: 'failover-engine',
      model: null,
      card_labels: '',
    });
  });

  it('uses session metadata when there is no attributed turn and keeps missing metadata null', () => {
    const db = fixture();
    migrateFinalizeOutcomes(db);
    db.exec(
      "DELETE FROM messages; INSERT INTO finalize_runs VALUES ('r', 'p', 's', 'c', 'failed', NULL, 'error', 1234)",
    );
    complete(db, 'r', 0);
    expect(outcome(db, 'r')).toMatchObject({
      engine: 'configured-engine',
      model: 'configured-model',
      fix_round_count: 0,
      reviewer_verdict: null,
    });
    db.exec(
      "INSERT INTO finalize_runs VALUES ('missing', 'p', NULL, 'absent', 'failed', NULL, 'error', 1234)",
    );
    complete(db, 'missing', 0);
    expect(outcome(db, 'missing')).toMatchObject({
      agent_id: null,
      engine: null,
      model: null,
      session_id: null,
      card_labels: null,
    });
  });
});
