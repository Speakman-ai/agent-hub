/**
 * What each CLI run cost, one row per run in `model_spend_turns`.
 *
 * Deleting a session cascades to its messages, and the daily purge then sweeps
 * the orphaned `session_events`, so the result events cannot be the record of
 * past spend. The ledger is written as the result arrives, carries its own
 * project, epic, session and agent, and has no foreign keys.
 *
 * Runs outside a session's turns (one-shot prompts, turn summaries, Slack
 * replies, Design Studio turns) are recorded by `project-run-spend.ts` when they
 * are made for a project. A model call that belongs to no project is not in the
 * ledger. In place of a session those rows carry an id no session has, so they
 * never join an epic.
 *
 * Epic rule: a run belongs to the epic its session was working for when it ran.
 * Moving a worker's card to another epic later leaves past spend where it was
 * and sends only later runs to the new epic; a run in progress stays with the
 * epic it started under. Runs from before the session had any epic (planning,
 * before the epic existed) join the first epic it gets, as soon as it gets it:
 * `SPEND_EPIC_TRIGGERS` does that for finished runs, on every write that ties a
 * session to an epic, and the recorder for a run still in progress.
 */
import type Database from 'better-sqlite3';
import { estimateCostUsd } from './model-prices.js';
import type { StreamEvent } from './types.js';

type Db = Database.Database;

export const SPEND_LEDGER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS model_spend_turns (
    turn_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    epic_id TEXT,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    -- What the engine reported. NULL: it reported none.
    cost_usd REAL,
    -- Tokens times list price, only when cost_usd is NULL.
    estimated_usd REAL,
    -- Excludes cached input when cached_input_tokens is known, else includes it.
    input_tokens INTEGER,
    cached_input_tokens INTEGER,
    cache_write_tokens INTEGER,
    output_tokens INTEGER,
    -- Codex reports a thread's running totals; the next run subtracts these.
    thread_id TEXT,
    thread_totals TEXT,
    recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_model_spend_project
    ON model_spend_turns(project_id, recorded_at);
  CREATE INDEX IF NOT EXISTS idx_model_spend_epic
    ON model_spend_turns(epic_id, recorded_at) WHERE epic_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_model_spend_session
    ON model_spend_turns(session_id);
  CREATE TABLE IF NOT EXISTS model_spend_backfill (done_at TEXT NOT NULL);
`;

/** The epic a session is working for now: as its manager, its worker, or its planner. */
const epicOfSessionSql = (sessionId: string) => `COALESCE(
  (SELECT id FROM kanban_epics WHERE manager_session_id = ${sessionId}
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT c.epic_id FROM sessions s JOIN kanban_cards c ON c.id = s.worker_card_id
    WHERE s.id = ${sessionId}),
  (SELECT epic_id FROM kanban_cards WHERE session_id = ${sessionId} AND epic_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1),
  (SELECT linked_epic_id FROM sessions WHERE id = ${sessionId})
)`;

/**
 * Only sessions without any epic spend: a later epic does not reach back.
 * `sessionIds` selects one column named `id`. UPDATE FROM reads its source in
 * full before it writes. With the condition on the updated rows instead, some
 * SQLite versions (3.40) see the first filled row and skip the session's rest.
 */
const joinFirstEpicSql = (sessionIds: string) => `
  UPDATE model_spend_turns
     SET epic_id = joining.epic_id
    FROM (SELECT ids.id, ${epicOfSessionSql('ids.id')} AS epic_id
            FROM (${sessionIds}) ids
           WHERE NOT EXISTS (SELECT 1 FROM model_spend_turns t
                              WHERE t.session_id = ids.id AND t.epic_id IS NOT NULL)) joining
   WHERE model_spend_turns.session_id = joining.id AND model_spend_turns.epic_id IS NULL;`;

/** Needs the columns that tie sessions, cards and epics together, so runs after they exist. */
export const SPEND_EPIC_TRIGGERS = `
  DROP TRIGGER IF EXISTS trg_model_spend_session_epic_au;
  CREATE TRIGGER trg_model_spend_session_epic_au
  AFTER UPDATE OF linked_epic_id, worker_card_id ON sessions
  WHEN NEW.linked_epic_id IS NOT NULL OR NEW.worker_card_id IS NOT NULL
  BEGIN ${joinFirstEpicSql('SELECT NEW.id AS id')} END;

  DROP TRIGGER IF EXISTS trg_model_spend_epic_manager_ai;
  CREATE TRIGGER trg_model_spend_epic_manager_ai
  AFTER INSERT ON kanban_epics WHEN NEW.manager_session_id IS NOT NULL
  BEGIN ${joinFirstEpicSql('SELECT NEW.manager_session_id AS id')} END;

  DROP TRIGGER IF EXISTS trg_model_spend_epic_manager_au;
  CREATE TRIGGER trg_model_spend_epic_manager_au
  AFTER UPDATE OF manager_session_id ON kanban_epics WHEN NEW.manager_session_id IS NOT NULL
  BEGIN ${joinFirstEpicSql('SELECT NEW.manager_session_id AS id')} END;

  DROP TRIGGER IF EXISTS trg_model_spend_card_epic_ai;
  CREATE TRIGGER trg_model_spend_card_epic_ai
  AFTER INSERT ON kanban_cards WHEN NEW.epic_id IS NOT NULL AND NEW.session_id IS NOT NULL
  BEGIN ${joinFirstEpicSql('SELECT NEW.session_id AS id')} END;

  DROP TRIGGER IF EXISTS trg_model_spend_card_epic_au;
  CREATE TRIGGER trg_model_spend_card_epic_au
  AFTER UPDATE OF epic_id, session_id ON kanban_cards
  WHEN NEW.epic_id IS NOT NULL
    AND (NEW.epic_id IS NOT OLD.epic_id OR NEW.session_id IS NOT OLD.session_id)
  BEGIN ${joinFirstEpicSql(
    'SELECT NEW.session_id AS id UNION SELECT id FROM sessions WHERE worker_card_id = NEW.id',
  )} END;
`;

/**
 * Call before a link that may be taken back. The returned function takes the
 * spend that joined an epic since then out of it again.
 */
export function holdSpendOutsideEpic(db: Db, sessionId: string): () => void {
  const turnIds = db
    .prepare('SELECT turn_id FROM model_spend_turns WHERE session_id = ? AND epic_id IS NULL')
    .pluck()
    .all(sessionId);
  return () => {
    db.prepare(
      `UPDATE model_spend_turns SET epic_id = NULL
        WHERE turn_id IN (SELECT value FROM json_each(?))`,
    ).run(JSON.stringify(turnIds));
  };
}

export interface SpendRun {
  /** Unique per CLI run: the assistant message id where one run makes one message. */
  turnId: string;
  projectId: string;
  sessionId: string;
  agentId: string;
  engine: string;
  model: string | null;
}

/** Token counts as the engine reported them. */
interface ReportedTokens {
  input: number;
  cached: number | null;
  cacheWrite: number | null;
  output: number;
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function reportedTokens(event: Extract<StreamEvent, { type: 'result' }>): ReportedTokens | null {
  const from = event.spendTokens ?? event;
  const input = count(from.inputTokens);
  const output = count(from.outputTokens);
  if (input == null && output == null) return null;
  // Half a count would make the run look nearly free. Without it, it is unpriced.
  if (event.spendTokens && (input == null || output == null)) return null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cached: count(from.cachedInputTokens),
    cacheWrite: count(from.cacheWriteTokens),
  };
}

/** Codex counts a thread, across resumes. A lower count means it started over. */
function sinceLast(now: ReportedTokens, last: ReportedTokens | null): ReportedTokens {
  if (!last || now.input < last.input || now.output < last.output) return now;
  const minus = (a: number | null, b: number | null) =>
    a == null || b == null ? null : Math.max(0, a - b);
  return {
    input: now.input - last.input,
    output: now.output - last.output,
    cached: minus(now.cached, last.cached),
    cacheWrite: minus(now.cacheWrite, last.cacheWrite),
  };
}

function plus(a: ReportedTokens | null, b: ReportedTokens): ReportedTokens {
  if (!a) return b;
  const add = (x: number | null, y: number | null) => (x == null || y == null ? null : x + y);
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cached: add(a.cached, b.cached),
    cacheWrite: add(a.cacheWrite, b.cacheWrite),
  };
}

function epicOfSession(db: Db, sessionId: string): string | null {
  const row = db.prepare(`SELECT ${epicOfSessionSql('@id')} AS epic_id`).get({ id: sessionId }) as {
    epic_id: string | null;
  };
  return row.epic_id;
}

function lastThreadTotals(
  db: Db,
  sessionId: string,
  threadId: string | null,
): ReportedTokens | null {
  const row = db
    .prepare(
      `SELECT thread_totals FROM model_spend_turns
        WHERE session_id = ? AND thread_id IS ? AND thread_totals IS NOT NULL
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(sessionId, threadId) as { thread_totals: string } | undefined;
  return row ? (JSON.parse(row.thread_totals) as ReportedTokens) : null;
}

export interface SpendRecorder {
  onEvent(event: StreamEvent): void;
  /**
   * Call when the CLI exits: a run that did work but reported no result is
   * unpriced. `ran` says it did work that did not show in its events.
   */
  finish(ran?: boolean): void;
}

/**
 * Records one CLI run. Create it when the run starts, which is when its epic is
 * settled. Never throws: a failed write must not break the turn. `replayedAt` gives the time of the stored event being replayed.
 */
export function createSpendRecorder(
  db: Db,
  run: SpendRun,
  opts: { replayedAt?: () => string; epicId?: string | null } = {},
): SpendRecorder {
  const runningTotals = run.engine === 'codex-cli';
  let threadId: string | null = null;
  let threadTotals: ReportedTokens | null = null;
  let threadTotalsLoaded = false;
  let cost: number | null = null;
  let tokens: ReportedTokens | null = null;
  let worked = false;
  let saved = false;
  let startEpicId: string | null = null;
  let hadEpicAtStart = false;

  /** The epic the session's spend joined first. */
  const firstSpendEpic = () =>
    db
      .prepare(
        `SELECT epic_id FROM model_spend_turns
          WHERE session_id = ? AND epic_id IS NOT NULL ORDER BY rowid LIMIT 1`,
      )
      .pluck()
      .get(run.sessionId) as string | undefined;

  const save = db.transaction(() => {
    const at = opts.replayedAt?.() ?? null;
    // Outside any epic at the start: only a session's first epic reaches back.
    const firstEpicId = firstSpendEpic();
    const epicId =
      startEpicId ?? (hadEpicAtStart ? null : (firstEpicId ?? epicOfSession(db, run.sessionId)));

    let input = tokens?.input ?? null;
    let estimated: number | null = null;
    if (tokens && tokens.cached != null) {
      const cached = tokens.cached;
      const cacheWrite = tokens.cacheWrite ?? 0;
      // Codex counts cached input inside its input; the other CLIs report it apart.
      input = runningTotals ? Math.max(0, tokens.input - cached - cacheWrite) : tokens.input;
      if (cost == null) {
        estimated = estimateCostUsd(run.model, {
          input,
          cachedInput: cached,
          cacheWrite,
          output: tokens.output,
        });
      }
    }
    db.prepare(
      `INSERT INTO model_spend_turns
         (turn_id, project_id, epic_id, session_id, agent_id, engine, model, cost_usd,
          estimated_usd, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
          thread_id, thread_totals, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
       ON CONFLICT(turn_id) DO UPDATE SET
         epic_id = COALESCE(epic_id, excluded.epic_id),
         cost_usd = excluded.cost_usd,
         estimated_usd = excluded.estimated_usd,
         input_tokens = excluded.input_tokens,
         cached_input_tokens = excluded.cached_input_tokens,
         cache_write_tokens = excluded.cache_write_tokens,
         output_tokens = excluded.output_tokens,
         thread_id = excluded.thread_id,
         thread_totals = excluded.thread_totals,
         recorded_at = excluded.recorded_at`,
    ).run(
      run.turnId,
      run.projectId,
      epicId,
      run.sessionId,
      run.agentId,
      run.engine,
      run.model,
      cost,
      estimated,
      input,
      tokens?.cached ?? null,
      tokens?.cacheWrite ?? null,
      tokens?.output ?? null,
      threadId,
      threadTotals ? JSON.stringify(threadTotals) : null,
      at,
    );
    if (epicId && !firstEpicId) {
      db.prepare(
        'UPDATE model_spend_turns SET epic_id = ? WHERE session_id = ? AND epic_id IS NULL',
      ).run(epicId, run.sessionId);
    }
  });

  const guarded = (what: string, work: () => void) => {
    try {
      work();
    } catch (err) {
      console.error(
        `[spend] ${what} failed for session ${run.sessionId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  };

  // Earlier runs first, so a resumed Codex thread has its starting count.
  const recordEarlierRuns = () => {
    if (saved || opts.replayedAt) return;
    guarded('recording earlier runs', () => backfillSessionIfNew(db, run, startEpicId));
  };

  guarded('reading the epic', () => {
    startEpicId = opts.epicId ?? epicOfSession(db, run.sessionId);
    hadEpicAtStart = firstSpendEpic() !== undefined;
  });

  return {
    onEvent(event) {
      if (event.type === 'system') {
        threadId = event.sessionId ?? threadId;
        return;
      }
      if (
        event.type === 'assistant_text' ||
        event.type === 'thinking' ||
        event.type === 'tool_use'
      ) {
        worked = true;
        return;
      }
      if (event.type !== 'result') return;
      recordEarlierRuns();
      guarded('recording a result', () => {
        // Claude reports the running total of the process on each result.
        const reported = count(event.costUsd);
        if (reported != null) cost = Math.max(cost ?? 0, reported);
        const now = reportedTokens(event);
        if (now && runningTotals) {
          if (!threadTotalsLoaded) {
            threadTotals = lastThreadTotals(db, run.sessionId, threadId);
            threadTotalsLoaded = true;
          }
          tokens = plus(tokens, sinceLast(now, threadTotals));
          threadTotals = now;
        } else if (now && (!tokens || now.input + now.output >= tokens.input + tokens.output)) {
          tokens = now;
        }
        save();
        saved = true;
      });
    },
    finish(ran = false) {
      if (saved || !(worked || ran)) return;
      recordEarlierRuns();
      guarded('recording a run without a result', () => {
        save();
        saved = true;
      });
    },
  };
}

/** A stored event, also one whose long text was cut: the figures follow the text. */
function parseStoredEvent(payload: string): StreamEvent | null {
  try {
    const event = JSON.parse(payload) as StreamEvent & { tail?: string };
    if (typeof event.tail !== 'string') return event;
    const from = event.tail.lastIndexOf('"durationMs":');
    return from < 0
      ? null
      : (JSON.parse(`{"type":"result","text":"",${event.tail.slice(from)}`) as StreamEvent);
  } catch {
    return null;
  }
}

/** Records what sessions written by a project import spent on the Hub they came from. */
export function recordImportedSpend(db: Db, projectId: string, agentIds: readonly string[]): void {
  const sessions = db
    .prepare(
      `SELECT id FROM sessions s
        WHERE agent_id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM model_spend_turns t WHERE t.session_id = s.id)`,
    )
    .pluck()
    .all(JSON.stringify(agentIds)) as string[];
  for (const sessionId of sessions) backfillSessionSpend(db, { sessionId, projectId });
}

export function deleteProjectSpend(db: Db, projectId: string): void {
  db.prepare('DELETE FROM model_spend_turns WHERE project_id = ?').run(projectId);
}

export function deleteSessionSpend(db: Db, sessionId: string): void {
  db.prepare('DELETE FROM model_spend_turns WHERE session_id = ?').run(sessionId);
}

interface StoredRunRow {
  message_id: string;
  agent_id: string;
  engine: string;
  model: string | null;
  timestamp: string;
}

interface StoredEventRow extends StoredRunRow {
  payload: string;
}

/**
 * Records the stored runs of a session that the ledger does not have, also
 * those that did work and stopped before a result. `epicId` overrides the epic
 * the session works for now.
 */
export function backfillSessionSpend(
  db: Db,
  args: { sessionId: string; projectId: string; exceptTurnId?: string; epicId?: string | null },
): void {
  const recorderFor = (row: StoredRunRow, replayedAt: () => string) =>
    createSpendRecorder(
      db,
      {
        turnId: row.message_id,
        projectId: args.projectId,
        sessionId: args.sessionId,
        agentId: row.agent_id,
        engine: row.engine,
        model: row.model,
      },
      { replayedAt, epicId: args.epicId },
    );
  const rows = db
    .prepare(
      `SELECT m.id AS message_id, COALESCE(m.agent_id, s.agent_id) AS agent_id,
              COALESCE(m.engine, s.engine) AS engine, COALESCE(m.model, s.model) AS model,
              e.payload, e.timestamp
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         -- CROSS keeps the order: from its events the planner reads the whole table.
        CROSS JOIN session_events e ON e.parent_kind = 'message' AND e.parent_id = m.id
        WHERE m.session_id = ? AND m.id IS NOT ? AND e.event_type IN ('system', 'result')
          AND NOT EXISTS (SELECT 1 FROM model_spend_turns t WHERE t.turn_id = m.id)
        ORDER BY m.created_at, m.rowid, e.seq`,
    )
    .all(args.sessionId, args.exceptTurnId ?? null) as StoredEventRow[];
  db.transaction(() => {
    let recorder: SpendRecorder | null = null;
    let messageId: string | null = null;
    let at = '';
    for (const row of rows) {
      at = row.timestamp;
      if (row.message_id !== messageId) {
        messageId = row.message_id;
        recorder = recorderFor(row, () => at);
      }
      const event = parseStoredEvent(row.payload);
      if (event) recorder!.onEvent(event);
    }

    const unreported = db
      .prepare(
        `SELECT m.id AS message_id, COALESCE(m.agent_id, s.agent_id) AS agent_id,
                COALESCE(m.engine, s.engine) AS engine, COALESCE(m.model, s.model) AS model,
                (SELECT timestamp FROM session_events e
                  WHERE e.parent_kind = 'message' AND e.parent_id = m.id
                    AND e.event_type IN ('assistant_text', 'thinking', 'tool_use')
                  ORDER BY e.seq DESC LIMIT 1) AS timestamp
           FROM messages m JOIN sessions s ON s.id = m.session_id
          WHERE m.session_id = ? AND m.id IS NOT ? AND m.role != 'user'
            AND NOT EXISTS (SELECT 1 FROM model_spend_turns t WHERE t.turn_id = m.id)
          ORDER BY m.created_at, m.rowid`,
      )
      .all(args.sessionId, args.exceptTurnId ?? null) as Array<
      Omit<StoredRunRow, 'timestamp'> & { timestamp: string | null }
    >;
    for (const { timestamp, ...row } of unreported) {
      if (timestamp) recorderFor({ ...row, timestamp }, () => timestamp).finish(true);
    }
  })();
}

function backfillSessionIfNew(db: Db, run: SpendRun, epicId: string | null): void {
  const known = db
    .prepare('SELECT 1 FROM model_spend_turns WHERE session_id = ? LIMIT 1')
    .get(run.sessionId);
  if (known) return;
  backfillSessionSpend(db, {
    sessionId: run.sessionId,
    projectId: run.projectId,
    exceptTurnId: run.turnId,
    epicId,
  });
}

/**
 * Records what sessions spent before the ledger existed. Runs to the end once
 * per database; a restart in between starts over and skips what is recorded.
 */
export async function backfillSpendLedger(
  db: Db,
  projectIdOfAgent: (agentId: string) => string | null,
): Promise<void> {
  if (db.prepare('SELECT 1 FROM model_spend_backfill').get()) return;
  // Asked for all of them before the first wait: the agents are those of the active
  // organization, and `db` belongs to the one that is active now.
  const sessions = (
    db.prepare('SELECT id, agent_id FROM sessions').all() as Array<{ id: string; agent_id: string }>
  ).map(({ id, agent_id }) => ({ id, projectId: projectIdOfAgent(agent_id) }));
  for (const session of sessions) {
    const { projectId } = session;
    if (!projectId) continue;
    try {
      backfillSessionSpend(db, { sessionId: session.id, projectId });
    } catch (err) {
      console.error(
        `[spend] history of session ${session.id} was not recorded:`,
        err instanceof Error ? err.message : err,
      );
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  db.prepare("INSERT INTO model_spend_backfill VALUES (datetime('now'))").run();
}
