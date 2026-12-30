/**
 * Model spend of a project or an epic, read from the spend ledger
 * (`spend-ledger.ts`, which documents how a run is tied to an epic).
 *
 * Every figure comes in three parts. `priced` is what the engines reported,
 * `estimated` is tokens times list price, and `unpriced` counts runs whose cost
 * is unknown. `total_usd` covers the first two, so it is a lower bound whenever
 * `complete` is false. Subscription logins are valued at API list prices.
 *
 * Read-only: nothing here limits or gates anything.
 */
import type Database from 'better-sqlite3';

type Db = Database.Database;

/** UTC times as SQLite stores them (`YYYY-MM-DD HH:MM:SS`). A missing end is open. */
export interface SpendWindow {
  /** Included. */
  from?: string;
  /** Excluded. */
  to?: string;
}

export interface SpendTokens {
  /** Excludes cached input, except for unpriced runs whose engine did not tell them apart. */
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
}

export interface SpendAmounts {
  /** Priced plus estimated. */
  total_usd: number;
  /** False when some runs have no known cost, so `total_usd` is too low. */
  complete: boolean;
  priced: { turns: number; usd: number };
  estimated: { turns: number; usd: number } & SpendTokens;
  unpriced: {
    turns: number;
    /** Of those, runs that did not report tokens either. */
    turns_without_tokens: number;
  } & SpendTokens;
}

export interface ProjectSpend {
  totals: SpendAmounts;
  /** `epic_id` null: work outside any epic. `name` null: no epic, or it was deleted. */
  by_epic: Array<{ epic_id: string | null; name: string | null } & SpendAmounts>;
  by_agent: Array<{ agent_id: string } & SpendAmounts>;
  /** UTC days with spend, oldest first. */
  by_day: Array<{ day: string } & SpendAmounts>;
}

interface SpendGroupRow {
  epic_id: string | null;
  agent_id: string;
  day: string;
  priced_turns: number;
  priced_usd: number;
  estimated_turns: number;
  estimated_usd: number;
  e_input: number;
  e_cached: number;
  e_write: number;
  e_output: number;
  unpriced_turns: number;
  no_token_turns: number;
  u_input: number;
  u_cached: number;
  u_write: number;
  u_output: number;
}

const PRICED = 'cost_usd IS NOT NULL';
const ESTIMATED = 'cost_usd IS NULL AND estimated_usd IS NOT NULL';
const UNPRICED = 'cost_usd IS NULL AND estimated_usd IS NULL';

const sumWhere = (condition: string, value: string, as: string) =>
  `COALESCE(SUM(CASE WHEN ${condition} THEN ${value} END), 0) AS ${as}`;

const tokenSums = (condition: string, prefix: string) =>
  [
    sumWhere(condition, 'input_tokens', `${prefix}_input`),
    sumWhere(condition, 'cached_input_tokens', `${prefix}_cached`),
    sumWhere(condition, 'cache_write_tokens', `${prefix}_write`),
    sumWhere(condition, 'output_tokens', `${prefix}_output`),
  ].join(', ');

/** Exported so a test can hold its query plan to the index. */
export function spendQuery(
  scope: 'project_id' | 'epic_id',
  id: string,
  window: SpendWindow,
): { sql: string; params: string[] } {
  const where = [`${scope} = ?`];
  const params = [id];
  if (window.from) {
    where.push('recorded_at >= ?');
    params.push(window.from);
  }
  if (window.to) {
    where.push('recorded_at < ?');
    params.push(window.to);
  }
  return {
    sql: `
      SELECT epic_id, agent_id, substr(recorded_at, 1, 10) AS day,
             ${sumWhere(PRICED, '1', 'priced_turns')},
             ${sumWhere(PRICED, 'cost_usd', 'priced_usd')},
             ${sumWhere(ESTIMATED, '1', 'estimated_turns')},
             ${sumWhere(ESTIMATED, 'estimated_usd', 'estimated_usd')},
             ${tokenSums(ESTIMATED, 'e')},
             ${sumWhere(UNPRICED, '1', 'unpriced_turns')},
             ${sumWhere(`${UNPRICED} AND output_tokens IS NULL`, '1', 'no_token_turns')},
             ${tokenSums(UNPRICED, 'u')}
        FROM model_spend_turns
       WHERE ${where.join(' AND ')}
       GROUP BY epic_id, agent_id, day`,
    params,
  };
}

function noSpend(): SpendAmounts {
  const tokens = () => ({
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
  });
  return {
    total_usd: 0,
    complete: true,
    priced: { turns: 0, usd: 0 },
    estimated: { turns: 0, usd: 0, ...tokens() },
    unpriced: { turns: 0, turns_without_tokens: 0, ...tokens() },
  };
}

function add(sum: SpendAmounts, row: SpendGroupRow): void {
  sum.total_usd += row.priced_usd + row.estimated_usd;
  sum.priced.turns += row.priced_turns;
  sum.priced.usd += row.priced_usd;
  sum.estimated.turns += row.estimated_turns;
  sum.estimated.usd += row.estimated_usd;
  sum.estimated.input_tokens += row.e_input;
  sum.estimated.cached_input_tokens += row.e_cached;
  sum.estimated.cache_write_tokens += row.e_write;
  sum.estimated.output_tokens += row.e_output;
  sum.unpriced.turns += row.unpriced_turns;
  sum.unpriced.turns_without_tokens += row.no_token_turns;
  sum.unpriced.input_tokens += row.u_input;
  sum.unpriced.cached_input_tokens += row.u_cached;
  sum.unpriced.cache_write_tokens += row.u_write;
  sum.unpriced.output_tokens += row.u_output;
  sum.complete = sum.unpriced.turns === 0;
}

function readGroups(
  db: Db,
  scope: 'project_id' | 'epic_id',
  id: string,
  window: SpendWindow,
): SpendGroupRow[] {
  const { sql, params } = spendQuery(scope, id, window);
  return db.prepare(sql).all(...params) as SpendGroupRow[];
}

function rollUp<K extends string | null>(
  rows: SpendGroupRow[],
  keyOf: (row: SpendGroupRow) => K,
): Array<[K, SpendAmounts]> {
  const groups = new Map<K, SpendAmounts>();
  for (const row of rows) {
    const key = keyOf(row);
    let sum = groups.get(key);
    if (!sum) groups.set(key, (sum = noSpend()));
    add(sum, row);
  }
  return [...groups];
}

const largestFirst = (a: SpendAmounts, b: SpendAmounts) =>
  b.total_usd - a.total_usd || b.unpriced.turns - a.unpriced.turns;

export function projectSpend(db: Db, projectId: string, window: SpendWindow = {}): ProjectSpend {
  const rows = readGroups(db, 'project_id', projectId, window);
  const totals = noSpend();
  for (const row of rows) add(totals, row);
  const epicName = db.prepare('SELECT name FROM kanban_epics WHERE id = ?').pluck();
  return {
    totals,
    by_epic: rollUp(rows, (r) => r.epic_id)
      .map(([epic_id, spend]) => ({
        epic_id,
        name: epic_id ? ((epicName.get(epic_id) as string | undefined) ?? null) : null,
        ...spend,
      }))
      .sort(largestFirst),
    by_agent: rollUp(rows, (r) => r.agent_id)
      .map(([agent_id, spend]) => ({ agent_id, ...spend }))
      .sort(largestFirst),
    by_day: rollUp(rows, (r) => r.day)
      .map(([day, spend]) => ({ day, ...spend }))
      .sort((a, b) => a.day.localeCompare(b.day)),
  };
}

/** An epic's spend: its manager session plus every worker session, deleted ones too. */
export function epicSpend(db: Db, epicId: string, window: SpendWindow = {}): SpendAmounts {
  const totals = noSpend();
  for (const row of readGroups(db, 'epic_id', epicId, window)) add(totals, row);
  return totals;
}

const sqlTime = (at: Date) => at.toISOString().slice(0, 19).replace('T', ' ');

/** The current UTC day or calendar month. */
export function currentSpendWindow(period: 'today' | 'month', now = new Date()): SpendWindow {
  const day = sqlTime(now).slice(0, 10);
  return { from: `${period === 'today' ? day : `${day.slice(0, 7)}-01`} 00:00:00` };
}

const DAY_MS = 86_400_000;

/**
 * Reads `from` / `to`: a UTC day (`to` includes that whole day) or an ISO time
 * with an offset (`to` is excluded). Null when either is malformed or they are
 * the wrong way round.
 */
export function parseSpendWindow(from: unknown, to: unknown): SpendWindow | null {
  const read = (value: unknown, end: boolean): string | null | undefined => {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string') return null;
    const isDay = /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (!isDay && !/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
    const at = Date.parse(value);
    if (Number.isNaN(at)) return null;
    // Date.parse rolls 30 February over to March.
    if (isDay && new Date(at).toISOString().slice(0, 10) !== value) return null;
    return sqlTime(new Date(isDay && end ? at + DAY_MS : at));
  };
  const start = read(from, false);
  const end = read(to, true);
  if (start === null || end === null) return null;
  if (start && end && start >= end) return null;
  return { ...(start ? { from: start } : {}), ...(end ? { to: end } : {}) };
}
