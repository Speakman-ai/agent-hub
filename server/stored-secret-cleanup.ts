/**
 * Masks secrets that earlier releases stored with the error of a job container that
 * could not start: the error had the whole `docker run` command in it, with the value
 * of every variable, and it went into step logs, chat and whatever quotes those.
 *
 * Runs in the background after a start, until it once got through everything. It first
 * reads the values out of the stored commands, then masks every other place that
 * repeats one, and the commands themselves last. The values are kept, encrypted, until
 * every place is done: once a command is masked they are nowhere else, and a database
 * or log that could not be reached may still repeat them. It logs numbers, never text.
 */
import type Database from 'better-sqlite3';
import { gunzipSync, gzipSync } from 'zlib';
import { getArtifactStoreForLocation } from './artifacts/artifact-store.js';
import { getRunnerJobLogsDb } from './finalize/runner-logs-db.js';
import { openOrgDatabases } from './org-databases.js';
import { getOrgsDb } from './orgs.js';
import { decryptSecret, encryptSecret } from './secret-crypto.js';
import {
  CONTAINER_START_COMMAND,
  maskStartCommandValues,
  secretValuesFromEnv,
} from './secret-env.js';
import type { AppConfig } from './types.js';

type Columns = Record<string, readonly string[]>;

/**
 * Where output, chat and text about them are kept. A list, not every column there
 * is: other tables hold the same credentials because they are in use.
 * `wiki_pages` stands before `wiki_page_versions`, which a trigger gives the old text.
 */
const ORG_TEXT: Columns = {
  messages: ['content', 'metadata', 'attachments'],
  message_queue: ['content', 'attachments'],
  active_tasks: ['prompt', 'streamed_output'],
  background_tasks: ['prompt'],
  session_events: ['payload'],
  session_progress: ['step', 'detail'],
  sessions: ['last_turn_error', 'pending_skill_context'],
  design_messages: ['content'],
  slack_messages: ['user_message', 'bot_response'],
  hub_chat_messages: ['body', 'refs_json', 'payload_json'],
  hub_chat_agent_turns: ['reply_content'],
  hub_relay_reports: ['detail'],
  hub_relay_sessions: ['pending_error'],
  finalize_runs: ['failed_step_name', 'phase_detail', 'inherited_failures'],
  finalize_run_failed_tests: ['message'],
  finalize_run_log_failures: ['message'],
  finalize_finding_replies: ['body'],
  finalize_review_findings: ['body'],
  finalize_dispute_rulings: ['note', 'disputes'],
  finalize_qa_environments: ['detail', 'stop_reason', 'log', 'cleanup_error'],
  finalize_qa_rounds: ['progress'],
  finalize_qa_misses: ['note'],
  qa_plans: ['stale_reason', 'no_cases_reason', 'draft_error'],
  qa_cases: ['title', 'steps', 'expected'],
  qa_readiness_checks: ['checks', 'error'],
  qa_results: ['actual', 'notes', 'evidence', 'missing_data'],
  pr_environments: ['error', 'stop_reason', 'log_tail', 'cleanup_error'],
  deployments: ['error'],
  deployment_steps: ['error'],
  deployment_health_checks: ['deploy_log', 'rollback_error', 'rollback_result'],
  setup_records: ['reason', 'detail', 'finalize_reason'],
  launch_run_steps: ['detail'],
  launch_runs: ['notice'],
  outreach_runs: ['nothing_reason', 'problem', 'notice'],
  outreach_drafts: ['reason', 'subject', 'body', 'detail', 'result'],
  outreach_refusals: ['what', 'reason'],
  product_owner_runs: ['case_json', 'nothing_reason', 'left_out_json', 'problem', 'notice'],
  jobs: ['last_error'],
  kanban_cards: ['title', 'description'],
  kanban_card_comments: ['content'],
  epic_manager_holds: ['question'],
  epic_manager_wake_queue: ['detail'],
  epic_worker_briefs: ['brief'],
  signal_cards: ['title', 'held_detail'],
  escaped_defects: ['defect_title', 'evidence', 'proposed_case'],
  support_tickets: ['subject', 'body', 'ai_summary', 'ai_investigation'],
  support_ticket_comments: ['body'],
  pull_requests: ['title', 'body'],
  pull_request_comments: ['body'],
  pull_request_reviews: ['body'],
  review_logs: ['review_body'],
  reviewer_threads: ['body'],
  on_demand_reviews: ['message'],
  on_demand_review_findings: ['body'],
  chat_rules: ['sentence'],
  check_proposal_runs: ['root_cause', 'detail'],
  correction_checks: ['title', 'mistake', 'check_text', 'evidence'],
  reflector_runs: ['detail'],
  tool_errors: ['action', 'summary', 'metadata', 'raw_line'],
  notes: ['title', 'content'],
  notes_fts: ['title', 'content'],
  note_processings: ['note_excerpt', 'result'],
  wiki_pages: ['title', 'content'],
  wiki_page_versions: ['title', 'content'],
  wiki_pages_fts: ['title', 'content'],
  wiki_embeddings: ['chunk_text'],
  verification_evidence: ['proof', 'result', 'note'],
  delegations: ['task', 'output', 'error'],
  handoffs: ['note', 'error'],
  heartbeat_logs: ['prompt', 'result'],
  cron_logs: ['result'],
};

const SHARED_TEXT: Columns = {
  runner_jobs: ['detail'],
  notifications: ['title', 'body', 'data'],
  approval_requests: ['target', 'details', 'resolution'],
  environment_cleanups: ['reason', 'detail'],
  production_instances: ['detail', 'reported_detail', 'logs'],
};

const RUNNER_LOG_TEXT: Columns = { runner_job_logs: ['data'] };

const ROWS_AT_A_TIME = 500;
/** `exit_code` of a step whose process never ran, the only kind that got this error. */
const NEVER_RAN = -1;

type OnValue = (name: string, value: string) => void;

/**
 * Mask the start commands in stored text. JSON is masked string by string, so it stays
 * valid also when the text was cut off in the middle of a value.
 */
export function maskStoredCommands(text: string, onValue: OnValue = () => {}): string {
  if (!text.includes(CONTAINER_START_COMMAND)) return text;
  if (!isJson(text)) return maskStartCommandValues(text, onValue);
  return text.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"/g, (literal) => {
    if (!literal.includes(CONTAINER_START_COMMAND)) return literal;
    const value = JSON.parse(literal) as string;
    const masked = maskStoredCommands(value, onValue);
    return masked === value ? literal : JSON.stringify(masked);
  });
}

function isJson(text: string): boolean {
  if (!/^\s*[[{"]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Each value as it is in plain text, in JSON, and in JSON inside JSON. Longest first. */
function spellings(values: Iterable<string>): string[] {
  const all = new Set<string>();
  for (const value of values) {
    const once = JSON.stringify(value).slice(1, -1);
    for (const v of [value, once, JSON.stringify(once).slice(1, -1)]) all.add(v);
  }
  return [...all].sort((a, b) => b.length - a.length);
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

interface TextTable {
  db: Database.Database;
  table: string;
  columns: string[];
}

function textTables(db: Database.Database, wanted: Columns): TextTable[] {
  const columnsOf = db.prepare('SELECT name FROM pragma_table_info(?)').pluck();
  return Object.entries(wanted).flatMap(([table, columns]) => {
    const present = new Set(columnsOf.all(table) as string[]);
    const usable = columns.filter((c) => present.has(c));
    return usable.length ? [{ db, table, columns: usable }] : [];
  });
}

/** Visits every row that contains one of `needles`, in steps short enough to run beside the Hub. */
async function eachMatch(
  { db, table, columns }: TextTable,
  needles: readonly string[],
  visit: (row: Record<string, unknown>) => void,
): Promise<void> {
  if (needles.length === 0) return;
  const last = db
    .prepare(
      `SELECT MAX(rowid) FROM (SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${ROWS_AT_A_TIME})`,
    )
    .pluck();
  const matches = db.prepare(
    `SELECT rowid AS _rowid, ${columns.join(', ')} FROM ${table}
      WHERE rowid > @from AND rowid <= @to
        AND EXISTS (SELECT 1 FROM json_each(@needles) n
                     WHERE ${columns.map((c) => `instr(${c}, n.value) > 0`).join(' OR ')})`,
  );
  const json = JSON.stringify(needles);
  let from = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const to = last.get(from) as number | null;
    if (to === null) return;
    db.transaction(() => {
      for (const row of matches.all({ from, to, needles: json })) {
        visit(row as Record<string, unknown>);
      }
    })();
    from = to;
    await pause();
  }
}

/** Returns the number of rows changed. */
async function rewrite(
  t: TextTable,
  needles: readonly string[],
  mask: (text: string) => string,
): Promise<number> {
  let changed = 0;
  await eachMatch(t, needles, (row) => {
    const updates = t.columns.flatMap((column) => {
      const text = row[column];
      if (typeof text !== 'string') return [];
      const masked = mask(text);
      return masked === text ? [] : [{ column, masked }];
    });
    if (updates.length === 0) return;
    t.db
      .prepare(
        `UPDATE ${t.table} SET ${updates.map((u) => `${u.column} = ?`).join(', ')} WHERE rowid = ?`,
      )
      .run(...updates.map((u) => u.masked), row._rowid);
    changed += 1;
  });
  return changed;
}

interface StepLogRow {
  log_storage_kind: string;
  log_storage_bucket: string | null;
  log_storage_region: string | null;
  log_key: string;
}

function isMissingObject(err: unknown): boolean {
  const e = err as { code?: string; name?: string; $metadata?: { httpStatusCode?: number } };
  return e.code === 'ENOENT' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
}

/** Visits the stored output of each step that never ran. Returns how many could not be read. */
async function eachStepLog(
  db: Database.Database,
  config: AppConfig,
  visit: (text: string) => string,
): Promise<{ changed: number; failed: number }> {
  const rows = db
    .prepare(
      `SELECT DISTINCT log_storage_kind, log_storage_bucket, log_storage_region, log_key
         FROM finalize_run_steps
        WHERE exit_code = ? AND log_key IS NOT NULL AND log_storage_kind IS NOT NULL`,
    )
    .all(NEVER_RAN) as StepLogRow[];
  let changed = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const store = getArtifactStoreForLocation(
        {
          storage_kind: row.log_storage_kind,
          storage_bucket: row.log_storage_bucket,
          storage_region: row.log_storage_region,
        },
        config,
      );
      const text = gunzipSync(await store.getBuffer(row.log_key)).toString('utf8');
      const masked = visit(text);
      if (masked === text) continue;
      await store.put(row.log_key, gzipSync(Buffer.from(masked, 'utf8')), 'application/gzip');
      changed += 1;
    } catch (err) {
      if (!isMissingObject(err)) failed += 1;
    }
  }
  return { changed, failed };
}

export interface StoredSecretCleanupResult {
  values: number;
  /** Rows changed per table, and `step logs`. */
  masked: Record<string, number>;
  /** Databases and step logs that could not be read or written. */
  failed: number;
}

const STATE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS stored_secret_cleanup (done_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS stored_secret_cleanup_values (value_enc TEXT NOT NULL);
`;

/** Values that earlier passes found. Throws when one cannot be decrypted. */
function keptValues(): Set<string> {
  const stored = getOrgsDb()
    .prepare('SELECT value_enc FROM stored_secret_cleanup_values')
    .pluck()
    .all() as string[];
  return new Set(stored.map(decryptSecret));
}

function keepValues(values: Iterable<string>): void {
  const db = getOrgsDb();
  const add = db.prepare('INSERT INTO stored_secret_cleanup_values VALUES (?)');
  db.transaction(() => {
    for (const value of values) add.run(encryptSecret(value));
  })();
}

/** One pass over everything, whether or not one was completed before. */
export async function maskStoredSecrets(config: AppConfig): Promise<StoredSecretCleanupResult> {
  getOrgsDb().exec(STATE_SCHEMA);
  const orgs = openOrgDatabases();
  const orgDbs = orgs.flatMap((o) => (o.handle ? [o.handle.db] : []));
  let failed = orgs.filter((o) => o.error).length;
  const tables = [
    ...orgDbs.flatMap((db) => textTables(db, ORG_TEXT)),
    ...textTables(getOrgsDb(), SHARED_TEXT),
    ...textTables(getRunnerJobLogsDb(), RUNNER_LOG_TEXT),
  ];

  const kept = keptValues();
  const values = new Set(kept);
  const collect = (text: string): string => {
    maskStoredCommands(text, (name, value) => {
      for (const secret of secretValuesFromEnv({ [name]: value })) values.add(secret);
    });
    return text;
  };
  for (const t of tables) {
    await eachMatch(t, [CONTAINER_START_COMMAND], (row) => {
      for (const c of t.columns) if (typeof row[c] === 'string') collect(row[c]);
    });
  }
  for (const db of orgDbs) failed += (await eachStepLog(db, config, collect)).failed;

  // Before anything is masked, or an interruption would lose them.
  keepValues([...values].filter((v) => !kept.has(v)));

  const secrets = spellings(values);
  const maskValues = (text: string): string =>
    secrets.reduce((out, s) => (out.includes(s) ? out.split(s).join('***') : out), text);
  const masked: Record<string, number> = {};
  const count = (what: string, n: number): void => {
    if (n) masked[what] = (masked[what] ?? 0) + n;
  };

  for (const t of tables) {
    const n = await rewrite(t, secrets, (text) =>
      text.includes(CONTAINER_START_COMMAND) ? text : maskValues(text),
    );
    count(t.table, n);
  }
  const maskAll = (text: string): string => maskValues(maskStoredCommands(text));
  for (const t of tables) count(t.table, await rewrite(t, [CONTAINER_START_COMMAND], maskAll));
  for (const db of orgDbs) {
    const logs = await eachStepLog(db, config, maskAll);
    count('step logs', logs.changed);
    failed += logs.failed;
  }
  return { values: values.size, masked, failed };
}

/** Never rejects. What fails is tried again at the next start. */
export async function runStoredSecretCleanup(config: AppConfig): Promise<void> {
  try {
    const db = getOrgsDb();
    db.exec(STATE_SCHEMA);
    if (db.prepare('SELECT 1 FROM stored_secret_cleanup').get()) return;
    const { values, masked, failed } = await maskStoredSecrets(config);
    const places = Object.entries(masked).map(([what, n]) => `${what}: ${n}`);
    console.log(
      `[secret-cleanup] ${values} secret value(s) found in stored output, masked in ` +
        `${places.join(', ') || 'nothing'}` +
        (failed ? `; ${failed} place(s) could not be read, the next start tries again` : ''),
    );
    if (failed) return;
    db.transaction(() => {
      db.prepare('DELETE FROM stored_secret_cleanup_values').run();
      db.prepare("INSERT INTO stored_secret_cleanup VALUES (datetime('now'))").run();
    })();
  } catch (err) {
    // The kind of failure only: nothing of what was being read.
    const kind = (err as { code?: unknown }).code ?? (err as Error).name;
    console.error(`[secret-cleanup] did not finish (${String(kind)}); the next start tries again`);
  }
}
