/**
 * Automated turns for desktop-run sessions that wait for an offline machine.
 *
 * When the turn policy allows an automated turn but the machine's runner is
 * not connected, the turn is stored here instead of failing. When the runner
 * reconnects, the held turns are handed back to chat in the order they were
 * held, one session at a time. A turn not delivered within the TTL expires
 * with a note in the session.
 *
 * Rows live in SQLite so a Hub restart keeps them. Each row is deleted in
 * the same transaction that hands it out, before it is delivered, so a crash
 * mid-delivery loses at most that one turn and never delivers it twice.
 */
import type Database from 'better-sqlite3';
import type { DesktopRunnerInfo, DesktopRunnerRegistry } from './registry.js';
import type { DesktopTurnSource } from './turn-policy.js';

export const DESKTOP_HELD_TURNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS desktop_held_turns (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  source TEXT NOT NULL,
  acting_for_user_id TEXT NOT NULL,
  source_ref TEXT,
  payload TEXT NOT NULL,
  held_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desktop_held_turns_machine
  ON desktop_held_turns(owner_user_id, machine_id);
CREATE INDEX IF NOT EXISTS idx_desktop_held_turns_session ON desktop_held_turns(session_id);
`;

/** Held turns kept per session; one more is refused rather than queued. */
export const MAX_HELD_TURNS_PER_SESSION = 10;

export interface HeldTurn {
  seq: number;
  sessionId: string;
  ownerUserId: string;
  machineId: string;
  source: DesktopTurnSource;
  /** The chat message to replay, with only JSON-safe fields. */
  payload: Record<string, unknown>;
  heldAt: string;
  expiresAt: string;
}

interface Row {
  seq: number;
  session_id: string;
  owner_user_id: string;
  machine_id: string;
  source: string;
  acting_for_user_id: string;
  source_ref: string | null;
  payload: string;
  held_at: string;
  expires_at: string;
}

function toHeld(row: Row): HeldTurn {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
  } catch {
    /* stored by this module; an unreadable row replays as empty and is skipped */
  }
  return {
    seq: row.seq,
    sessionId: row.session_id,
    ownerUserId: row.owner_user_id,
    machineId: row.machine_id,
    source: {
      kind: row.source as DesktopTurnSource['kind'],
      actingForUserId: row.acting_for_user_id,
      ref: row.source_ref,
    },
    payload,
    heldAt: row.held_at,
    expiresAt: row.expires_at,
  };
}

/** Drop callbacks, sockets and other values that cannot be stored. */
export function heldTurnPayload(msg: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (typeof value === 'function' || value === undefined) continue;
    out[key] = value;
  }
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

export type HoldResult = { ok: true; heldTurn: HeldTurn } | { ok: false; reason: 'full' };

export class DesktopHeldTurnStore {
  readonly #db: Database.Database;
  readonly #ttlMs: number;
  readonly #now: () => Date;
  readonly #maxPerSession: number;

  constructor(
    db: Database.Database,
    opts: { ttlMs: number; now?: () => Date; maxPerSession?: number },
  ) {
    db.exec(DESKTOP_HELD_TURNS_SCHEMA);
    this.#db = db;
    this.#ttlMs = opts.ttlMs;
    this.#now = opts.now ?? (() => new Date());
    this.#maxPerSession = opts.maxPerSession ?? MAX_HELD_TURNS_PER_SESSION;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  hold(input: {
    sessionId: string;
    ownerUserId: string;
    machineId: string;
    source: DesktopTurnSource & { actingForUserId: string };
    payload: Record<string, unknown>;
  }): HoldResult {
    return this.#db.transaction((): HoldResult => {
      if (this.countForSession(input.sessionId) >= this.#maxPerSession) {
        return { ok: false, reason: 'full' };
      }
      const now = this.#now();
      const heldAt = now.toISOString();
      const expiresAt = new Date(now.getTime() + this.#ttlMs).toISOString();
      const info = this.#db
        .prepare(
          `INSERT INTO desktop_held_turns
             (session_id, owner_user_id, machine_id, source, acting_for_user_id, source_ref,
              payload, held_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionId,
          input.ownerUserId,
          input.machineId,
          input.source.kind,
          input.source.actingForUserId,
          input.source.ref ?? null,
          JSON.stringify(input.payload),
          heldAt,
          expiresAt,
        );
      const row = this.#db
        .prepare('SELECT * FROM desktop_held_turns WHERE seq = ?')
        .get(Number(info.lastInsertRowid)) as Row;
      return { ok: true, heldTurn: toHeld(row) };
    })();
  }

  countForSession(sessionId: string): number {
    const row = this.#db
      .prepare('SELECT COUNT(*) AS n FROM desktop_held_turns WHERE session_id = ?')
      .get(sessionId) as { n: number };
    return row.n;
  }

  /** Sessions with turns held for a machine, oldest first. */
  sessionsForMachine(ownerUserId: string, machineId: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT session_id, MIN(seq) AS first FROM desktop_held_turns
          WHERE owner_user_id = ? AND machine_id = ?
          GROUP BY session_id ORDER BY first`,
      )
      .all(ownerUserId, machineId) as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  /**
   * Remove and return the session's oldest held turn. Expired turns are
   * removed and returned under `expired` instead, so the caller can say so.
   */
  takeNext(sessionId: string): { next: HeldTurn | null; expired: HeldTurn[] } {
    return this.#db.transaction(() => {
      const now = this.#now().toISOString();
      const expired = this.#takeExpiredWhere('session_id = ?', [sessionId], now);
      const row = this.#db
        .prepare('SELECT * FROM desktop_held_turns WHERE session_id = ? ORDER BY seq LIMIT 1')
        .get(sessionId) as Row | undefined;
      if (!row) return { next: null, expired };
      this.#db.prepare('DELETE FROM desktop_held_turns WHERE seq = ?').run(row.seq);
      return { next: toHeld(row), expired };
    })();
  }

  /** Remove and return every expired turn. */
  takeExpired(): HeldTurn[] {
    return this.#db.transaction(() =>
      this.#takeExpiredWhere('1 = 1', [], this.#now().toISOString()),
    )();
  }

  #takeExpiredWhere(where: string, params: unknown[], now: string): HeldTurn[] {
    const rows = this.#db
      .prepare(`SELECT * FROM desktop_held_turns WHERE ${where} AND expires_at <= ? ORDER BY seq`)
      .all(...params, now) as Row[];
    if (rows.length > 0) {
      const del = this.#db.prepare('DELETE FROM desktop_held_turns WHERE seq = ?');
      for (const row of rows) del.run(row.seq);
    }
    return rows.map(toHeld);
  }

  /** Remove and return every turn held for a machine, oldest first. */
  takeForMachine(ownerUserId: string, machineId: string): HeldTurn[] {
    return this.#db.transaction(() => {
      const rows = this.#db
        .prepare(
          `SELECT * FROM desktop_held_turns WHERE owner_user_id = ? AND machine_id = ? ORDER BY seq`,
        )
        .all(ownerUserId, machineId) as Row[];
      const del = this.#db.prepare('DELETE FROM desktop_held_turns WHERE seq = ?');
      for (const row of rows) del.run(row.seq);
      return rows.map(toHeld);
    })();
  }

  /** Drop the session's held turns (cancel, archive, delete). Returns how many. */
  dropSession(sessionId: string): number {
    return this.#db.prepare('DELETE FROM desktop_held_turns WHERE session_id = ?').run(sessionId)
      .changes;
  }
}

export interface HeldTurnDeliveryDeps {
  store: DesktopHeldTurnStore;
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'getRunner'>;
  /** Replay one held turn through chat; resolves when chat is done with it. */
  deliver(turn: HeldTurn): Promise<unknown>;
  /** Tell the session a held turn expired. */
  onExpired(turn: HeldTurn): void;
  /**
   * Tell the session a held turn will not run because the machine turned
   * automated turns off. Called once per turn; the turn is already removed.
   */
  onRefused?(turn: HeldTurn): void;
  logger?: { warn: (m: string) => void };
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  /** How often expired turns are swept; defaults to a minute. */
  sweepMs?: number;
}

/**
 * Deliver held turns when their machine connects and sweep expired ones.
 * Sessions are delivered in parallel; each session's turns go one after
 * another so their order holds. Returns a function that stops both.
 */
export function attachHeldTurnDelivery(deps: HeldTurnDeliveryDeps): {
  stop: () => void;
  drainMachine: (ownerUserId: string, machineId: string) => Promise<void>;
  sweep: () => void;
} {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const draining = new Set<string>();

  const drainSession = async (
    sessionId: string,
    ownerUserId: string,
    machineId: string,
  ): Promise<void> => {
    if (draining.has(sessionId)) return;
    draining.add(sessionId);
    try {
      // Stop when the machine drops again; the rest wait for its next connect.
      for (;;) {
        const runner = deps.registry.getRunner(ownerUserId, machineId);
        if (!runner || runner.automatedTurns === false) return;
        const { next, expired } = deps.store.takeNext(sessionId);
        for (const turn of expired) deps.onExpired(turn);
        if (!next) return;
        await deps.deliver(next).catch((err: unknown) => {
          logger.warn(`[desktop-runner] held turn for ${sessionId}: ${String(err)}`);
        });
      }
    } finally {
      draining.delete(sessionId);
    }
  };

  const drainMachine = async (ownerUserId: string, machineId: string): Promise<void> => {
    const sessions = deps.store.sessionsForMachine(ownerUserId, machineId);
    await Promise.all(sessions.map((id) => drainSession(id, ownerUserId, machineId)));
  };

  // A machine that has automated turns off gets none of its held turns, now
  // or after the switch comes back on: they are refused, not kept.
  const refuseMachine = (info: DesktopRunnerInfo): boolean => {
    if (info.automatedTurns !== false) return false;
    for (const turn of deps.store.takeForMachine(info.userId, info.machineId)) {
      try {
        deps.onRefused?.(turn);
      } catch (err) {
        logger.warn(`[desktop-runner] held turn refusal for ${turn.sessionId}: ${String(err)}`);
      }
    }
    return true;
  };
  const onConnect = (info: DesktopRunnerInfo) => {
    if (refuseMachine(info)) return;
    void drainMachine(info.userId, info.machineId);
  };
  const onSettings = (info: DesktopRunnerInfo) => {
    refuseMachine(info);
  };
  const sweep = () => {
    for (const turn of deps.store.takeExpired()) deps.onExpired(turn);
  };
  deps.registry.on('connect', onConnect);
  deps.registry.on('settings', onSettings);
  const setI = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms).unref());
  const clearI =
    deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const handle = setI(sweep, deps.sweepMs ?? 60_000);
  return {
    stop: () => {
      deps.registry.off('connect', onConnect);
      deps.registry.off('settings', onSettings);
      clearI(handle);
    },
    drainMachine,
    sweep,
  };
}

// Set at boot (index.ts) so chat, cancel and archive share one store; null on
// servers that never wired desktop runners, and in DB-free tests.
let activeStore: DesktopHeldTurnStore | null = null;

export function setDesktopHeldTurnStore(store: DesktopHeldTurnStore | null): void {
  activeStore = store;
}

export function desktopHeldTurnStore(): DesktopHeldTurnStore | null {
  return activeStore;
}

/** Drop a session's held turns (cancel, archive, delete, hand-off). */
export function dropDesktopHeldTurns(sessionId: string): number {
  if (!activeStore) return 0;
  try {
    return activeStore.dropSession(sessionId);
  } catch (err) {
    console.warn(`[desktop-runner] could not drop held turns for ${sessionId}: ${String(err)}`);
    return 0;
  }
}
