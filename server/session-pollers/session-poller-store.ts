/**
 * Session pollers: a user-confirmed recurring check that wakes one session
 * every `interval_minutes` until `ends_at`, or until stopped when
 * `duration_minutes` is 0. Throwaway by design, so the
 * schedule lives on the session rather than in the project's cron jobs.
 *
 * Timestamps are ISO-8601 strings written here (not `datetime('now')`) so the
 * scheduler can compare them lexically against `new Date().toISOString()`.
 */
import type { Database } from 'better-sqlite3';
import { randomUUID } from 'crypto';
import {
  POLLER_UNBOUNDED_DURATION,
  type SessionPoller,
  type SessionPollerMachine,
  type SessionPollerStatus,
} from '../../shared/utils/sessionPoller.js';

/**
 * `ends_at` stored for a poller that runs until stopped. The column is NOT
 * NULL, and a far-future value keeps lexical "has it ended" comparisons
 * correct; the API reports it as `endsAt: null`.
 */
export const UNBOUNDED_ENDS_AT = '9999-12-31T23:59:59.999Z';

export const SESSION_POLLERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_pollers (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  poller_id TEXT NOT NULL,
  task TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL,
  notify_each_run INTEGER NOT NULL DEFAULT 0,
  notify_on_complete INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  run_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  next_run_at TEXT,
  last_run_at TEXT,
  finished_at TEXT,
  created_by TEXT,
  skipped_runs INTEGER NOT NULL DEFAULT 0,
  last_skipped_at TEXT,
  last_skip_reason TEXT,
  skip_notice TEXT,
  blocked_runs INTEGER NOT NULL DEFAULT 0,
  last_blocked_reason TEXT,
  paused_at TEXT,
  UNIQUE(session_id, poller_id)
);
CREATE INDEX IF NOT EXISTS idx_session_pollers_status ON session_pollers(status);
`;

interface SessionPollerRow {
  id: string;
  session_id: string;
  poller_id: string;
  task: string;
  interval_minutes: number;
  duration_minutes: number;
  notify_each_run: number;
  notify_on_complete: number;
  status: SessionPollerStatus;
  run_count: number;
  started_at: string;
  ends_at: string;
  next_run_at: string | null;
  last_run_at: string | null;
  finished_at: string | null;
  created_by: string | null;
  skipped_runs: number;
  last_skipped_at: string | null;
  last_skip_reason: string | null;
  skip_notice: string | null;
  blocked_runs: number;
  last_blocked_reason: string | null;
  paused_at: string | null;
}

/** Columns added after the table first shipped, with their definitions. */
const ADDED_COLUMNS: ReadonlyArray<[string, string]> = [
  ['created_by', 'TEXT'],
  ['skipped_runs', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_skipped_at', 'TEXT'],
  ['last_skip_reason', 'TEXT'],
  ['skip_notice', 'TEXT'],
  ['blocked_runs', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_blocked_reason', 'TEXT'],
  ['paused_at', 'TEXT'],
];

/**
 * Add missing columns to a table an older server created. When the skip
 * columns arrive, pollers with no recorded creator are attributed to the
 * session owner once: they were started on sessions the owner held, and the
 * desktop turn policy refuses a poller turn whose creator is unknown.
 */
export function migrateSessionPollers(db: Database): void {
  const have = new Set(
    (db.prepare(`PRAGMA table_info(session_pollers)`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  const addingSkips = !have.has('skipped_runs');
  for (const [name, def] of ADDED_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE session_pollers ADD COLUMN ${name} ${def}`);
  }
  if (!addingSkips) return;
  const hasSessions = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`)
    .get();
  if (!hasSessions) return;
  db.exec(
    `UPDATE session_pollers SET created_by = (
       SELECT owner_user_id FROM sessions WHERE sessions.id = session_pollers.session_id
     ) WHERE created_by IS NULL`,
  );
}

function toPoller(row: SessionPollerRow): SessionPoller {
  return {
    id: row.id,
    sessionId: row.session_id,
    pollerId: row.poller_id,
    task: row.task,
    intervalMinutes: row.interval_minutes,
    durationMinutes: row.duration_minutes,
    notifyEachRun: row.notify_each_run === 1,
    notifyOnComplete: row.notify_on_complete === 1,
    status: row.status,
    runCount: row.run_count,
    startedAt: row.started_at,
    endsAt: row.duration_minutes === POLLER_UNBOUNDED_DURATION ? null : row.ends_at,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    finishedAt: row.finished_at,
    skippedRuns: row.skipped_runs ?? 0,
    lastSkippedAt: row.last_skipped_at ?? null,
    lastSkipReason: row.last_skip_reason ?? null,
    blockedRuns: row.blocked_runs ?? 0,
    lastBlockedReason: row.last_blocked_reason ?? null,
    pausedAt: row.paused_at ?? null,
  };
}

/** The machine a session's runs go to, or null for sessions the Hub runs. */
export type PollerMachineLookup = (sessionId: string) => SessionPollerMachine | null;

export interface RecordSkipResult {
  poller: SessionPoller;
  /** True when this is the first skip for `code` since the last run or a different reason. */
  newReason: boolean;
}

export interface CreateSessionPollerInput {
  sessionId: string;
  pollerId: string;
  task: string;
  intervalMinutes: number;
  durationMinutes: number;
  notifyEachRun: boolean;
  notifyOnComplete: boolean;
  createdBy?: string | null;
  now?: Date;
}

export class SessionPollerStore {
  private machineOf: PollerMachineLookup = () => null;

  constructor(private readonly db: Database) {
    db.exec(SESSION_POLLERS_SCHEMA);
    migrateSessionPollers(db);
  }

  /** Set at boot: adds `machine` to every poller read from a desktop-run session. */
  setMachineLookup(fn: PollerMachineLookup): void {
    this.machineOf = fn;
  }

  private toPoller(row: SessionPollerRow): SessionPoller {
    const poller = toPoller(row);
    let machine: SessionPollerMachine | null = null;
    try {
      machine = this.machineOf(row.session_id);
    } catch {
      machine = null;
    }
    return machine ? { ...poller, machine } : poller;
  }

  /**
   * Start a poller. The card's `pollerId` makes this idempotent: a second
   * click, or a reload that re-submits, returns the existing row.
   */
  create(input: CreateSessionPollerInput): { poller: SessionPoller; created: boolean } {
    const existing = this.getByPollerId(input.sessionId, input.pollerId);
    if (existing) return { poller: existing, created: false };
    const now = input.now ?? new Date();
    const startedAt = now.toISOString();
    const endsAt =
      input.durationMinutes === POLLER_UNBOUNDED_DURATION
        ? UNBOUNDED_ENDS_AT
        : new Date(now.getTime() + input.durationMinutes * 60_000).toISOString();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO session_pollers (id, session_id, poller_id, task, interval_minutes,
           duration_minutes, notify_each_run, notify_on_complete, status, run_count,
           started_at, ends_at, next_run_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.pollerId,
        input.task,
        input.intervalMinutes,
        input.durationMinutes,
        input.notifyEachRun ? 1 : 0,
        input.notifyOnComplete ? 1 : 0,
        startedAt,
        endsAt,
        // The first check runs right away; waiting a full interval to learn
        // the poller works defeats the point of a quick throwaway test.
        startedAt,
        input.createdBy ?? null,
      );
    return { poller: this.get(id)!, created: true };
  }

  get(id: string): SessionPoller | null {
    const row = this.db.prepare(`SELECT * FROM session_pollers WHERE id = ?`).get(id) as
      | SessionPollerRow
      | undefined;
    return row ? this.toPoller(row) : null;
  }

  /** Who started the poller; null for rows written before this was recorded. */
  createdBy(id: string): string | null {
    const row = this.db.prepare(`SELECT created_by FROM session_pollers WHERE id = ?`).get(id) as
      | { created_by: string | null }
      | undefined;
    return row?.created_by ?? null;
  }

  getByPollerId(sessionId: string, pollerId: string): SessionPoller | null {
    const row = this.db
      .prepare(`SELECT * FROM session_pollers WHERE session_id = ? AND poller_id = ?`)
      .get(sessionId, pollerId) as SessionPollerRow | undefined;
    return row ? this.toPoller(row) : null;
  }

  listForSession(sessionId: string): SessionPoller[] {
    return (
      this.db
        .prepare(`SELECT * FROM session_pollers WHERE session_id = ? ORDER BY started_at ASC`)
        .all(sessionId) as SessionPollerRow[]
    ).map((r) => this.toPoller(r));
  }

  listActiveForSession(sessionId: string): SessionPoller[] {
    return (
      this.db
        .prepare(`SELECT * FROM session_pollers WHERE session_id = ? AND status = 'active'`)
        .all(sessionId) as SessionPollerRow[]
    ).map((r) => this.toPoller(r));
  }

  listActive(): SessionPoller[] {
    return (
      this.db
        .prepare(`SELECT * FROM session_pollers WHERE status = 'active' ORDER BY started_at ASC`)
        .all() as SessionPollerRow[]
    ).map((r) => this.toPoller(r));
  }

  /**
   * Record a run and schedule the next one on the original cadence. Slots
   * missed while the session was busy are skipped rather than replayed back
   * to back.
   */
  recordRun(id: string, now: Date = new Date()): SessionPoller | null {
    const poller = this.get(id);
    if (!poller || poller.status !== 'active') return null;
    this.db
      .prepare(
        `UPDATE session_pollers SET run_count = run_count + 1, last_run_at = ?, next_run_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(now.toISOString(), nextRunAfter(poller, now), id);
    return this.get(id);
  }

  /**
   * Record a run that fell due but could not go to the session's machine.
   * It counts as a run and moves the schedule on, so the window ends when it
   * would have and the check is never delivered late. `code` groups repeats
   * of the same reason so callers can say it once.
   */
  recordSkip(
    id: string,
    reason: string,
    code: string,
    now: Date = new Date(),
  ): RecordSkipResult | null {
    const row = this.db.prepare(`SELECT * FROM session_pollers WHERE id = ?`).get(id) as
      | SessionPollerRow
      | undefined;
    if (!row || row.status !== 'active') return null;
    const poller = toPoller(row);
    this.db
      .prepare(
        `UPDATE session_pollers SET run_count = run_count + 1, skipped_runs = skipped_runs + 1,
           last_skipped_at = ?, last_skip_reason = ?, skip_notice = ?, next_run_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(now.toISOString(), reason, code, nextRunAfter(poller, now), id);
    const updated = this.get(id);
    return updated ? { poller: updated, newReason: row.skip_notice !== code } : null;
  }

  /**
   * End a streak of skips: the run reached the machine. Kept apart from
   * `recordRun` because a counted run can still turn out undelivered.
   */
  clearSkipNotice(id: string): void {
    this.db.prepare(`UPDATE session_pollers SET skip_notice = NULL WHERE id = ?`).run(id);
  }

  /**
   * Turn a run already counted by `recordRun` into a skip: the turn never
   * reached the machine. `run_count` and the schedule stay as they are.
   */
  markRunSkipped(
    id: string,
    reason: string,
    code: string,
    now: Date = new Date(),
  ): RecordSkipResult | null {
    const row = this.db.prepare(`SELECT skip_notice FROM session_pollers WHERE id = ?`).get(id) as
      | { skip_notice: string | null }
      | undefined;
    if (!row) return null;
    this.db
      .prepare(
        `UPDATE session_pollers SET skipped_runs = skipped_runs + 1, last_skipped_at = ?,
           last_skip_reason = ?, skip_notice = ?
         WHERE id = ?`,
      )
      .run(now.toISOString(), reason, code, id);
    const updated = this.get(id);
    return updated ? { poller: updated, newReason: row.skip_notice !== code } : null;
  }

  /**
   * Count a run that reported its task can't be done. Returns the updated
   * poller; `blockedRuns` is the streak so far.
   */
  recordBlocked(id: string, reason: string): SessionPoller | null {
    const result = this.db
      .prepare(
        `UPDATE session_pollers SET blocked_runs = blocked_runs + 1, last_blocked_reason = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(reason, id);
    return result.changes > 0 ? this.get(id) : null;
  }

  /** A run did its job: end any streak of blocked runs. */
  clearBlocked(id: string): void {
    this.db
      .prepare(`UPDATE session_pollers SET blocked_runs = 0 WHERE id = ? AND blocked_runs != 0`)
      .run(id);
  }

  /** Stop scheduling runs until the user resumes. Returns null when it was not active. */
  pause(id: string, reason: string, now: Date = new Date()): SessionPoller | null {
    const result = this.db
      .prepare(
        `UPDATE session_pollers SET status = 'paused', paused_at = ?, next_run_at = NULL,
           last_blocked_reason = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(now.toISOString(), reason, id);
    return result.changes > 0 ? this.get(id) : null;
  }

  /**
   * Resume a paused poller with a fresh blocked count. The next run is due
   * now: the user just fixed the cause and wants to know it worked. Time
   * spent paused does not use up the window: a bounded poller's end moves
   * out by however long it was paused, so a resume after the original end
   * still runs the rest of it. Returns null when it was not paused.
   */
  resume(id: string, now: Date = new Date()): SessionPoller | null {
    const row = this.db
      .prepare(`SELECT * FROM session_pollers WHERE id = ? AND status = 'paused'`)
      .get(id) as SessionPollerRow | undefined;
    if (!row) return null;
    const result = this.db
      .prepare(
        `UPDATE session_pollers SET status = 'active', paused_at = NULL, blocked_runs = 0,
           next_run_at = ?, ends_at = ?
         WHERE id = ? AND status = 'paused'`,
      )
      .run(now.toISOString(), resumedEndsAt(row, now), id);
    return result.changes > 0 ? this.get(id) : null;
  }

  /** Move an active or paused poller to a final state. Returns null when it had already finished. */
  finish(
    id: string,
    status: Exclude<SessionPollerStatus, 'active' | 'paused'>,
    now: Date = new Date(),
  ): SessionPoller | null {
    const result = this.db
      .prepare(
        `UPDATE session_pollers SET status = ?, finished_at = ?, next_run_at = NULL
         WHERE id = ? AND status IN ('active', 'paused')`,
      )
      .run(status, now.toISOString(), id);
    return result.changes > 0 ? this.get(id) : null;
  }

  cancelForSession(sessionId: string, now: Date = new Date()): number {
    return this.db
      .prepare(
        `UPDATE session_pollers SET status = 'cancelled', finished_at = ?, next_run_at = NULL
         WHERE session_id = ? AND status IN ('active', 'paused')`,
      )
      .run(now.toISOString(), sessionId).changes;
  }
}

/**
 * `ends_at` for a poller resumed at `now`: the window left when it paused,
 * counted from `now`, and at least one interval so the resume's own check
 * is not cut off.
 */
function resumedEndsAt(row: SessionPollerRow, now: Date): string {
  if (row.duration_minutes === POLLER_UNBOUNDED_DURATION) return row.ends_at;
  const pausedAt = Date.parse(row.paused_at ?? '');
  const endsAt = Date.parse(row.ends_at);
  const left =
    Number.isFinite(pausedAt) && Number.isFinite(endsAt) ? Math.max(0, endsAt - pausedAt) : 0;
  const atLeast = row.interval_minutes * 60_000;
  return new Date(now.getTime() + Math.max(left, atLeast)).toISOString();
}

/** The next slot on the poller's original cadence after `now`. */
function nextRunAfter(poller: SessionPoller, now: Date): string {
  const intervalMs = poller.intervalMinutes * 60_000;
  let next = Date.parse(poller.nextRunAt ?? poller.startedAt);
  if (!Number.isFinite(next)) next = now.getTime();
  while (next <= now.getTime()) next += intervalMs;
  return new Date(next).toISOString();
}
