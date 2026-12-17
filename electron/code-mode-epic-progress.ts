/**
 * Epic progress feed: Electron main follows each Code mode window's session
 * on its Hub (the bundled local server or a remote Hub) and pushes the
 * session's epic, phases and cards to the editor extension's Epic view.
 *
 * Main polls `GET /api/sessions/:id/board-progress` with the credential it
 * already holds; the Hub's WebSocket does not take a personal key. The poll
 * runs every few seconds while the window is focused and slower while it is
 * not, backs off while the Hub cannot be reached, and runs at once (bursts
 * coalesced into one read) when the window gains focus or the extension asks.
 * The Hub answers with the session's current link each time, so a change of
 * linked card or epic shows on the next poll.
 *
 * What reaches the extension is rebuilt field by field from the Hub's answer:
 * ids, names, columns and assignees. No key and no Hub URL. Nothing here
 * writes to the board.
 */
import {
  EPIC_CARD_STATES,
  EPIC_PROGRESS_VERSION,
  isHubId,
  shortCardId,
  type EditorBridgeEventBody,
  type EpicCardState,
  type EpicProgress,
  type EpicProgressCard,
  type EpicProgressPhase,
} from './code-mode-editor-protocol.js';
import type { EditorBridgeTarget, EditorPushResult } from './code-mode-editor-bridge.js';

export const EPIC_PROGRESS_POLL = {
  /** The session's window has focus. */
  focusedMs: 5_000,
  /** The window is open but another one has focus. */
  unfocusedMs: 30_000,
  /** Hub unreachable: starts here, doubles up to offlineMaxMs. */
  offlineMinMs: 5_000,
  offlineMaxMs: 120_000,
  /** Refresh requests within this window share one read. */
  coalesceMs: 250,
} as const;

export type EpicProgressPoll = { [K in keyof typeof EPIC_PROGRESS_POLL]: number };

/** Cards past this many are dropped (and the state marked truncated). */
export const EPIC_PROGRESS_MAX_CARDS = 300;

// ── Mapping ─────────────────────────────────────────────────────────────────

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

/** Hub text that is too long is cut, not dropped: a long title still names the card. */
function clip(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

/** The Hub's done / total for an epic or phase; anything malformed reads as nothing counted. */
function counts(r: Record<string, unknown>): { done: number; total: number } {
  const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
  const total = n(r.total);
  return { done: Math.min(n(r.done), total), total };
}

/** The state before the Hub has answered, or for a session it cannot read. */
export function emptyEpicProgress(sessionId: string, hubReachable: boolean): EpicProgress {
  return {
    version: EPIC_PROGRESS_VERSION,
    sessionId,
    hubReachable,
    loaded: false,
    epic: null,
    phases: [],
    cards: [],
    truncated: false,
  };
}

/** Builds the extension's epic progress from the Hub's `board-progress` answer. */
export function mapHubBoardProgress(hub: unknown, sessionId: string): EpicProgress {
  const r = rec(hub);
  const e = rec(r.epic);
  const epicName = clip(e.name, 512);
  const epic =
    isHubId(e.id) && epicName !== null
      ? { id: e.id, name: epicName, state: str(e.state, 64), ...counts(e) }
      : null;
  const phases: EpicProgressPhase[] = [];
  if (epic && Array.isArray(r.phases)) {
    for (const raw of r.phases.slice(0, 200)) {
      const p = rec(raw);
      const name = clip(p.name, 512);
      if (!isHubId(p.id) || name === null) continue;
      phases.push({ id: p.id, name, current: p.current === true, ...counts(p) });
    }
  }
  const phaseIds = new Set(phases.map((p) => p.id));
  const sessionCardId = isHubId(r.sessionCardId) ? r.sessionCardId : null;
  // Without an epic there is nothing to list; an older Hub sends the owner's cards here.
  const rawCards = epic && Array.isArray(r.cards) ? r.cards : [];
  const cards: EpicProgressCard[] = [];
  for (const raw of rawCards.slice(0, EPIC_PROGRESS_MAX_CARDS)) {
    const c = rec(raw);
    const title = clip(c.title, 1024);
    if (!isHubId(c.id) || title === null) continue;
    const state: EpicCardState = (EPIC_CARD_STATES as readonly string[]).includes(
      c.columnState as string,
    )
      ? (c.columnState as EpicCardState)
      : 'in_progress';
    cards.push({
      id: c.id,
      shortId: shortCardId(c.id),
      title,
      column: clip(c.column, 256) ?? '',
      state,
      assignee: clip(c.assignee, 256),
      phaseId: isHubId(c.phaseId) && phaseIds.has(c.phaseId) ? c.phaseId : null,
      blocked: c.blocked === true,
      current: c.id === sessionCardId,
    });
  }
  return {
    version: EPIC_PROGRESS_VERSION,
    sessionId,
    hubReachable: true,
    loaded: true,
    epic,
    phases,
    cards,
    truncated: r.truncated === true || rawCards.length > cards.length,
  };
}

// ── Fetching ────────────────────────────────────────────────────────────────

/** Reads the session's board progress from its Hub with the key main holds for that Hub. */
export function createHubBoardProgressFetcher(deps: {
  getKey(hubUrl: string): string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  return async function fetchBoardProgress(target: EditorBridgeTarget): Promise<unknown> {
    const url = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}/board-progress`;
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'X-API-Key': deps.getKey(target.hubUrl) },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return (await res.json()) as unknown;
  };
}

// ── Following ───────────────────────────────────────────────────────────────

export interface EpicProgressFollowersDeps {
  fetchProgress(target: EditorBridgeTarget): Promise<unknown>;
  push(sessionId: string, body: EditorBridgeEventBody): Promise<EditorPushResult>;
  /** Whether the session's Code mode window has focus. */
  isFocused(sessionId: string): boolean;
  poll?: Partial<EpicProgressPoll>;
  log?: (message: string) => void;
}

interface Follower {
  target: EditorBridgeTarget;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  /** Callers of refresh() waiting for the coalesced read. */
  waiters: Array<() => void>;
  inFlight: Promise<void> | null;
  /** A refresh arrived during a read; read once more when it ends. */
  again: boolean;
  state: EpicProgress | null;
  pushedJson: string | null;
  pushing: boolean;
  pushAgain: boolean;
  reachable: boolean;
  offlineDelay: number;
}

export function createEpicProgressFollowers(deps: EpicProgressFollowersDeps) {
  const log = deps.log ?? (() => {});
  const poll: EpicProgressPoll = { ...EPIC_PROGRESS_POLL, ...deps.poll };
  const followers = new Map<string, Follower>();

  function schedule(f: Follower): void {
    if (f.stopped) return;
    if (f.timer) clearTimeout(f.timer);
    const ms = !f.reachable
      ? f.offlineDelay
      : deps.isFocused(f.target.sessionId)
        ? poll.focusedMs
        : poll.unfocusedMs;
    f.timer = setTimeout(() => {
      f.timer = null;
      void runPoll(f);
    }, ms);
    f.timer.unref?.();
  }

  function sendLatest(f: Follower, force = false): void {
    if (f.stopped || !f.state) return;
    if (f.pushing) {
      f.pushAgain = f.pushAgain || force || JSON.stringify(f.state) !== f.pushedJson;
      return;
    }
    const json = JSON.stringify(f.state);
    if (!force && json === f.pushedJson) return;
    f.pushing = true;
    f.pushAgain = false;
    f.pushedJson = json;
    const state = f.state;
    void deps
      .push(f.target.sessionId, { type: 'epicProgress', state })
      .catch((err: unknown) => ({ ok: false as const, error: errorText(err) }))
      .then((result) => {
        f.pushing = false;
        // Not delivered: the extension reconnecting replays it.
        if (!result.ok) {
          log(`[epic-progress] ${f.target.sessionId}: push not delivered (${result.error})`);
        }
        if (f.pushAgain) sendLatest(f, true);
      });
  }

  async function pollOnce(f: Follower): Promise<void> {
    let raw: unknown;
    try {
      raw = await deps.fetchProgress(f.target);
    } catch (err) {
      if (f.stopped) return;
      if (f.reachable) {
        f.reachable = false;
        f.offlineDelay = poll.offlineMinMs;
        log(`[epic-progress] ${f.target.sessionId}: Hub unreachable (${errorText(err)}); retrying`);
        f.state = f.state
          ? { ...f.state, hubReachable: false }
          : emptyEpicProgress(f.target.sessionId, false);
        sendLatest(f);
      } else {
        f.offlineDelay = Math.min(f.offlineDelay * 2, poll.offlineMaxMs);
      }
      return;
    }
    if (f.stopped) return;
    if (!f.reachable) {
      f.reachable = true;
      log(`[epic-progress] ${f.target.sessionId}: Hub reachable again`);
    }
    f.state = mapHubBoardProgress(raw, f.target.sessionId);
    sendLatest(f);
  }

  function runPoll(f: Follower): Promise<void> {
    if (f.stopped) return Promise.resolve();
    if (f.inFlight) {
      f.again = true;
      return f.inFlight;
    }
    if (f.timer) {
      clearTimeout(f.timer);
      f.timer = null;
    }
    const p = pollOnce(f)
      .catch((err: unknown) => {
        log(`[epic-progress] ${f.target.sessionId}: ${errorText(err)}`);
      })
      .finally(() => {
        f.inFlight = null;
        if (f.stopped) return;
        if (f.again) {
          f.again = false;
          void runPoll(f);
        } else schedule(f);
      });
    f.inFlight = p;
    return p;
  }

  /** Start following a window's session; a second start for the same session is a no-op. */
  function start(target: EditorBridgeTarget): void {
    if (followers.has(target.sessionId)) return;
    const f: Follower = {
      target,
      stopped: false,
      timer: null,
      refreshTimer: null,
      waiters: [],
      inFlight: null,
      again: false,
      state: null,
      pushedJson: null,
      pushing: false,
      pushAgain: false,
      reachable: true,
      offlineDelay: poll.offlineMinMs,
    };
    followers.set(target.sessionId, f);
    void runPoll(f);
  }

  /** The window closed: stop polling and forget the state. */
  function stop(sessionId: string): void {
    const f = followers.get(sessionId);
    if (!f) return;
    f.stopped = true;
    if (f.timer) clearTimeout(f.timer);
    if (f.refreshTimer) clearTimeout(f.refreshTimer);
    f.timer = null;
    f.refreshTimer = null;
    for (const resolve of f.waiters.splice(0)) resolve();
    followers.delete(sessionId);
  }

  /**
   * Read the Hub soon (the window gained focus, the extension asked). Calls
   * within `coalesceMs` share one read, and one arriving during a read adds
   * at most one more.
   */
  function refresh(sessionId: string): Promise<void> {
    const f = followers.get(sessionId);
    if (!f) return Promise.resolve();
    return new Promise((resolve) => {
      f.waiters.push(resolve);
      if (f.refreshTimer) return;
      f.refreshTimer = setTimeout(() => {
        f.refreshTimer = null;
        const done = f.waiters.splice(0);
        void runPoll(f).then(() => {
          for (const d of done) d();
        });
      }, poll.coalesceMs);
      f.refreshTimer.unref?.();
    });
  }

  /**
   * The current state, for the extension's `epicProgress` request. Waits for
   * the first answer when none has come yet; null when the session is not followed.
   */
  async function current(sessionId: string): Promise<EpicProgress | null> {
    const f = followers.get(sessionId);
    if (!f) return null;
    if (!f.state) await runPoll(f);
    return f.state;
  }

  /** The extension (re)connected: push the current state again. */
  function replay(sessionId: string): void {
    const f = followers.get(sessionId);
    if (f) sendLatest(f, true);
  }

  function stopAll(): void {
    for (const id of [...followers.keys()]) stop(id);
  }

  return {
    start,
    stop,
    refresh,
    current,
    replay,
    stopAll,
    sessions: () => [...followers.keys()],
  };
}

export type EpicProgressFollowers = ReturnType<typeof createEpicProgressFollowers>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
