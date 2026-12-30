/** Rows of `signal_cards` (`signal-cards-schema.ts`) and what they mean now. */
import { getDb } from '../db.js';
import { isColumnCancelled, isColumnDone } from '../kanban-blockers.js';
import type {
  SignalCardState,
  SignalHeldReason,
  SignalList,
  SignalListItem,
  SignalSource,
} from '../../shared/utils/signals.js';

export interface SignalRow {
  id: string;
  project_id: string;
  source: SignalSource;
  source_id: string;
  title: string;
  count: number;
  first_seen_at: number;
  last_seen_at: number;
  is_current: 0 | 1;
  card_id: string | null;
  previous_card_id: string | null;
  filed_at: number | null;
  card_moved_at: number | null;
  session_pending: 0 | 1;
  session_id: string | null;
  held_reason: SignalHeldReason | null;
  held_detail: string | null;
  last_comment_at: number | null;
  resolved_at: number | null;
  resolve_comment_at: number | null;
}

/** A row with what the board says about its card. */
export interface SignalView extends SignalRow {
  card_title: string | null;
  card_short_id: number | null;
  card_column: string | null;
  card_session_id: string | null;
}

const VIEW = `
  SELECT s.*, c.title AS card_title, c.short_id AS card_short_id,
         col.name AS card_column, c.session_id AS card_session_id
    FROM signal_cards s
    LEFT JOIN kanban_cards c ON c.id = s.card_id
    LEFT JOIN kanban_columns col ON col.id = c.column_id`;

export function currentSignal(
  projectId: string,
  source: SignalSource,
  sourceId: string,
): SignalView | null {
  return (
    (getDb()
      .prepare(
        `${VIEW} WHERE s.project_id = ? AND s.source = ? AND s.source_id = ? AND s.is_current = 1`,
      )
      .get(projectId, source, sourceId) as SignalView | undefined) ?? null
  );
}

export function cardStateOf(row: Pick<SignalView, 'card_id' | 'card_column'>): SignalCardState {
  if (!row.card_id) return null;
  if (isColumnCancelled(row.card_column)) return 'cancelled';
  return isColumnDone(row.card_column) ? 'done' : 'open';
}

/** Writes the given columns of one row. Names come from the code, never from input. */
export function updateSignal(id: string, change: Partial<Omit<SignalRow, 'id'>>): void {
  const columns = Object.keys(change);
  getDb()
    .prepare(
      `UPDATE signal_cards SET ${columns.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`,
    )
    .run({ ...change, id });
}

export function insertSignal(row: SignalRow): void {
  const columns = Object.keys(row);
  getDb()
    .prepare(
      `INSERT INTO signal_cards (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`,
    )
    .run(row);
}

export function cardsFiledSince(projectId: string, since: number): number {
  return getDb()
    .prepare('SELECT COUNT(*) FROM signal_cards WHERE project_id = ? AND filed_at >= ?')
    .pluck()
    .get(projectId, since) as number;
}

/** Filed cards whose session is still to be started, oldest first. */
export function pendingSignals(projectId: string): SignalRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM signal_cards WHERE project_id = ? AND session_pending = 1
        ORDER BY filed_at, rowid`,
    )
    .all(projectId) as SignalRow[];
}

export function projectsWithPendingSignals(): string[] {
  return getDb()
    .prepare('SELECT DISTINCT project_id FROM signal_cards WHERE session_pending = 1')
    .pluck()
    .all() as string[];
}

/**
 * Sessions started from signals that still work on their card. As for epic
 * workers, a session counts until its card is done or cancelled, so one that
 * waits for a person or for Finalize keeps its place. Archiving the session or
 * taking it off the card frees it.
 */
export function runningSignalSessions(projectId: string): number {
  const columns = getDb()
    .prepare(
      `SELECT col.name FROM signal_cards s
         JOIN sessions ses ON ses.id = s.session_id AND ses.deleted_at IS NULL
         JOIN kanban_cards c ON c.id = s.card_id AND c.session_id = s.session_id
         JOIN kanban_columns col ON col.id = c.column_id
        WHERE s.project_id = ?`,
    )
    .pluck()
    .all(projectId) as string[];
  return columns.filter((name) => !isColumnDone(name) && !isColumnCancelled(name)).length;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function signalListItem(row: SignalView): SignalListItem {
  return {
    id: row.id,
    source: row.source,
    sourceId: row.source_id,
    title: row.title,
    count: row.count,
    firstSeen: iso(row.first_seen_at),
    lastSeen: iso(row.last_seen_at),
    resolvedAt: row.resolved_at === null ? null : iso(row.resolved_at),
    cardId: row.card_id,
    cardTitle: row.card_title,
    cardShortId: row.card_short_id,
    cardColumn: row.card_column,
    cardState: cardStateOf(row),
    previousCardId: row.previous_card_id,
    sessionId: row.card_session_id,
    heldReason: row.held_reason,
    heldDetail: row.held_detail,
  };
}

const encodeCursor = (row: SignalRow): string =>
  Buffer.from(JSON.stringify([row.last_seen_at, row.id])).toString('base64url');

function decodeCursor(cursor: string): [number, string] | null {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(value)) return null;
    const [at, id] = value as unknown[];
    return typeof at === 'number' && typeof id === 'string' ? [at, id] : null;
  } catch {
    return null;
  }
}

/** Signals of a project, last seen first. Null when the cursor is not one of ours. */
export function listSignals(args: {
  projectId: string;
  source?: SignalSource | undefined;
  held?: boolean | undefined;
  limit: number;
  cursor?: string | undefined;
}): SignalList | null {
  const after = args.cursor === undefined ? null : decodeCursor(args.cursor);
  if (args.cursor !== undefined && !after) return null;
  const where = ['s.project_id = @projectId', 's.is_current = 1'];
  if (args.source) where.push('s.source = @source');
  if (args.held !== undefined) {
    where.push(`s.held_reason IS ${args.held ? 'NOT ' : ''}NULL`);
  }
  const params = { projectId: args.projectId, ...(args.source && { source: args.source }) };
  const total = getDb()
    .prepare(`SELECT COUNT(*) FROM signal_cards s WHERE ${where.join(' AND ')}`)
    .pluck()
    .get(params) as number;
  if (after) where.push('(s.last_seen_at, s.id) < (@at, @afterId)');
  const rows = getDb()
    .prepare(
      `${VIEW} WHERE ${where.join(' AND ')} ORDER BY s.last_seen_at DESC, s.id DESC LIMIT @limit`,
    )
    .all({
      ...params,
      ...(after && { at: after[0], afterId: after[1] }),
      limit: args.limit + 1,
    }) as SignalView[];
  const page = rows.slice(0, args.limit);
  return {
    signals: page.map(signalListItem),
    nextCursor: rows.length > args.limit ? encodeCursor(page.at(-1)!) : null,
    total,
  };
}
