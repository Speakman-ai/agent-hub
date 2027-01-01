/**
 * Project transfer: export a project's board, epics, wiki and sessions as one
 * versioned bundle, and import such a bundle into an existing project.
 *
 * Both the Hub and the desktop app's bundled server run this code. Linking a
 * local project exports here and imports on the Hub; unlinking does the
 * reverse.
 *
 * Bundle format: NDJSON, one JSON object per line.
 *
 *   {"type":"header", format, version, bundleId, sourceProjectId, exportedAt, agents, counts}
 *   every row line also carries `n`, its position in the bundle (1, 2, ...)
 *   {"type":"column", row}            board columns, matched by name on import
 *   {"type":"epic", row}              then phase, spec_item
 *   {"type":"card", column, row}      `column` is the column name, never its id
 *   {"type":"card_comment", row}      then card_blocker, wiki_page
 *   {"type":"session", row}           each followed by its session_agent and
 *   {"type":"message", row}           message rows, and each message by its
 *   {"type":"message_event", row}     tool-call events
 *   {"type":"end", bundleId, lines}   absent means the stream was cut short
 *
 * Rows are the source table rows as-is. Lines arrive in dependency order, but
 * references may point forward (a card names its session before the session
 * line), so a new id is derived from (target project, bundle id, kind, old id)
 * rather than looked up: every reference remaps without a lookup table, a
 * retried chunk lands on the same ids, and a re-run inserts nothing twice.
 *
 * Import stages rows by position and applies nothing until the end line and
 * every position 1..lines-1 have arrived, across any number of requests in
 * any order; then it applies them in position order. See
 * ProjectBundleImporter.
 *
 * Included: board columns, cards with comments, labels and blockers, epics
 * with phases and spec items, wiki pages, sessions with their agent roster,
 * messages and message tool-call events.
 *
 * Left out on purpose: worktrees and git state; artifacts, wiki files and
 * other bytes kept in S3 or on disk; credentials and secrets of any kind
 * (skill credentials, credential requests, API keys); preview, Finalize and
 * review history; card templates, notes, support tickets and what QA tested;
 * runtime state (epic manager queues, background shells, message queue,
 * session progress, checkpoints, context usage).
 */
import { defaultCaseApproval } from './case-approval-default.js';
import Database from 'better-sqlite3';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { deriveCardPrefix } from './kanban-short-id.js';
import type { Project } from './types.js';
import { deleteSessionSpend, recordImportedSpend } from './spend-ledger.js';

export const TRANSFER_FORMAT = 'agent-hub-project-transfer';
export const TRANSFER_VERSION = 1;
export const TRANSFER_CONTENT_TYPE = 'application/x-ndjson';

const ID_NAMESPACE = '6f0d3c52-1a8e-4b7e-9c55-2f1f4b9a7d10';
const DEFAULT_PAGE_SIZE = 500;
export const DEFAULT_IMPORT_CHUNK_LINES = 500;

export const ROW_KINDS = [
  'column',
  'epic',
  'phase',
  'spec_item',
  'card',
  'card_comment',
  'card_blocker',
  'wiki_page',
  'session',
  'session_agent',
  'message',
  'message_event',
] as const;
export type RowKind = (typeof ROW_KINDS)[number];

export type TransferCounts = Partial<Record<RowKind, number>>;

export interface TransferAgentHint {
  id: string;
  name: string | null;
  role: string | null;
}

export interface TransferHeader {
  type: 'header';
  format: typeof TRANSFER_FORMAT;
  version: number;
  bundleId: string;
  sourceProjectId: string;
  exportedAt: string;
  agents: TransferAgentHint[];
  counts: TransferCounts;
}

export interface TransferRowLine {
  /** Position in the bundle: 1 for the first row, the header being 0. */
  n: number;
  type: RowKind;
  row: Record<string, unknown>;
  /** Card lines only: name of the column the card sits in. */
  column?: string;
}

export interface TransferEnd {
  type: 'end';
  bundleId: string;
  /** Lines before this one, header included. */
  lines: number;
}

export type TransferLine = TransferHeader | TransferRowLine | TransferEnd;

export const TransferHeaderSchema = z.object({
  type: z.literal('header'),
  format: z.literal(TRANSFER_FORMAT),
  version: z.number().int().positive(),
  bundleId: z.string().min(1).max(200),
  sourceProjectId: z.string(),
  exportedAt: z.string(),
  agents: z
    .array(z.object({ id: z.string(), name: z.string().nullable(), role: z.string().nullable() }))
    .default([]),
  counts: z.record(z.string(), z.number()).default({}),
});

const RowLineSchema = z.object({
  n: z.number().int().positive(),
  type: z.enum(ROW_KINDS),
  row: z.record(z.string(), z.unknown()),
  column: z.string().optional(),
});

const EndSchema = z.object({
  type: z.literal('end'),
  bundleId: z.string(),
  lines: z.number().int().positive(),
});

export class TransferError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Request line (1-based) that was refused. */
    readonly line?: number,
    /** Bundle position whose row failed to apply. */
    readonly position?: number,
  ) {
    super(message);
  }
}

// ── Export ──────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

function idSet(db: Database.Database, sql: string, params: unknown[]): Set<string> {
  return new Set((db.prepare(sql).all(...params) as Array<{ id: string }>).map((r) => r.id));
}

/**
 * Pages through a query by rowid so no statement stays open between pages:
 * the caller can await a socket drain between yields while other requests
 * use the same connection.
 */
function* pagedRows(
  db: Database.Database,
  fromWhere: string,
  params: unknown[],
  pageSize: number,
  alias = '',
): Generator<Row> {
  const prefix = alias ? `${alias}.` : '';
  const stmt = db.prepare(
    `SELECT ${prefix}rowid AS __rowid, ${prefix}* ${fromWhere} AND ${prefix}rowid > ? ORDER BY ${prefix}rowid LIMIT ?`,
  );
  let after = 0;
  for (;;) {
    const page = stmt.all(...params, after, pageSize) as Row[];
    for (const row of page) {
      after = row.__rowid as number;
      delete row.__rowid;
      yield row;
    }
    if (page.length < pageSize) return;
  }
}

function keepRef(row: Row, key: string, known: Set<string>): void {
  const v = row[key];
  if (v != null && !known.has(String(v))) row[key] = null;
}

function omit(row: Row, keys: string[]): Row {
  for (const k of keys) delete row[k];
  return row;
}

export interface ExportOptions {
  db: Database.Database;
  project: Pick<Project, 'id' | 'agents'>;
  bundleId?: string;
  pageSize?: number;
  now?: () => Date;
  /** Sessions of the project's agents to leave out. */
  excludeSessionIds?: readonly string[];
  /**
   * Export only these sessions (with their roster, messages and events) and
   * nothing of the board or wiki: the bundle a Local session moves with.
   */
  onlySessionIds?: readonly string[];
}

/**
 * Yields the bundle line by line. References to rows outside the bundle
 * (a session of an agent no longer on the project, a deleted card) are nulled
 * so the importer never writes a dangling id.
 */
export function* exportProjectBundle(opts: ExportOptions): Generator<TransferLine> {
  // The caller awaits socket drains between lines, and other requests write in
  // the meantime. Read from one snapshot on a separate read-only connection so
  // the bundle is consistent: a row deleted mid-export cannot leave a blocker or
  // message pointing at a row the bundle never carries.
  const snapshot =
    !opts.db.memory && opts.db.name ? new Database(opts.db.name, { readonly: true }) : null;
  try {
    if (snapshot) {
      snapshot.exec('BEGIN');
      snapshot.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    }
    yield* exportFrom({ ...opts, db: snapshot ?? opts.db });
  } finally {
    if (snapshot) {
      try {
        snapshot.exec('ROLLBACK');
      } catch {
        /* already closed */
      }
      snapshot.close();
    }
  }
}

function* exportFrom(opts: ExportOptions): Generator<TransferLine> {
  const { db, project } = opts;
  const pageSize = opts.pageSize ?? DEFAULT_PAGE_SIZE;
  const bundleId = opts.bundleId ?? uuidv4();
  const agents = project.agents ?? [];
  const agentIds = agents.map((a) => a.id);
  const only = opts.onlySessionIds ?? null;
  const board = only
    ? undefined
    : (db.prepare('SELECT id FROM kanban_boards WHERE project_id = ?').get(project.id) as
        | { id: string }
        | undefined);
  const boardId = board?.id ?? null;

  const excluded = opts.excludeSessionIds ?? [];
  const sessionWhere = only
    ? `FROM sessions WHERE ${only.length ? `id IN (${placeholders(only.length)})` : '0'}`
    : agentIds.length
      ? `FROM sessions WHERE agent_id IN (${placeholders(agentIds.length)})${
          excluded.length ? ` AND id NOT IN (${placeholders(excluded.length)})` : ''
        }`
      : 'FROM sessions WHERE 0';
  const sessionParams = only ? [...only] : [...agentIds, ...(agentIds.length ? excluded : [])];
  const empty = new Set<string>();
  const cardIds = boardId
    ? idSet(db, 'SELECT id FROM kanban_cards WHERE board_id = ?', [boardId])
    : empty;
  const epicIds = boardId
    ? idSet(db, 'SELECT id FROM kanban_epics WHERE board_id = ?', [boardId])
    : empty;
  const phaseIds = boardId
    ? idSet(db, 'SELECT id FROM kanban_phases WHERE board_id = ?', [boardId])
    : empty;
  const specIds = boardId
    ? idSet(db, 'SELECT id FROM kanban_epic_spec_items WHERE board_id = ?', [boardId])
    : empty;
  const sessionIds = idSet(db, `SELECT id ${sessionWhere}`, sessionParams);

  const count = (sql: string, params: unknown[]): number =>
    (db.prepare(sql).get(...params) as { n: number }).n;
  const sessionSub = `SELECT id ${sessionWhere}`;
  const counts: TransferCounts = {
    epic: epicIds.size,
    phase: phaseIds.size,
    spec_item: specIds.size,
    card: cardIds.size,
    wiki_page: only
      ? 0
      : count('SELECT COUNT(*) AS n FROM wiki_pages WHERE project_id = ?', [project.id]),
    session: sessionIds.size,
    message: count(
      `SELECT COUNT(*) AS n FROM messages WHERE session_id IN (${sessionSub})`,
      sessionParams,
    ),
  };
  if (boardId) {
    counts.column = count('SELECT COUNT(*) AS n FROM kanban_columns WHERE board_id = ?', [boardId]);
    counts.card_comment = count(
      'SELECT COUNT(*) AS n FROM kanban_card_comments WHERE card_id IN (SELECT id FROM kanban_cards WHERE board_id = ?)',
      [boardId],
    );
  }

  let lines = 0;
  const header: TransferHeader = {
    type: 'header',
    format: TRANSFER_FORMAT,
    version: TRANSFER_VERSION,
    bundleId,
    sourceProjectId: project.id,
    exportedAt: (opts.now?.() ?? new Date()).toISOString(),
    agents: agents.map((a) => ({
      id: a.id,
      name: a.name ?? null,
      role: (a as { role?: string }).role ?? null,
    })),
    counts,
  };
  lines++;
  yield header;

  if (boardId) {
    const columnNames = new Map<string, string>();
    for (const row of pagedRows(
      db,
      'FROM kanban_columns WHERE board_id = ?',
      [boardId],
      pageSize,
    )) {
      columnNames.set(row.id as string, row.name as string);
      lines++;
      yield { n: lines - 1, type: 'column', row: omit(row, ['board_id', 'card_count']) };
    }
    for (const row of pagedRows(db, 'FROM kanban_epics WHERE board_id = ?', [boardId], pageSize)) {
      keepRef(row, 'manager_session_id', sessionIds);
      lines++;
      yield { n: lines - 1, type: 'epic', row: omit(row, ['board_id']) };
    }
    for (const row of pagedRows(db, 'FROM kanban_phases WHERE board_id = ?', [boardId], pageSize)) {
      lines++;
      yield { n: lines - 1, type: 'phase', row: omit(row, ['board_id']) };
    }
    for (const row of pagedRows(
      db,
      'FROM kanban_epic_spec_items WHERE board_id = ?',
      [boardId],
      pageSize,
    )) {
      keepRef(row, 'phase_id', phaseIds);
      keepRef(row, 'spike_card_id', cardIds);
      keepRef(row, 'resolved_session_id', sessionIds);
      lines++;
      yield { n: lines - 1, type: 'spec_item', row: omit(row, ['board_id']) };
    }
    for (const row of pagedRows(db, 'FROM kanban_cards WHERE board_id = ?', [boardId], pageSize)) {
      keepRef(row, 'epic_id', epicIds);
      keepRef(row, 'phase_id', phaseIds);
      keepRef(row, 'session_id', sessionIds);
      const column = columnNames.get(row.column_id as string) ?? 'To Do';
      lines++;
      yield {
        n: lines - 1,
        type: 'card',
        column,
        row: omit(row, ['board_id', 'column_id', 'short_id']),
      };
    }
    for (const row of pagedRows(
      db,
      'FROM kanban_card_comments c WHERE c.card_id IN (SELECT id FROM kanban_cards WHERE board_id = ?)',
      [boardId],
      pageSize,
      'c',
    )) {
      lines++;
      yield { n: lines - 1, type: 'card_comment', row };
    }
    for (const row of pagedRows(
      db,
      'FROM kanban_card_blockers b WHERE b.card_id IN (SELECT id FROM kanban_cards WHERE board_id = ?)',
      [boardId],
      pageSize,
      'b',
    )) {
      if (!cardIds.has(row.blocked_by_card_id as string)) continue;
      lines++;
      yield { n: lines - 1, type: 'card_blocker', row };
    }
  }

  for (const row of only
    ? []
    : pagedRows(db, 'FROM wiki_pages WHERE project_id = ?', [project.id], pageSize)) {
    lines++;
    yield { n: lines - 1, type: 'wiki_page', row: omit(row, ['project_id']) };
  }

  const eventsFor = db.prepare(
    `SELECT * FROM session_events WHERE parent_kind = 'message' AND parent_id IN (SELECT value FROM json_each(?)) ORDER BY parent_id, seq`,
  );
  for (const session of pagedRows(db, sessionWhere, sessionParams, pageSize)) {
    for (const key of ['sidebar_parent_id', 'spawned_from_session_id']) {
      keepRef(session, key, sessionIds);
    }
    keepRef(session, 'linked_epic_id', epicIds);
    keepRef(session, 'linked_spec_item_id', specIds);
    keepRef(session, 'spike_card_id', cardIds);
    keepRef(session, 'worker_card_id', cardIds);
    const sessionId = session.id as string;
    lines++;
    yield { n: lines - 1, type: 'session', row: session };
    for (const row of pagedRows(
      db,
      'FROM session_agents WHERE session_id = ?',
      [sessionId],
      pageSize,
    )) {
      lines++;
      yield { n: lines - 1, type: 'session_agent', row };
    }
    // Page messages here instead of through pagedRows so each page's tool-call
    // events can follow it with one query.
    const msgStmt = db.prepare(
      'SELECT rowid AS __rowid, * FROM messages WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT ?',
    );
    let after = 0;
    for (;;) {
      const page = msgStmt.all(sessionId, after, pageSize) as Row[];
      if (page.length === 0) break;
      after = page[page.length - 1].__rowid as number;
      const events = eventsFor.all(JSON.stringify(page.map((m) => m.id))) as Row[];
      const byMessage = new Map<string, Row[]>();
      for (const ev of events) {
        const list = byMessage.get(ev.parent_id as string) ?? [];
        list.push(ev);
        byMessage.set(ev.parent_id as string, list);
      }
      for (const msg of page) {
        delete msg.__rowid;
        lines++;
        yield { n: lines - 1, type: 'message', row: msg };
        for (const ev of byMessage.get(msg.id as string) ?? []) {
          lines++;
          yield { n: lines - 1, type: 'message_event', row: omit(ev, ['id', 'parent_kind']) };
        }
      }
      if (page.length < pageSize) break;
    }
  }

  yield { type: 'end', bundleId, lines };
}

// ── Import ──────────────────────────────────────────────────────────────

export type LineRange = [number, number];

export interface ImportResult {
  bundleId: string;
  status: 'completed' | 'in_progress' | 'already_imported';
  /** Rows of the bundle received so far (staged or applied). */
  received?: number;
  /** Row count from the end line; null until it has arrived. */
  expectedRows?: number | null;
  /**
   * In progress only: row positions not received yet (first 20 ranges), or
   * null while the end line has not arrived and the total is unknown.
   */
  missing?: LineRange[] | null;
  /** Rows this request wrote to the project. */
  inserted: TransferCounts;
  /** Rows this request found already present from an earlier, interrupted apply. */
  skipped: TransferCounts;
}

export interface ImportContext {
  db: Database.Database;
  project: Pick<Project, 'id' | 'agents'>;
  /** Stands in for authorship that names a user unknown on this server. */
  importingUserId: string | null;
  userExists: (userId: string) => boolean;
  chunkLines?: number;
  /**
   * The importing user's desktop machine the bundle's sessions ran on,
   * already checked to be theirs. Sessions then list under Local for it and
   * belong to that user, so its runner can take their next turn.
   */
  runnerMachine?: { machineId: string; machineName: string } | null;
}

interface ImportState {
  cardPositionOffsets: Record<string, number>;
  epicPositionOffset: number;
  columnPositionOffset: number;
}

interface ImportRecord {
  status: 'receiving' | 'applying' | 'completed';
  export_run: string;
  exported_at: string;
  state_json: string;
  expected_rows: number | null;
  applied_through: number;
}

/** Imports of a bundle being applied in this process right now. */
const applying = new Set<string>();

const USER_FIELDS: Partial<Record<RowKind, string[]>> = {
  epic: ['autonomous_enabled_by', 'scheduled_start_enabled_by', 'assigned_user_id'],
  phase: ['autonomous_enabled_by'],
  card: ['created_by', 'assigned_user_id'],
  session: ['owner_user_id', 'finalize_automation_set_by', 'session_mode_set_by'],
};

/**
 * Fields naming an agent, by id or by display name. Every one is mapped to the
 * target project's matching agent (see resolveAgents), so a card's assignee,
 * its session's agent and a message's author all land on the same agent.
 */
const AGENT_FIELDS: Partial<
  Record<RowKind, { ids?: string[]; names?: string[]; required?: boolean }>
> = {
  card: { names: ['assignee', 'suggested_assignee'] },
  card_comment: { names: ['author'] },
  wiki_page: { names: ['updated_by'] },
  // Sessions and roster rows always belong to an agent: mapped even when null.
  session: { ids: ['agent_id'], required: true },
  session_agent: { ids: ['agent_id'], required: true },
  message: { ids: ['agent_id'], names: ['agent_name'] },
};

/** Fields that only mean something on the machine and server that wrote them. */
const SESSION_LOCAL_FIELDS = [
  'engine_session_id',
  'fork_from_engine_session_id',
  'worktree_path',
  'worktree_branch',
  'worktree_checkout_branch',
  'git_worktree_detected',
  'runner_kind',
  'runner_machine_id',
  'runner_machine_name',
  'runner_branch',
  'runner_worktree_name',
  'cron_id',
  'pending_skill_context',
  'pr_base_pending_from',
  'pr_base_pending_to_sha',
  'pr_base_pending_fork_sha',
  'pr_base_pending_head_sha',
  'linked_design_id',
  'state',
];

const TABLES: Record<Exclude<RowKind, 'column'>, string> = {
  epic: 'kanban_epics',
  phase: 'kanban_phases',
  spec_item: 'kanban_epic_spec_items',
  card: 'kanban_cards',
  card_comment: 'kanban_card_comments',
  card_blocker: 'kanban_card_blockers',
  wiki_page: 'wiki_pages',
  session: 'sessions',
  session_agent: 'session_agents',
  message: 'messages',
  message_event: 'session_events',
};

/** Reference columns per kind, and the kind of row each one names. */
const REFS: Partial<Record<RowKind, Record<string, RowKind>>> = {
  epic: { manager_session_id: 'session' },
  phase: { epic_id: 'epic' },
  spec_item: {
    epic_id: 'epic',
    phase_id: 'phase',
    spike_card_id: 'card',
    resolved_session_id: 'session',
  },
  card: { epic_id: 'epic', phase_id: 'phase', session_id: 'session' },
  card_comment: { card_id: 'card' },
  card_blocker: { card_id: 'card', blocked_by_card_id: 'card' },
  session: {
    linked_epic_id: 'epic',
    linked_spec_item_id: 'spec_item',
    spike_card_id: 'card',
    worker_card_id: 'card',
    sidebar_parent_id: 'session',
    spawned_from_session_id: 'session',
  },
  session_agent: { session_id: 'session' },
  message: { session_id: 'session' },
  message_event: { parent_id: 'message' },
};

/** Identifies one export run; a re-export of the same bundle id differs. */
function exportRun(h: TransferHeader): string {
  return createHash('sha256')
    .update(JSON.stringify([h.version, h.sourceProjectId, h.exportedAt, h.counts, h.agents]))
    .digest('hex')
    .slice(0, 32);
}

export function transferNamespace(projectId: string, bundleId: string): string {
  return uuidv5(`${projectId}\u0000${bundleId}`, ID_NAMESPACE);
}

export function mapTransferId(namespace: string, kind: RowKind, oldId: string): string {
  return uuidv5(`${kind}\u0000${oldId}`, namespace);
}

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function tableColumns(db: Database.Database, table: string): Map<string, ColumnInfo> {
  const info = db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
  return new Map(info.map((c) => [c.name, c]));
}

/**
 * Stand-in for a NOT NULL column without a default that the bundle leaves
 * empty: a column this server's schema still carries from an older build, or
 * one the source schema allowed to be null. Chosen by the column's affinity.
 */
export function emptyValueFor(type: string): string | number {
  const t = type.toUpperCase();
  if (t.includes('INT')) return 0;
  if (/CHAR|CLOB|TEXT/.test(t)) return '';
  if (/REAL|FLOA|DOUB/.test(t)) return 0;
  if (t === '' || t.includes('BLOB')) return '';
  return 0;
}

/**
 * Columns and values to insert for `row` into a table with these columns.
 * Keys the table lacks are dropped. An empty value for a NOT NULL column takes
 * the column's default, or an empty value of its type when it has none, so a
 * schema that drifted from the exporter's (a legacy NOT NULL column) does not
 * refuse the row.
 */
export function insertValues(
  cols: Map<string, ColumnInfo>,
  row: Record<string, unknown>,
): { keys: string[]; values: unknown[] } {
  const keys: string[] = [];
  const values: unknown[] = [];
  for (const [name, col] of cols) {
    let v = row[name];
    if (v == null) {
      // An INTEGER PRIMARY KEY aliases rowid and fills itself.
      if (col.pk && col.type.toUpperCase() === 'INTEGER') continue;
      if (!col.notnull) {
        if (v === null) {
          keys.push(name);
          values.push(null);
        }
        continue;
      }
      if (col.dflt_value != null) continue;
      v = emptyValueFor(col.type);
    }
    if (typeof v === 'boolean') v = v ? 1 : 0;
    else if (typeof v === 'object') v = JSON.stringify(v);
    keys.push(name);
    values.push(v);
  }
  return { keys, values };
}

/** One line for an error response: no stack, no newlines, bounded length. */
export function errorSummary(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown })?.code;
  const text = raw.replace(/\s+/g, ' ').trim() || 'Unknown error';
  const withCode = typeof code === 'string' && !text.includes(code) ? `${code}: ${text}` : text;
  return withCode.length > 300 ? `${withCode.slice(0, 297)}...` : withCode;
}

/**
 * Imports a bundle into one project. One instance per request.
 *
 * Rows are staged by bundle position (`project_transfer_import_lines`) as
 * requests deliver them, in any order and any slicing. Nothing touches the
 * project until the end line and every position have arrived; then the staged
 * rows are applied in position order, which is the exporter's dependency
 * order, in chunked transactions, and the staging is dropped.
 *
 * Everything is scoped to one export run (a hash of the header). Staged rows
 * are keyed by run, and every step (stage, end, apply chunk, completion)
 * checks in its own transaction that this request's run is still the bundle's
 * current run, so a request overtaken by a newer export of the same bundle id
 * is refused instead of writing into it. A newer export restarts staging
 * while nothing is applied; an older one, or any re-export once applying
 * started, is refused. A bundle is always applied from exactly one export.
 */
export class ProjectBundleImporter {
  private readonly db: Database.Database;
  private readonly columnsByTable = new Map<string, Map<string, ColumnInfo>>();
  private readonly insertStmts = new Map<string, Database.Statement>();
  private ns = '';
  private header: TransferHeader | null = null;
  private boardId: string | null = null;
  private state: ImportState = {
    cardPositionOffsets: {},
    epicPositionOffset: 0,
    columnPositionOffset: 0,
  };
  private run = '';
  private readonly agentMap = new Map<string, string>();
  /** Source agent display name or id (lowercased) to the target agent's id. */
  private readonly agentByName = new Map<string, string>();
  private readonly userCache = new Map<string, boolean>();
  private columnByName = new Map<string, string>();
  readonly inserted: TransferCounts = {};
  readonly skipped: TransferCounts = {};

  constructor(private readonly ctx: ImportContext) {
    this.db = ctx.db;
  }

  private get key(): [string, string] {
    return [this.ctx.project.id, this.header!.bundleId];
  }

  private record(): ImportRecord | undefined {
    return this.db
      .prepare(
        `SELECT status, export_run, exported_at, state_json, expected_rows, applied_through
           FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?`,
      )
      .get(...this.key) as ImportRecord | undefined;
  }

  /** The bundle's record, refusing a request whose export run was replaced. */
  private current(): ImportRecord {
    const record = this.record();
    if (!record || record.export_run !== this.run) {
      throw new TransferError(
        'A newer export of this bundle id replaced the one this request carries. Send the newer export.',
        409,
      );
    }
    return record;
  }

  /** Returns false when this project already completed the bundle. */
  begin(header: TransferHeader): boolean {
    const { db, ctx } = this;
    if (header.version > TRANSFER_VERSION) {
      throw new TransferError(
        `Bundle version ${header.version} is newer than this server reads (${TRANSFER_VERSION}).`,
        400,
      );
    }
    this.header = header;
    this.ns = transferNamespace(ctx.project.id, header.bundleId);
    this.run = exportRun(header);
    const existing = this.record();
    if (existing?.status === 'completed') return false;

    // Header `counts` and `agents` are hints from the sender, never trusted for
    // a decision: whether rows need an agent is checked against the staged rows
    // before applying, and every agent reference resolves to a target agent.
    this.resolveAgents(header.agents);

    db.transaction(() => {
      const current = this.record();
      if (!current) {
        db.prepare(
          `INSERT INTO project_transfer_imports
             (project_id, bundle_id, source_project_id, format_version, status, export_run, exported_at, imported_by)
           VALUES (?, ?, ?, ?, 'receiving', ?, ?, ?)`,
        ).run(
          ...this.key,
          header.sourceProjectId,
          header.version,
          this.run,
          header.exportedAt,
          ctx.importingUserId,
        );
        return;
      }
      if (current.export_run === this.run) return;
      if (current.status !== 'receiving') {
        throw new TransferError(
          'This bundle id was exported again after its import started applying. Finish it with the original export, or export under a new bundle id.',
          409,
        );
      }
      if (Date.parse(header.exportedAt) < Date.parse(current.exported_at)) {
        throw new TransferError(
          'A newer export of this bundle id is already being received. Send the newer export.',
          409,
        );
      }
      // Re-exported before anything was applied: start over from this export,
      // so rows of two exports never mix.
      db.prepare(
        'DELETE FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ?',
      ).run(...this.key);
      db.prepare(
        `UPDATE project_transfer_imports
            SET export_run = ?, exported_at = ?, expected_rows = NULL, source_project_id = ?,
                format_version = ?, updated_at = datetime('now')
          WHERE project_id = ? AND bundle_id = ?`,
      ).run(this.run, header.exportedAt, header.sourceProjectId, header.version, ...this.key);
    })();
    return true;
  }

  /** Stages row lines by position. A position already staged must match. */
  stage(lines: Array<{ line: TransferRowLine; lineNo: number }>): void {
    if (!this.header) throw new TransferError('Bundle header must come first.', 400);
    const insert = this.db.prepare(
      `INSERT INTO project_transfer_import_lines (project_id, bundle_id, export_run, n, line)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    const staged = this.db.prepare(
      'SELECT line FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ? AND export_run = ? AND n = ?',
    );
    this.db.transaction(() => {
      const record = this.current();
      for (const { line, lineNo } of lines) {
        if (record.expected_rows != null && line.n > record.expected_rows) {
          throw new TransferError(
            `Line ${lineNo} has position ${line.n}, past the bundle's ${record.expected_rows} rows.`,
            400,
            lineNo,
          );
        }
        if (record.status !== 'receiving' && line.n <= record.applied_through) continue;
        const text = JSON.stringify(line);
        if (insert.run(...this.key, this.run, line.n, text).changes === 0) {
          const prior = staged.get(...this.key, this.run, line.n) as { line: string } | undefined;
          if (prior && prior.line !== text) {
            throw new TransferError(
              `Line ${lineNo} differs from position ${line.n} as sent earlier for this bundle.`,
              409,
              lineNo,
            );
          }
        }
      }
      this.db
        .prepare(
          "UPDATE project_transfer_imports SET updated_at = datetime('now') WHERE project_id = ? AND bundle_id = ?",
        )
        .run(...this.key);
    })();
  }

  /** Records the bundle size from its end line (`lines` counts the header too). */
  recordEnd(lines: number, lineNo: number): void {
    const expectedRows = lines - 1;
    this.db.transaction(() => {
      const record = this.current();
      if (record.expected_rows != null && record.expected_rows !== expectedRows) {
        throw new TransferError(
          `The end line says ${expectedRows} rows; an earlier request said ${record.expected_rows}.`,
          409,
          lineNo,
        );
      }
      const max = (
        this.db
          .prepare(
            'SELECT MAX(n) AS m FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ? AND export_run = ?',
          )
          .get(...this.key, this.run) as { m: number | null }
      ).m;
      if (max != null && max > expectedRows) {
        throw new TransferError(
          `The end line says ${expectedRows} rows, but row ${max} was received.`,
          400,
          lineNo,
        );
      }
      this.db
        .prepare(
          "UPDATE project_transfer_imports SET expected_rows = ?, updated_at = datetime('now') WHERE project_id = ? AND bundle_id = ?",
        )
        .run(expectedRows, ...this.key);
    })();
  }

  /** Received rows, and the missing positions (null while the total is unknown). */
  progress(): { received: number; expectedRows: number | null; missing: LineRange[] | null } {
    const record = this.current();
    const staged = (
      this.db
        .prepare(
          'SELECT COUNT(*) AS c FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ? AND export_run = ? AND n > ?',
        )
        .get(...this.key, this.run, record.applied_through) as { c: number }
    ).c;
    const received = record.applied_through + staged;
    const expectedRows = record.expected_rows;
    if (expectedRows == null) return { received, expectedRows, missing: null };
    // Gaps between consecutive staged positions, plus the head and the tail.
    const gaps = this.db
      .prepare(
        `WITH s AS (
           SELECT ? AS n
           UNION ALL
           SELECT n FROM project_transfer_import_lines
            WHERE project_id = ? AND bundle_id = ? AND export_run = ? AND n > ?
           UNION ALL
           SELECT ? + 1
         ), w AS (SELECT n, LEAD(n) OVER (ORDER BY n) AS next FROM s)
         SELECT n + 1 AS a, next - 1 AS b FROM w WHERE next > n + 1 ORDER BY n LIMIT 20`,
      )
      .all(
        record.applied_through,
        ...this.key,
        this.run,
        record.applied_through,
        expectedRows,
      ) as Array<{
      a: number;
      b: number;
    }>;
    return { received, expectedRows, missing: gaps.map((g): LineRange => [g.a, g.b]) };
  }

  /**
   * Applies the staged bundle once it is complete, in position order, one
   * transaction per chunk, yielding to the event loop between chunks. A failed
   * chunk leaves the chunks before it applied and the rest staged; the next
   * request for the bundle resumes after the last applied position.
   */
  async apply(chunkLines: number): Promise<boolean> {
    const lockKey = this.key.join('\u0000');
    if (applying.has(lockKey)) return false;
    applying.add(lockKey);
    try {
      this.db.transaction(() => {
        const record = this.current();
        this.requireAgentsForStagedRows();
        if (record.status === 'receiving') {
          this.ensureBoard();
          this.state.columnPositionOffset = this.maxPosition(
            'SELECT MAX(position) AS m FROM kanban_columns WHERE board_id = ?',
          );
          // Append below what the project already has, fixed when applying
          // starts so a resumed apply keeps the same offsets.
          this.state.epicPositionOffset = this.maxPosition(
            'SELECT MAX(position) AS m FROM kanban_epics WHERE board_id = ?',
          );
          for (const [name, id] of this.columnByName) {
            this.state.cardPositionOffsets[name] = this.maxPosition(
              'SELECT MAX(position) AS m FROM kanban_cards WHERE column_id = ?',
              id,
            );
          }
          this.db
            .prepare(
              `UPDATE project_transfer_imports SET status = 'applying', state_json = ?,
                 updated_at = datetime('now') WHERE project_id = ? AND bundle_id = ?`,
            )
            .run(JSON.stringify(this.state), ...this.key);
        } else {
          this.ensureBoard();
          this.state = { ...this.state, ...(JSON.parse(record.state_json) as ImportState) };
        }
      })();

      const page = this.db.prepare(
        `SELECT n, line FROM project_transfer_import_lines
          WHERE project_id = ? AND bundle_id = ? AND export_run = ? AND n > ? ORDER BY n LIMIT ?`,
      );
      for (;;) {
        const { applied_through: after } = this.current();
        const rows = page.all(...this.key, this.run, after, chunkLines) as Array<{
          n: number;
          line: string;
        }>;
        if (rows.length === 0) break;
        this.applyChunk(rows.map((r) => ({ n: r.n, line: JSON.parse(r.line) as TransferRowLine })));
        await new Promise((resolve) => setImmediate(resolve));
      }

      recordImportedSpend(
        this.db,
        this.ctx.project.id,
        (this.ctx.project.agents ?? []).map((a) => a.id),
      );
      this.db.transaction(() => {
        this.current();
        this.db
          .prepare(
            `UPDATE project_transfer_imports
                SET status = 'completed', completed_at = datetime('now'), updated_at = datetime('now')
              WHERE project_id = ? AND bundle_id = ?`,
          )
          .run(...this.key);
        this.db
          .prepare(
            'DELETE FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ?',
          )
          .run(...this.key);
      })();
      return true;
    } finally {
      applying.delete(lockKey);
    }
  }

  /** Applies staged rows in one transaction: all of them land or none do. */
  private applyChunk(lines: Array<{ n: number; line: TransferRowLine }>): void {
    const inserted: TransferCounts = {};
    const skipped: TransferCounts = {};
    this.db.transaction(() => {
      this.current();
      for (const { n, line } of lines) {
        let wrote: boolean;
        try {
          wrote = this.applyLine(line);
        } catch (err) {
          if (err instanceof TransferError) throw err;
          throw new TransferError(
            `Bundle position ${n} (${line.type}): ${(err as Error).message}`,
            400,
            undefined,
            n,
          );
        }
        const target = wrote ? inserted : skipped;
        target[line.type] = (target[line.type] ?? 0) + 1;
      }
      this.db
        .prepare(
          `UPDATE project_transfer_imports SET counts_json = ?, applied_through = ?,
             updated_at = datetime('now') WHERE project_id = ? AND bundle_id = ?`,
        )
        .run(JSON.stringify(this.mergedCounts(inserted)), lines[lines.length - 1].n, ...this.key);
    })();
    for (const [k, v] of Object.entries(inserted)) {
      this.inserted[k as RowKind] = (this.inserted[k as RowKind] ?? 0) + v;
    }
    for (const [k, v] of Object.entries(skipped)) {
      this.skipped[k as RowKind] = (this.skipped[k as RowKind] ?? 0) + v;
    }
  }

  private mergedCounts(add: TransferCounts): TransferCounts {
    const row = this.db
      .prepare(
        'SELECT counts_json FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?',
      )
      .get(...this.key) as { counts_json: string } | undefined;
    const total = JSON.parse(row?.counts_json ?? '{}') as TransferCounts;
    for (const [k, v] of Object.entries(add)) {
      total[k as RowKind] = (total[k as RowKind] ?? 0) + v;
    }
    return total;
  }

  private maxPosition(sql: string, param?: string): number {
    const m = (this.db.prepare(sql).get(param ?? this.boardId) as { m: number | null }).m;
    return m == null ? 0 : m + 1;
  }

  private ensureBoard(): void {
    const { db, ctx } = this;
    const board = db
      .prepare('SELECT id FROM kanban_boards WHERE project_id = ?')
      .get(ctx.project.id) as { id: string } | undefined;
    if (board) {
      this.boardId = board.id;
    } else {
      this.boardId = uuidv4();
      db.prepare(
        'INSERT INTO kanban_boards (id, project_id, name, card_prefix) VALUES (?, ?, ?, ?)',
      ).run(this.boardId, ctx.project.id, 'Board', deriveCardPrefix(ctx.project.id));
    }
    this.columnByName = new Map();
    for (const c of db
      .prepare('SELECT id, name FROM kanban_columns WHERE board_id = ? ORDER BY position')
      .all(this.boardId) as Array<{ id: string; name: string }>) {
      const key = c.name.trim().toLowerCase();
      if (!this.columnByName.has(key)) this.columnByName.set(key, c.id);
    }
  }

  private resolveAgents(hints: TransferAgentHint[]): void {
    const target = this.ctx.project.agents ?? [];
    if (target.length === 0) return;
    const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
    for (const hint of hints) {
      const match =
        target.find((a) => a.id === hint.id) ??
        (norm(hint.role)
          ? target.find((a) => norm((a as { role?: string }).role) === norm(hint.role))
          : undefined) ??
        (norm(hint.name) ? target.find((a) => norm(a.name) === norm(hint.name)) : undefined) ??
        target[0];
      this.agentMap.set(hint.id, match.id);
      if (norm(hint.name)) this.agentByName.set(norm(hint.name), match.id);
      this.agentByName.set(norm(hint.id), match.id);
    }
  }

  private targetAgent(id: string | null) {
    return (this.ctx.project.agents ?? []).find((a) => a.id === id);
  }

  /**
   * Maps an agent display name (or a stray agent id) to the target agent's
   * name. A value naming no source agent is free text and stays as it is.
   */
  private mapAgentName(value: unknown): unknown {
    if (typeof value !== 'string' || !value.trim()) return value;
    const targetId = this.agentByName.get(value.trim().toLowerCase());
    return (targetId && this.targetAgent(targetId)?.name) || value;
  }

  /** Refuses to apply rows that need an owning agent when the target has none. */
  private requireAgentsForStagedRows(): void {
    if ((this.ctx.project.agents ?? []).length > 0) return;
    const needsAgent = this.db
      .prepare(
        `SELECT n FROM project_transfer_import_lines
          WHERE project_id = ? AND bundle_id = ? AND export_run = ?
            AND (json_extract(line, '$.type') IN ('session', 'session_agent')
                 OR json_extract(line, '$.row.agent_id') IS NOT NULL)
          LIMIT 1`,
      )
      .get(...this.key, this.run) as { n: number } | undefined;
    if (needsAgent) {
      throw new TransferError(
        'The bundle has sessions and the target project has no agents to own them. Add an agent and send the bundle again.',
        409,
        undefined,
        needsAgent.n,
      );
    }
  }

  /** Always a target agent id: never a source id, which may name another project's agent. */
  private mapAgent(agentId: unknown): string {
    const target = this.ctx.project.agents ?? [];
    if (target.length === 0) {
      throw new TransferError('The target project has no agents to own imported sessions.', 409);
    }
    const id = agentId == null ? '' : String(agentId);
    if (target.some((a) => a.id === id)) return id;
    return this.agentMap.get(id) ?? target[0].id;
  }

  private mapUser(userId: unknown): string | null {
    if (userId == null || userId === '') return null;
    const id = String(userId);
    let known = this.userCache.get(id);
    if (known === undefined) {
      known = this.ctx.userExists(id);
      this.userCache.set(id, known);
    }
    return known ? id : this.ctx.importingUserId;
  }

  /**
   * The target column with this name, created when missing. A column from the
   * bundle keeps its source position (after the board's existing columns),
   * color and creation time; a card naming a column the bundle never listed
   * gets one at the end.
   */
  private columnId(name: string, source?: Row): string {
    const key = name.trim().toLowerCase();
    const found = this.columnByName.get(key);
    if (found) return found;
    const id = uuidv4();
    const row: Row = { id, board_id: this.boardId, name: name.trim() };
    if (source) {
      row.position = Number(source.position ?? 0) + this.state.columnPositionOffset;
      row.color = typeof source.color === 'string' ? source.color : null;
      if (typeof source.created_at === 'string') row.created_at = source.created_at;
    } else {
      row.position = this.maxPosition(
        'SELECT MAX(position) AS m FROM kanban_columns WHERE board_id = ?',
      );
    }
    this.insert('kanban_columns', row);
    this.columnByName.set(key, id);
    return id;
  }

  private exists(table: string, id: string): boolean {
    return this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) != null;
  }

  private insert(table: string, row: Row): void {
    let cols = this.columnsByTable.get(table);
    if (!cols) {
      cols = tableColumns(this.db, table);
      this.columnsByTable.set(table, cols);
    }
    const { keys, values } = insertValues(cols, row);
    const sig = `${table}:${keys.join(',')}`;
    let stmt = this.insertStmts.get(sig);
    if (!stmt) {
      stmt = this.db.prepare(
        `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders(keys.length)})`,
      );
      this.insertStmts.set(sig, stmt);
    }
    stmt.run(...values);
  }

  /** Returns true when the row was inserted, false when it already existed. */
  private applyLine(line: TransferRowLine): boolean {
    const kind = line.type;
    const row: Row = { ...line.row };
    if (kind === 'column') {
      if (typeof row.name !== 'string' || !row.name.trim()) throw new Error('column needs a name');
      const had = this.columnByName.has(row.name.trim().toLowerCase());
      this.columnId(row.name, row);
      return !had;
    }

    const table = TABLES[kind];
    const ns = this.ns;
    const map = (k: RowKind, v: unknown): string | null =>
      v == null || v === '' ? null : mapTransferId(ns, k, String(v));

    if (kind === 'message_event') {
      const parentId = map('message', row.parent_id);
      if (!parentId) throw new Error('message_event needs parent_id');
      const seq = row.seq;
      const dup = this.db
        .prepare(
          "SELECT 1 FROM session_events WHERE parent_kind = 'message' AND parent_id = ? AND seq = ?",
        )
        .get(parentId, seq);
      if (dup) return false;
      delete row.id;
      this.insert(table, { ...row, parent_kind: 'message', parent_id: parentId });
      return true;
    }

    if (typeof row.id !== 'string' || !row.id) throw new Error(`${kind} needs an id`);
    const newId = mapTransferId(ns, kind, row.id);
    if (this.exists(table, newId)) return false;
    row.id = newId;

    for (const [key, refKind] of Object.entries(REFS[kind] ?? {})) {
      if (key in row) row[key] = map(refKind, row[key]);
    }
    for (const key of USER_FIELDS[kind] ?? []) {
      if (key in row) row[key] = this.mapUser(row[key]);
    }
    const agentFields = AGENT_FIELDS[kind];
    for (const key of agentFields?.ids ?? []) {
      if (agentFields?.required || row[key] != null) row[key] = this.mapAgent(row[key]);
    }
    for (const key of agentFields?.names ?? []) {
      if (key in row) row[key] = this.mapAgentName(row[key]);
    }

    switch (kind) {
      case 'epic':
        row.board_id = this.boardId;
        row.position = Number(row.position ?? 0) + this.state.epicPositionOffset;
        // An imported epic never starts dispatching on its own on this server.
        row.autonomous = 0;
        row.scheduled_start_enabled = 0;
        for (const k of [
          'run_target_machine_id',
          'run_target_machine_name',
          'run_target_user_id',
          'run_target_wait',
        ]) {
          if (k in row) row[k] = null;
        }
        break;
      case 'phase':
        row.board_id = this.boardId;
        row.autonomous_running = 0;
        break;
      case 'spec_item':
        row.board_id = this.boardId;
        break;
      case 'card': {
        const name = (line.column ?? 'To Do').trim() || 'To Do';
        row.board_id = this.boardId;
        row.column_id = this.columnId(name);
        row.position =
          Number(row.position ?? 0) + (this.state.cardPositionOffsets[name.toLowerCase()] ?? 0);
        row.short_id = null;
        // Support tickets do not travel with the bundle.
        row.support_ticket_id = null;
        row.customer_report_id = null;
        row.machine_wait = null;
        row.machine_wait_kind = null;
        break;
      }
      case 'card_blocker':
        if (row.card_id === row.blocked_by_card_id) return false;
        if (
          this.db
            .prepare(
              'SELECT 1 FROM kanban_card_blockers WHERE card_id = ? AND blocked_by_card_id = ?',
            )
            .get(row.card_id, row.blocked_by_card_id)
        ) {
          return false;
        }
        break;
      case 'wiki_page':
        row.project_id = this.ctx.project.id;
        row.slug = this.freeSlug(String(row.slug ?? newId));
        break;
      case 'session': {
        for (const k of SESSION_LOCAL_FIELDS) if (k in row) row[k] = null;
        if ('resume_attempts' in row) row.resume_attempts = 0;
        // From a version that did not have it; otherwise the session keeps its own.
        row.acceptance_case_approval ??= defaultCaseApproval(row.agent_id);
        // QA and reviewer agents never run on a desktop machine: theirs stay Cloud.
        const role = this.targetAgent(row.agent_id as string | null)?.role;
        if (
          this.ctx.runnerMachine &&
          this.ctx.importingUserId &&
          role !== 'qa' &&
          role !== 'outreach' &&
          role !== 'reviewer'
        ) {
          row.runner_kind = 'desktop';
          row.runner_machine_id = this.ctx.runnerMachine.machineId;
          row.runner_machine_name = this.ctx.runnerMachine.machineName;
          row.owner_user_id = this.ctx.importingUserId;
        }
        break;
      }
      case 'session_agent':
        if (
          this.db
            .prepare('SELECT 1 FROM session_agents WHERE session_id = ? AND agent_id = ?')
            .get(row.session_id, row.agent_id)
        ) {
          return false;
        }
        break;
      case 'message': {
        // A multi-agent message shows its author's name and color: use the
        // target agent's.
        const author = row.agent_id != null ? this.targetAgent(String(row.agent_id)) : undefined;
        if (author) {
          row.agent_name = author.name;
          if ('agent_color' in row && author.color) row.agent_color = author.color;
        }
        break;
      }
      default:
        break;
    }

    this.insert(table, row);
    // Its build began where it came from, so it does not stop for cases here.
    if (kind === 'message' && row.role === 'assistant') {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO session_case_gates (session_id, status) VALUES (?, 'passed')",
        )
        .run(row.session_id);
    }
    if (kind === 'wiki_page') this.indexWikiPage(newId);
    return true;
  }

  private freeSlug(slug: string): string {
    const taken = this.db.prepare('SELECT 1 FROM wiki_pages WHERE project_id = ? AND slug = ?');
    if (!taken.get(this.ctx.project.id, slug)) return slug;
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? `${slug}-imported` : `${slug}-imported-${i}`;
      if (!taken.get(this.ctx.project.id, candidate)) return candidate;
    }
  }

  /** wiki_pages has no FTS triggers; index on the pinned handle. */
  private indexWikiPage(id: string): void {
    try {
      this.db
        .prepare(
          `INSERT INTO wiki_pages_fts (rowid, title, content, slug, project_id)
           SELECT rowid, title, content, slug, project_id FROM wiki_pages WHERE id = ?`,
        )
        .run(id);
    } catch {
      /* FTS5 unavailable on this build; search falls back to LIKE */
    }
  }
}

/**
 * Reads bundle lines from `source`, stages them, and applies the bundle once
 * every row has arrived. A request may carry the whole bundle or any slice of
 * it in any order; every request starts with the header.
 */
export async function importProjectBundle(
  ctx: ImportContext,
  source: AsyncIterable<string>,
): Promise<ImportResult> {
  const importer = new ProjectBundleImporter(ctx);
  const chunkLines = ctx.chunkLines ?? DEFAULT_IMPORT_CHUNK_LINES;
  let header: TransferHeader | null = null;
  let lineNo = 0;
  let pending: Array<{ line: TransferRowLine; lineNo: number }> = [];
  let ended: { lines: number; lineNo: number } | null = null;

  for await (const raw of source) {
    lineNo++;
    const text = raw.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new TransferError(`Line ${lineNo} is not JSON.`, 400, lineNo);
    }
    if (!header) {
      const h = TransferHeaderSchema.safeParse(parsed);
      if (!h.success) {
        throw new TransferError('The first line must be a transfer bundle header.', 400, lineNo);
      }
      header = h.data as TransferHeader;
      if (!importer.begin(header)) {
        return { bundleId: header.bundleId, status: 'already_imported', inserted: {}, skipped: {} };
      }
      continue;
    }
    if (ended) throw new TransferError(`Line ${lineNo} follows the end line.`, 400, lineNo);
    const type = (parsed as { type?: unknown })?.type;
    if (type === 'end') {
      const end = EndSchema.safeParse(parsed);
      if (!end.success || end.data.bundleId !== header.bundleId) {
        throw new TransferError('The end line does not match the bundle header.', 400, lineNo);
      }
      ended = { lines: end.data.lines, lineNo };
      continue;
    }
    if (type === 'header') {
      throw new TransferError(`Line ${lineNo} repeats the header.`, 400, lineNo);
    }
    const row = RowLineSchema.safeParse(parsed);
    if (!row.success) {
      throw new TransferError(`Line ${lineNo} is not a bundle row.`, 400, lineNo);
    }
    pending.push({ line: row.data as TransferRowLine, lineNo });
    if (pending.length >= chunkLines) {
      importer.stage(pending);
      pending = [];
    }
  }
  if (!header) throw new TransferError('The bundle is empty.', 400);
  if (pending.length) importer.stage(pending);
  if (ended) importer.recordEnd(ended.lines, ended.lineNo);

  let progress = importer.progress();
  let done = false;
  if (progress.missing != null && progress.missing.length === 0) {
    done = await importer.apply(chunkLines);
    progress = importer.progress();
  }
  return {
    bundleId: header.bundleId,
    status: done ? 'completed' : 'in_progress',
    ...(done
      ? {}
      : {
          received: progress.received,
          expectedRows: progress.expectedRows,
          missing: progress.missing,
        }),
    inserted: importer.inserted,
    skipped: importer.skipped,
  };
}

/**
 * Splits a byte stream into lines, counting UTF-8 bytes as they arrive so a
 * line past `maxLineBytes` is refused before it is buffered whole, including
 * one that never ends.
 */
export async function* ndjsonLines(
  source: AsyncIterable<Buffer | string>,
  maxLineBytes: number,
): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let size = 0;
  const tooLong = () =>
    new TransferError(`A bundle line exceeds the ${maxLineBytes}-byte limit.`, 413);
  for await (const chunk of source) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      const end = nl === -1 ? buf.length : nl;
      size += end - start;
      if (size > maxLineBytes) throw tooLong();
      if (end > start) parts.push(buf.subarray(start, end));
      if (nl === -1) break;
      yield Buffer.concat(parts, size).toString('utf8');
      parts = [];
      size = 0;
      start = nl + 1;
    }
  }
  if (size > 0) yield Buffer.concat(parts, size).toString('utf8');
}

/** Forget imported bundles when the project is deleted; its id may be reused. */
export function deleteProjectTransferImports(db: Database.Database, projectId: string): void {
  db.prepare('DELETE FROM project_transfer_import_lines WHERE project_id = ?').run(projectId);
  db.prepare('DELETE FROM project_transfer_imports WHERE project_id = ?').run(projectId);
}

/** Bundle id a Local session moves to its Hub project with: one per session, so a retry is idempotent. */
export function localSessionBundleId(localSessionId: string): string {
  return `local-session-${localSessionId}`;
}

/** The id a Local session gets in the Hub project it moves to. */
export function movedLocalSessionId(remoteProjectId: string, localSessionId: string): string {
  return mapTransferId(
    transferNamespace(remoteProjectId, localSessionBundleId(localSessionId)),
    'session',
    localSessionId,
  );
}

/**
 * Remove a session a single-session import wrote, and the import's record, so
 * the same bundle imports again from scratch. Used when the move it was part
 * of failed before the Hub took the session over.
 */
export function forgetImportedSession(
  db: Database.Database,
  projectId: string,
  bundleId: string,
  sessionId: string,
): void {
  db.transaction(() => {
    db.prepare(
      "DELETE FROM session_events WHERE parent_kind = 'message' AND parent_id IN (SELECT id FROM messages WHERE session_id = ?)",
    ).run(sessionId);
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    deleteSessionSpend(db, sessionId);
    db.prepare('DELETE FROM session_agents WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    db.prepare(
      'DELETE FROM project_transfer_import_lines WHERE project_id = ? AND bundle_id = ?',
    ).run(projectId, bundleId);
    db.prepare('DELETE FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?').run(
      projectId,
      bundleId,
    );
  })();
}

/** The import's recorded status for a bundle, or null when it has none. */
export function transferImportStatus(
  db: Database.Database,
  projectId: string,
  bundleId: string,
): 'receiving' | 'applying' | 'completed' | null {
  try {
    const row = db
      .prepare('SELECT status FROM project_transfer_imports WHERE project_id = ? AND bundle_id = ?')
      .get(projectId, bundleId) as { status: 'receiving' | 'applying' | 'completed' } | undefined;
    return row?.status ?? null;
  } catch {
    return null;
  }
}
