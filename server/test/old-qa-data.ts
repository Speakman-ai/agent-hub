/**
 * Puts a database in the state QA against deployed servers left it in, beside
 * records of Finalize QA and the readiness check. Adds the tables and columns
 * that are missing, so it also works on a schema from after their removal.
 */
import type Database from 'better-sqlite3';

const OLD_COLUMNS: Record<string, string[]> = {
  qa_plans: [
    'deploy_environment TEXT',
    'approved_by TEXT',
    'approved_by_server INTEGER NOT NULL DEFAULT 0 CHECK (approved_by_server IN (0, 1))',
    'signed_off_at TEXT',
    'signed_off_by TEXT',
    'auto_rerun INTEGER NOT NULL DEFAULT 1 CHECK (auto_rerun IN (0, 1))',
    'auto_fix INTEGER NOT NULL DEFAULT 0 CHECK (auto_fix IN (0, 1))',
    'max_iterations INTEGER NOT NULL DEFAULT 5 CHECK (max_iterations >= 1)',
    `auto_rerun_trigger TEXT NOT NULL DEFAULT 'deployment'
       CHECK (auto_rerun_trigger IN ('deployment', 'merge', 'fixes_merged'))`,
    'auto_rerun_branch TEXT',
    `auto_rerun_delay_minutes INTEGER NOT NULL DEFAULT 0
       CHECK (auto_rerun_delay_minutes BETWEEN 0 AND 60)`,
    'authoring_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL',
  ],
  qa_runs: ['preview_session_id TEXT', 'auto_rerun_state TEXT'],
  qa_results: ['original_verdict TEXT', 'overridden_by TEXT', 'overridden_at TEXT'],
  qa_environments: [
    "base_url TEXT NOT NULL DEFAULT ''",
    'is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))',
  ],
  finalize_qa_plans: ['copied_from_plan_id TEXT'],
};

export const OLD_QA_TABLES = [
  'qa_project_settings',
  'qa_release_sweep_settings',
  'qa_release_sweep_targets',
  'qa_release_sweeps',
  'qa_session_requests',
];

const columnNames = (db: Database.Database, table: string) =>
  (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);

/** The old columns this database still has, as `table.column`. */
export function oldQaColumns(db: Database.Database): string[] {
  return Object.entries(OLD_COLUMNS).flatMap(([table, columns]) => {
    const present = columnNames(db, table);
    return columns
      .map((c) => c.split(' ')[0]!)
      .filter((c) => present.includes(c))
      .map((c) => `${table}.${c}`);
  });
}

function addOldSchema(db: Database.Database): void {
  db.exec(`
    DROP TABLE IF EXISTS qa_old_data_removal;
    CREATE TABLE IF NOT EXISTS qa_project_settings (
      project_id TEXT PRIMARY KEY, auto_qa_delay_minutes INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS qa_session_requests (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, status TEXT NOT NULL,
      plan_id TEXT REFERENCES qa_plans(id) ON DELETE SET NULL);
    CREATE TABLE IF NOT EXISTS qa_release_sweep_settings (project_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS qa_release_sweep_targets (
      project_id TEXT NOT NULL, environment TEXT NOT NULL, PRIMARY KEY (project_id, environment));
    CREATE TABLE IF NOT EXISTS qa_release_sweeps (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment TEXT NOT NULL,
      deployment_id TEXT NOT NULL UNIQUE, target_url TEXT NOT NULL,
      plan_id TEXT REFERENCES qa_plans(id) ON DELETE SET NULL,
      run_id TEXT REFERENCES qa_runs(id) ON DELETE SET NULL,
      feature_cap INTEGER NOT NULL, token_budget INTEGER NOT NULL);
  `);
  for (const [table, columns] of Object.entries(OLD_COLUMNS)) {
    const present = columnNames(db, table);
    for (const column of columns) {
      if (!present.includes(column.split(' ')[0]!)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      }
    }
  }
}

export interface OldQaDataSecrets {
  /** Stored passwords, encrypted, of a deployed server's and a Finalize account. */
  deployedPasswordEnc: string;
  finalizePasswordEnc: string;
  /** What the texts of the old plan and its results contain. */
  textWithPasswords: string;
  evidence: object;
}

export const OLD_QA_NOTE_PASSWORD = 'xyz4survey9k';

/**
 * Old: a written plan (2 cases, 2 runs, 3 results, one with a finding card) and
 * one of a release sweep (1 case, 1 run, 1 result). Kept: a Finalize and a
 * readiness plan, each with a case, a run, a result, and the Finalize one with a
 * video and a sign-in.
 */
export function insertOldQaData(db: Database.Database, s: OldQaDataSecrets): void {
  addOldSchema(db);
  db.pragma('foreign_keys = ON');
  const insert = (table: string, row: Record<string, unknown>) =>
    db
      .prepare(
        `INSERT INTO ${table} (${Object.keys(row).join(', ')})
         VALUES (${Object.keys(row).map((k) => `@${k}`)})`,
      )
      .run(row);
  const session = (id: string, over: object = {}) =>
    insert('sessions', {
      ...{ id, agent_id: 'shop-qa', name: id, engine: 'claude-code', model: 'sonnet' },
      ...{ hidden: 1, session_mode: 'qa', deleted_at: '2026-11-01 00:00:00', ...over },
    });
  session('old-archived');
  session('old-on-card');
  session('old-open', { deleted_at: null });
  session('old-visible', { hidden: 0, deleted_at: null });
  session('old-authoring', { deleted_at: null });
  session('finalize-session');
  session('dev-session', { hidden: 0, session_mode: 'chat', deleted_at: null });

  insert('kanban_boards', { id: 'b', project_id: 'shop', name: 'B' });
  insert('kanban_columns', { id: 'col', board_id: 'b', name: 'To Do', position: 0 });
  insert('kanban_cards', {
    ...{ id: 'finding', board_id: 'b', column_id: 'col', title: 'Cart is empty', position: 0 },
    ...{ labels: 'qa-finding' },
    description: '- [shot](/api/sessions/old-on-card/artifacts/a1/content)',
  });

  const plan = (id: string, kind: string, over: object = {}) =>
    insert('qa_plans', {
      ...{ id, project_id: 'shop', title: id, target_url: '', kind, status: 'in_progress' },
      ...{ approved_at: '2026-10-01', approval_seq: 1, ...over },
    });
  const test = (id: string, planId: string) =>
    insert('qa_cases', { id, plan_id: planId, title: id, steps: s.textWithPasswords });
  const run = (id: string, planId: string, iteration: number, over: object = {}) =>
    insert('qa_runs', {
      ...{ id, plan_id: planId, iteration, status: 'failed', approval_seq: 1 },
      ...{ case_ids: '[]', ...over },
    });
  const result = (runId: string, caseId: string, over: object = {}) =>
    insert('qa_results', {
      ...{ id: `${runId}-${caseId}`, run_id: runId, case_id: caseId, case_version: 1 },
      ...{ verdict: 'fail', actual: s.textWithPasswords, ...over },
    });

  plan('old-plan', 'manual', {
    ...{ target_url: 'https://dev.shop.example', approved_by: 'ann', signed_off_by: 'ann' },
    ...{ authoring_session_id: 'old-authoring', auto_rerun_trigger: 'merge' },
  });
  test('old-1', 'old-plan');
  test('old-2', 'old-plan');
  run('old-run-1', 'old-plan', 1, { session_id: 'old-on-card' });
  run('old-run-2', 'old-plan', 2, { session_id: 'old-open', status: 'running' });
  result('old-run-1', 'old-1', {
    ...{ finding_card_id: 'finding', evidence: JSON.stringify(s.evidence) },
    ...{ original_verdict: 'pass', overridden_by: 'ann' },
  });
  result('old-run-1', 'old-2');
  result('old-run-2', 'old-1');
  plan('sweep-plan', 'release_sweep', { status: 'done' });
  test('sweep-1', 'sweep-plan');
  run('sweep-run', 'sweep-plan', 1, { session_id: 'old-archived' });
  run('sweep-run-2', 'sweep-plan', 2, { session_id: 'old-visible' });
  result('sweep-run', 'sweep-1');
  insert('qa_release_sweeps', {
    ...{ id: 'sweep', project_id: 'shop', environment: 'dev', deployment_id: 'd', target_url: '' },
    ...{ plan_id: 'sweep-plan', run_id: 'sweep-run', feature_cap: 1, token_budget: 50_000 },
  });
  insert('qa_project_settings', { project_id: 'shop', auto_qa_delay_minutes: 30 });
  insert('qa_session_requests', {
    ...{ session_id: 'dev-session', project_id: 'shop', status: 'started', plan_id: 'old-plan' },
  });

  for (const kind of ['finalize', 'readiness']) {
    plan(`${kind}-plan`, kind);
    test(`${kind}-1`, `${kind}-plan`);
    run(`${kind}-run`, `${kind}-plan`, 1, {
      ...{ status: 'passed', session_id: 'finalize-session' },
      ...{ finalize_environment_id: 'env', head_sha: 'a'.repeat(40) },
    });
    result(`${kind}-run`, `${kind}-1`, { verdict: 'pass', evidence: JSON.stringify(s.evidence) });
  }
  insert('finalize_qa_plans', {
    ...{ family_run_id: 'fin-run', project_id: 'shop', status: 'plan', source: 'agent' },
    ...{ plan_id: 'finalize-plan', head_sha: 'a'.repeat(40) },
  });
  insert('finalize_qa_rounds', {
    ...{ run_id: 'fin-run', recorded_at: 1, project_id: 'shop', progress: '{}' },
  });
  insert('qa_readiness_checks', {
    ...{ id: 'check', project_id: 'shop', head_sha: 'a'.repeat(40), status: 'cancelled' },
    ...{ plan_id: 'readiness-plan', qa_run_id: 'readiness-run', created_at: 1 },
  });
  insert('qa_run_videos', {
    ...{ run_id: 'finalize-run', plan_id: 'finalize-plan', project_id: 'shop' },
    ...{ session_id: 'finalize-session', state: 'ready', created_at: 1 },
  });
  insert('qa_run_video_parts', {
    ...{ run_id: 'finalize-run', idx: 0, status: 'stored', started_at: 1 },
    ...{ width: 1, height: 1, file_name: 'f' },
  });
  insert('qa_sign_ins', {
    ...{ run_id: 'finalize-run', account_id: 'acc', label: 'Boss', result: 'signed_in', at: 1 },
  });
  const environment = (id: string, purpose: string, password_enc: string, notes: string) =>
    insert('qa_environments', {
      ...{ id, project_id: 'shop', name: id, purpose, notes },
      accounts: JSON.stringify([
        { id: `acc-${id}`, label: 'Boss', username: 'boss', password_enc, notes: 'Sees all shops' },
      ]),
    });
  environment(
    'Dev',
    'deployed',
    s.deployedPasswordEnc,
    `Every account uses ${OLD_QA_NOTE_PASSWORD}. Ask Ann first.`,
  );
  environment('Finalize', 'finalize', s.finalizePasswordEnc, '');
}
