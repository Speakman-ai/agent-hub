/** Rows of `escaped_defects` (`signal-cards-schema.ts`) and how clients see them. */
import type Database from 'better-sqlite3';
import { getDb } from '../db.js';
import { createOwnerNameResolver } from '../session-ownership.js';
import {
  ESCAPED_DEFECT_CONFIDENCES,
  type CardEscapedDefects,
  type EscapedDefectConfidence,
  type EscapedDefectKind,
  type EscapedDefectLink,
  type EscapedDefectMatch,
  type EscapedDefectPage,
  type EscapedDefectState,
} from '../../shared/utils/escapedDefects.js';

export interface EscapedDefectRow {
  id: string;
  project_id: string;
  defect_kind: EscapedDefectKind;
  defect_id: string;
  defect_card_id: string | null;
  defect_title: string;
  defect_seen_at: number;
  evidence: string;
  cause_card_id: string;
  cause_pr_url: string | null;
  cause_run_id: string | null;
  cause_session_id: string | null;
  cause_agent_id: string | null;
  cause_merged_at: number | null;
  cause_files: string | null;
  cause_features: string;
  matched_by: EscapedDefectMatch;
  confidence: EscapedDefectConfidence;
  state: EscapedDefectState;
  decided_by_user_id: string | null;
  decided_at: number | null;
  proposed_case: string | null;
  proposed_as: 'case' | 'pending' | 'dismissed' | 'comment' | null;
  created_at: number;
}

interface EscapedDefectView extends EscapedDefectRow {
  defect_card_title: string | null;
  defect_card_short_id: number | null;
  cause_card_title: string | null;
  cause_card_short_id: number | null;
}

const VIEW = `
  SELECT e.*, d.title AS defect_card_title, d.short_id AS defect_card_short_id,
         c.title AS cause_card_title, c.short_id AS cause_card_short_id
    FROM escaped_defects e
    LEFT JOIN kanban_cards d ON d.id = e.defect_card_id
    LEFT JOIN kanban_cards c ON c.id = e.cause_card_id`;

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));

function toLink(row: EscapedDefectView, nameOf: (id: string | null) => string | null) {
  return {
    id: row.id,
    projectId: row.project_id,
    defect: {
      kind: row.defect_kind,
      id: row.defect_id,
      title: row.defect_title,
      firstSeenAt: iso(row.defect_seen_at),
      cardId: row.defect_card_title === null ? null : row.defect_card_id,
      cardTitle: row.defect_card_title,
      cardShortId: row.defect_card_short_id,
    },
    cause: {
      cardId: row.cause_card_id,
      cardTitle: row.cause_card_title,
      cardShortId: row.cause_card_short_id,
      prUrl: row.cause_pr_url,
      finalizeRunId: row.cause_run_id,
      sessionId: row.cause_session_id,
      agentId: row.cause_agent_id,
      mergedAt: isoOrNull(row.cause_merged_at),
    },
    matchedBy: row.matched_by,
    confidence: row.confidence,
    state: row.state,
    decidedByName: nameOf(row.decided_by_user_id),
    decidedAt: isoOrNull(row.decided_at),
    createdAt: iso(row.created_at),
  } satisfies EscapedDefectLink;
}

const toLinks = (rows: EscapedDefectView[]): EscapedDefectLink[] => {
  const nameOf = createOwnerNameResolver();
  return rows.map((row) => toLink(row, nameOf));
};

export function insertLink(db: Database.Database, row: EscapedDefectRow): void {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO escaped_defects (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`,
  ).run(row);
}

/** Writes the given columns of one row. Names come from the code, never from input. */
export function updateLink(
  db: Database.Database,
  id: string,
  change: Partial<Omit<EscapedDefectRow, 'id'>>,
): void {
  db.prepare(
    `UPDATE escaped_defects SET ${Object.keys(change)
      .map((c) => `${c} = @${c}`)
      .join(', ')} WHERE id = @id`,
  ).run({ ...change, id });
}

export function linkRow(db: Database.Database, id: string): EscapedDefectRow | null {
  return (
    (db.prepare('SELECT * FROM escaped_defects WHERE id = ?').get(id) as
      | EscapedDefectRow
      | undefined) ?? null
  );
}

export function linksOfDefect(
  db: Database.Database,
  defect: { projectId: string; kind: EscapedDefectKind; id: string },
): EscapedDefectRow[] {
  return db
    .prepare(
      `SELECT * FROM escaped_defects
        WHERE project_id = ? AND defect_kind = ? AND defect_id = ? ORDER BY rowid`,
    )
    .all(defect.projectId, defect.kind, defect.id) as EscapedDefectRow[];
}

export function getLink(db: Database.Database, id: string): EscapedDefectLink {
  return toLinks([db.prepare(`${VIEW} WHERE e.id = ?`).get(id) as EscapedDefectView])[0]!;
}

export interface EscapedDefectFilter {
  projectId: string;
  /** When the defect was first seen, both ends included. Epoch milliseconds. */
  since?: number;
  until?: number;
  /** At least this sure. A link a person confirmed always counts. */
  minConfidence?: EscapedDefectConfidence;
  /** The agent that built the cause card. */
  agentId?: string;
  includeRemoved?: boolean;
}

function filterSql(filter: EscapedDefectFilter): {
  where: string;
  params: Record<string, unknown>;
} {
  const { projectId, since, until, minConfidence, agentId } = filter;
  const where = ['e.project_id = @projectId'];
  const params: Record<string, unknown> = { projectId };
  if (!filter.includeRemoved) where.push(`e.state <> 'removed'`);
  if (since !== undefined) {
    where.push('e.defect_seen_at >= @since');
    params.since = since;
  }
  if (until !== undefined) {
    where.push('e.defect_seen_at <= @until');
    params.until = until;
  }
  if (agentId !== undefined) {
    where.push('e.cause_agent_id = @agentId');
    params.agentId = agentId;
  }
  if (minConfidence) {
    where.push(
      `(e.state = 'confirmed' OR e.confidence IN (SELECT value FROM json_each(@confidences)))`,
    );
    const rank = ESCAPED_DEFECT_CONFIDENCES.indexOf(minConfidence);
    params.confidences = JSON.stringify(ESCAPED_DEFECT_CONFIDENCES.slice(0, rank + 1));
  }
  return { where: where.join(' AND '), params };
}

/** Every link that fits, the defect seen last first. */
export function listEscapedDefects(filter: EscapedDefectFilter): EscapedDefectLink[] {
  const { where, params } = filterSql(filter);
  return toLinks(
    getDb()
      .prepare(`${VIEW} WHERE ${where} ORDER BY e.defect_seen_at DESC, e.id DESC`)
      .all(params) as EscapedDefectView[],
  );
}

/** `<seen at>_<id>` of the last link of a page. */
function parseCursor(cursor: string): { at: number; afterId: string } | null {
  const match = /^(-?\d+)_(.+)$/.exec(cursor);
  return match ? { at: Number(match[1]), afterId: match[2]! } : null;
}

/** The same, one page at a time. Null when the cursor is not one of ours. */
export function pageEscapedDefects(
  filter: EscapedDefectFilter,
  page: { limit: number; cursor?: string | undefined },
): EscapedDefectPage | null {
  const after = page.cursor === undefined ? null : parseCursor(page.cursor);
  if (page.cursor !== undefined && !after) return null;
  const { where, params } = filterSql(filter);
  const rows = getDb()
    .prepare(
      `${VIEW} WHERE ${where} ${after ? 'AND (e.defect_seen_at, e.id) < (@at, @afterId)' : ''}
        ORDER BY e.defect_seen_at DESC, e.id DESC LIMIT @limit`,
    )
    .all({ ...params, ...after, limit: page.limit + 1 }) as EscapedDefectView[];
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return {
    links: toLinks(shown),
    nextCursor: rows.length > page.limit && last ? `${last.defect_seen_at}_${last.id}` : null,
  };
}

/** The links of one card, removed ones last, else the surest first. */
export function cardEscapedDefects(projectId: string, cardId: string): CardEscapedDefects {
  const rank = ESCAPED_DEFECT_CONFIDENCES.map((c, i) => `WHEN '${c}' THEN ${i}`).join(' ');
  const read = (column: 'defect_card_id' | 'cause_card_id') =>
    toLinks(
      getDb()
        .prepare(
          `${VIEW} WHERE e.project_id = ? AND e.${column} = ?
            ORDER BY e.state = 'removed', e.state <> 'confirmed',
                     CASE e.confidence ${rank} END, e.defect_seen_at DESC, e.rowid`,
        )
        .all(projectId, cardId) as EscapedDefectView[],
    );
  const pending = getDb()
    .prepare(
      `SELECT id, proposed_case FROM escaped_defects
        WHERE project_id = ? AND defect_card_id = ? AND proposed_as = 'pending' LIMIT 1`,
    )
    .get(projectId, cardId) as { id: string; proposed_case: string } | undefined;
  let proposedCase: CardEscapedDefects['proposedCase'] = null;
  if (pending) {
    const { title, steps, expected } = JSON.parse(pending.proposed_case) as Record<string, string>;
    proposedCase = { linkId: pending.id, title: title!, steps: steps!, expected: expected! };
  }
  return {
    suspectedCauses: read('defect_card_id'),
    escapedDefects: read('cause_card_id'),
    proposedCase,
  };
}
