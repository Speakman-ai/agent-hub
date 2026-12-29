/**
 * Removes what QA against deployed servers left in an organization's database:
 * the plans people wrote and those of release sweeps, with their cases, runs and
 * results, the deployed servers, and the tables and columns only it used. The
 * plans are first written to `old-qa-data-<date>.json` in the data folder.
 *
 * Runs when a database is opened, once: the row in `qa_old_data_removal` is
 * stored in the transaction that deletes. Everything, including the export, is
 * inside that transaction, so an interruption leaves either the old data or the
 * finished result, and at most an export file, which the next attempt replaces.
 *
 * What stays, and why:
 *   - Everything of Finalize QA and the readiness check.
 *   - The finding cards, and the QA sessions they link to for screenshots. Other
 *     hidden sessions of old plans are archived, for the session purge to take.
 *   - `qa_plans.target_url`, `qa_plans.epic_id` and `qa_results.finding_card_id`.
 *     The release before this one creates indexes on the last two before it adds
 *     missing columns, so it would not start without them, and it cannot add the
 *     first one, which it writes. It adds everything else that is dropped here.
 *
 * Leaf module (imports nothing that opens a database) so `db.ts` can run it.
 */
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { redactQaSecretsDeep } from './qa-secret-redaction.js';
import { decryptSecret } from './secret-crypto.js';

export const QA_OLD_DATA_REMOVAL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_old_data_removal (
    key         TEXT PRIMARY KEY CHECK (key = 'done'),
    removed_at  TEXT NOT NULL DEFAULT (datetime('now')),
    export_file TEXT,
    plans       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(plans))
  );
`;

const UNUSED_TABLES = [
  'qa_session_requests',
  'qa_release_sweeps',
  'qa_release_sweep_settings',
  'qa_release_sweep_targets',
  'qa_project_settings',
];

const UNUSED_COLUMNS: Record<string, string[]> = {
  qa_plans: [
    'deploy_environment',
    'approved_by',
    'approved_by_server',
    'signed_off_at',
    'signed_off_by',
    'auto_rerun',
    'auto_fix',
    'max_iterations',
    'auto_rerun_trigger',
    'auto_rerun_branch',
    'auto_rerun_delay_minutes',
    'authoring_session_id',
  ],
  qa_runs: ['preview_session_id', 'auto_rerun_state'],
  qa_results: ['original_verdict', 'overridden_by', 'overridden_at'],
  qa_environments: ['base_url', 'is_default'],
  finalize_qa_plans: ['copied_from_plan_id'],
};

/** Must have the same number of rows afterwards, less those that were meant to go. */
const COUNTED_TABLES = [
  'qa_plans',
  'qa_cases',
  'qa_runs',
  'qa_results',
  'qa_environments',
  'qa_sign_ins',
  'qa_readiness_checks',
  'qa_run_videos',
  'qa_run_video_parts',
  'finalize_qa_plans',
  'finalize_qa_rounds',
  'finalize_qa_environments',
  'kanban_cards',
  'sessions',
];

const EXPORTED = ['plans', 'cases', 'runs', 'results'] as const;
type Exported = (typeof EXPORTED)[number];
type Row = Record<string, unknown>;

/** Columns that hold JSON, written as JSON rather than as text with JSON in it. */
const JSON_COLUMNS = new Set(['case_ids', 'screenshot_artifact_ids', 'evidence', 'login_block']);

const EXPORT_FILE = /^old-qa-data-\d{4}-\d{2}-\d{2}\.json(\.tmp)?$/;

export type QaOldDataStep =
  | 'exported'
  | 'rows-deleted'
  | 'tables-dropped'
  | 'columns-dropped'
  | 'marked';

export interface QaOldDataOptions {
  /** Test hook: called after each step, inside the transaction. */
  afterStep?: (step: QaOldDataStep) => void;
}

const parseJson = (text: unknown): unknown => {
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** Letters, with punctuation around or between them: ordinary text, where words can be told apart. */
const PROSE = /^[^\p{L}\p{N}%\\&#=@_]*\p{L}+(?:[-'’/,.;:]+\p{L}+)*[^\p{L}\p{N}%\\&#=@_]*$/u;
/** Text in an encoding, or with invisible characters, that can spell a word in another way. */
const ENCODED = /%[0-9a-f]{2}|\\|&#?\w+;|\p{C}/iu;
/**
 * Every two characters in a row that are both signs, and every three with a sign
 * among them. Two texts that share a password with a sign in it share one of these.
 */
function piecesWithSigns(text: string): string[] {
  const pieces: string[] = [];
  for (const chunk of text.split(/\s+/)) {
    for (let i = 0; i < chunk.length; i++) {
      const two = chunk.slice(i, i + 2);
      const three = chunk.slice(i, i + 3);
      if (/^[^\p{L}\p{N}]{2}$/u.test(two)) pieces.push(two);
      if (three.length === 3 && /[^\p{L}\p{N}]/u.test(three)) pieces.push(three);
    }
  }
  return pieces;
}

/**
 * Hides everything `sources` (notes and passwords) say. A note does not tell
 * which part of it is a password, and a password can be anything and be written
 * in many ways. So nothing here decides what is one, and nothing in the sources is
 * left out of the comparison:
 *
 *   - in ordinary text, each word that is in the sources is hidden, and so is a
 *     longer word that contains one of three letters or more;
 *   - anything else between two spaces (an address, code, a number) is hidden
 *     whole when it contains such a word of any length, or when it is encoded;
 *   - anything that shares a piece with a sign in it (`piecesWithSigns`) is hidden
 *     whole, and so is anything with a sign that stands alone in the sources.
 *
 * The result never has a password of three characters or more in it, wherever it
 * stood in the text. A shorter one is hidden where it stands alone, but not always
 * where it is glued to other letters: notes have so many short words that hiding
 * each word that contains one would hide most of the text. Many innocent words
 * are hidden as it is, which is the intended trade.
 */
export function wordMask(sources: readonly string[]): (text: string) => string {
  const texts = sources.map((t) => t.normalize('NFKC').toLowerCase());
  const words = new Set(texts.flatMap((t) => t.match(/[\p{L}\p{N}]+/gu) ?? []));
  const pieces = new Set(texts.flatMap(piecesWithSigns));
  const loneSigns = texts.flatMap((t) => t.split(/\s+/)).filter((c) => /^[^\p{L}\p{N}]$/u.test(c));
  const all = [...words];
  const long = all.filter((w) => w.length >= 3);
  const maskChunk = (chunk: string): string => {
    const lower = chunk.toLowerCase();
    if (
      ENCODED.test(chunk) ||
      loneSigns.some((sign) => lower.includes(sign)) ||
      piecesWithSigns(lower).some((p) => pieces.has(p))
    ) {
      return '***';
    }
    if (!PROSE.test(chunk)) return all.some((w) => lower.includes(w)) ? '***' : chunk;
    return chunk.replace(/\p{L}+/gu, (word) => {
      const w = word.toLowerCase();
      return words.has(w) || long.some((l) => w.includes(l)) ? '***' : word;
    });
  };
  return (text) =>
    texts.every((t) => !t.trim()) ? text : text.normalize('NFKC').replace(/\S+/g, maskChunk);
}

/** Columns the Hub filled with ids, states and times. Every other one can hold what people wrote. */
const WRITTEN_BY_HUB =
  /^(id|kind|status|scope|verdict|original_verdict|case_ids|screenshot_artifact_ids|auto_rerun_trigger|auto_rerun_state|head_sha|screen_size|(?!feature_id)\w+_id|\w+_at|\w+_by)$/;

function maskStrings(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskStrings(v, mask));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskStrings(v, mask)]));
  }
  return value;
}

/**
 * Takes the passwords of these projects' test accounts, and what the notes about
 * them say, out of a row. Throws when a password cannot be read, because then
 * nobody can say that the export is free of it.
 */
function rowMask(db: Database.Database, projectIds: readonly string[]): (row: Row) => Row {
  const passwords: string[] = [];
  const notes: string[] = [];
  const stored = db
    .prepare(
      `SELECT notes, accounts FROM qa_environments
        WHERE project_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(projectIds)) as Array<{ notes: string; accounts: string }>;
  for (const row of stored) {
    notes.push(row.notes);
    const accounts = JSON.parse(row.accounts) as Array<{ password_enc?: string; notes?: string }>;
    for (const account of accounts) {
      notes.push(account.notes ?? '');
      if (account.password_enc) passwords.push(decryptSecret(account.password_enc));
    }
  }
  const mask = wordMask([...notes, ...passwords]);
  return (row) =>
    Object.fromEntries(
      Object.entries(redactQaSecretsDeep(row, passwords)).map(([column, value]) => [
        column,
        WRITTEN_BY_HUB.test(column) ? value : maskStrings(value, mask),
      ]),
    );
}

function syncDir(dir: string): void {
  // Windows cannot open a folder.
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Write the file, make sure it is on disk and complete, and return its name. */
function writeExport(
  dataDir: string,
  data: Record<Exported, Row[]>,
  expected: Record<Exported, number>,
): string {
  const now = new Date().toISOString();
  const name = `old-qa-data-${now.slice(0, 10)}.json`;
  const file = path.join(dataDir, name);
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    const about =
      'QA plans from before Finalize QA, as they were when they were removed from the database. Passwords, and words that also appear in notes about test accounts, are replaced by ***.';
    writeFileSync(fd, JSON.stringify({ about, exportedAt: now, ...data }, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  syncDir(dataDir);

  const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<Record<Exported, Row[]>>;
  for (const key of EXPORTED) {
    if (stored[key]?.length !== expected[key]) {
      throw new Error(`${file} has ${stored[key]?.length} ${key} instead of ${expected[key]}`);
    }
  }
  // Of an attempt that did not finish on an earlier day.
  for (const old of readdirSync(dataDir)) {
    if (EXPORT_FILE.test(old) && old !== name) rmSync(path.join(dataDir, old), { force: true });
  }
  return name;
}

function removeInTransaction(
  db: Database.Database,
  dataDir: string,
  step: (name: QaOldDataStep) => void,
): string | null {
  const count = (from: string): number =>
    db.prepare(`SELECT COUNT(*) FROM ${from}`).pluck().get() as number;
  const columnsOf = (table: string) =>
    new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name));

  // A plan Finalize or a readiness check recorded is theirs, whatever its kind.
  const plans = db
    .prepare(
      `SELECT * FROM qa_plans
        WHERE kind IN ('manual', 'release_sweep')
          AND id NOT IN (SELECT plan_id FROM finalize_qa_plans WHERE plan_id IS NOT NULL)
          AND id NOT IN (SELECT plan_id FROM qa_readiness_checks WHERE plan_id IS NOT NULL)
        ORDER BY created_at, id`,
    )
    .all() as Row[];
  const planIds = `(SELECT value FROM json_each('${JSON.stringify(plans.map((p) => p.id)).replace(/'/g, "''")}'))`;
  const runIds = `(SELECT id FROM qa_runs WHERE plan_id IN ${planIds})`;
  const from: Record<Exported, string> = {
    plans: `qa_plans WHERE id IN ${planIds}`,
    cases: `qa_cases WHERE plan_id IN ${planIds}`,
    runs: `qa_runs WHERE plan_id IN ${planIds}`,
    results: `qa_results WHERE run_id IN ${runIds} OR case_id IN (SELECT id FROM qa_cases WHERE plan_id IN ${planIds})`,
  };

  let file: string | null = null;
  const removed: Record<string, number> = {
    qa_environments: count(`qa_environments WHERE purpose = 'deployed'`),
    qa_sign_ins: count(`qa_sign_ins WHERE run_id IN ${runIds}`),
  };
  if (plans.length > 0) {
    const mask = rowMask(db, [...new Set(plans.map((p) => String(p.project_id)))]);
    const read = (key: Exported): Row[] =>
      (db.prepare(`SELECT * FROM ${from[key]} ORDER BY rowid`).all() as Row[]).map((row) =>
        mask(
          Object.fromEntries(
            Object.entries(row).map(([k, v]) => [k, JSON_COLUMNS.has(k) ? parseJson(v) : v]),
          ),
        ),
      );
    const each = <T>(value: (key: Exported) => T) =>
      Object.fromEntries(EXPORTED.map((key) => [key, value(key)])) as Record<Exported, T>;
    const counts = each((key) => count(from[key]));
    for (const key of EXPORTED) removed[`qa_${key}`] = counts[key];
    file = writeExport(dataDir, each(read), counts);
  }
  step('exported');

  const before = new Map(COUNTED_TABLES.map((t) => [t, count(t)]));
  const authored = columnsOf('qa_plans').has('authoring_session_id')
    ? `UNION SELECT authoring_session_id FROM qa_plans WHERE id IN ${planIds}`
    : '';
  const sessions = db
    .prepare(
      `SELECT s.id FROM sessions s
        WHERE s.hidden = 1 AND s.session_mode = 'qa'
          AND s.id IN (SELECT session_id FROM qa_runs WHERE plan_id IN ${planIds} ${authored})
          AND NOT EXISTS (SELECT 1 FROM qa_runs r
                           WHERE r.session_id = s.id AND r.plan_id NOT IN ${planIds})`,
    )
    .pluck()
    .all() as string[];
  const onCard = db.prepare(
    `SELECT 1 FROM kanban_cards WHERE instr(description, @id) > 0
     UNION ALL SELECT 1 FROM kanban_card_comments WHERE instr(content, @id) > 0 LIMIT 1`,
  );
  // Not archived means the purge never takes it. Hidden, so it is in no list.
  const keep = db.prepare('UPDATE sessions SET deleted_at = NULL WHERE id = ?');
  const archive = db.prepare(
    `UPDATE sessions SET deleted_at = COALESCE(deleted_at, datetime('now')) WHERE id = ?`,
  );
  for (const id of sessions) (onCard.get({ id }) ? keep : archive).run(id);

  // Cases, runs, results and sign-ins go with their plan.
  db.prepare(`DELETE FROM qa_plans WHERE id IN ${planIds}`).run();
  db.prepare(`DELETE FROM qa_environments WHERE purpose = 'deployed'`).run();
  for (const [table, n] of before) {
    const expected = n - (removed[table] ?? 0);
    const now = count(table);
    if (now !== expected) throw new Error(`${table} would have ${now} rows instead of ${expected}`);
  }
  step('rows-deleted');

  for (const table of UNUSED_TABLES) db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  step('tables-dropped');

  for (const [table, columns] of Object.entries(UNUSED_COLUMNS)) {
    const present = columnsOf(table);
    for (const column of columns) {
      if (present.has(column)) db.prepare(`ALTER TABLE ${table} DROP COLUMN ${column}`).run();
    }
  }
  for (const [table, n] of before) {
    if (count(table) !== n - (removed[table] ?? 0)) {
      throw new Error(`dropping columns changed the number of rows in ${table}`);
    }
  }
  step('columns-dropped');

  db.prepare(`INSERT INTO qa_old_data_removal (key, export_file, plans) VALUES ('done', ?, ?)`).run(
    file,
    JSON.stringify(plans.map((p) => ({ id: p.id, projectId: p.project_id }))),
  );
  step('marked');
  if (plans.length > 0 || removed.qa_environments) {
    return (
      `${EXPORTED.map((k) => `${removed[`qa_${k}`] ?? 0} ${k}`).join(', ')} and ` +
      `${removed.qa_environments} deployed server(s)${file ? `; the plans are in ${path.join(dataDir, file)}` : ''}`
    );
  }
  return null;
}

/**
 * Remove the old data unless that was done before. Never throws: on a failure
 * the database is as it was, and the next time it is opened tries again.
 */
export function removeOldQaData(
  db: Database.Database,
  dataDir: string,
  opts: QaOldDataOptions = {},
): boolean {
  try {
    if (db.prepare('SELECT 1 FROM qa_old_data_removal').get()) return true;
    const summary = db
      .transaction(() => removeInTransaction(db, dataDir, opts.afterStep ?? (() => {})))
      .immediate();
    if (summary) console.log(`[db] removed the old QA data of ${db.name}: ${summary}`);
    return true;
  } catch (err) {
    console.error(
      `[db] the old QA data of ${db.name} could not be removed. Nothing was deleted; the next start tries again:`,
      err,
    );
    return false;
  }
}

/** Whether this is one of the old plans, deleted or waiting for the next attempt. */
export function isOldQaPlan(db: Database.Database, projectId: string, planId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM qa_old_data_removal r, json_each(r.plans) p
        WHERE p.value ->> 'id' = @planId AND p.value ->> 'projectId' = @projectId
       UNION ALL
       SELECT 1 FROM qa_plans
        WHERE id = @planId AND project_id = @projectId AND kind IN ('manual', 'release_sweep')`,
    )
    .get({ planId, projectId });
}
