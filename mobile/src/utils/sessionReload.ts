import { MESSAGES_PAGE_SIZE, inferHasMore } from '@shared/utils/messagePagination';

/**
 * Loads the active session's transcript a page at a time, the way the web
 * client does: the newest page when a session opens, older pages when the
 * reader scrolls up. Loading the whole history at once made the chat render
 * hundreds of rows from the top and then chase the end while they measured.
 *
 * Refreshes and older loads run one at a time, so each starts from what the
 * previous one left. A refresh of the session on screen (screen focus,
 * re-tapping it in the drawer) never drops the window the reader has loaded.
 * The loader remembers every row on screen that it received from the server
 * for the window, and a refresh reads
 * the server back until it has seen all of them; the server's copy from the
 * oldest of them to the end then replaces those rows. Messages that arrived
 * while away, edits, and queued prompts the server moved to the end all come
 * out in the server's order. Rows the server no longer has are dropped, and
 * rows only this device has (a local error row) are kept. Queue promotion
 * moves user messages, so a window with no other row, or with all of history
 * loaded, is re-read to the start of history. Only a transcript that holds
 * none of the loaded rows (cleared on the server) replaces the window.
 *
 * Responses for a session that is no longer active, or for a window that was
 * replaced meanwhile, are dropped. Extracted from AppContext so tests skip
 * React, Expo, and AsyncStorage.
 */

export type OlderMessagesState = { hasMore: boolean; loading: boolean };

export const NO_OLDER_MESSAGES: OlderMessagesState = { hasMore: false, loading: false };

type Page = any[];

export type SessionMessagesLoaderDeps = {
  /** `api.getMessages` in production. */
  fetchMessages: (sessionId: string, opts: { limit: number; before?: string }) => Promise<Page>;
  getActiveSessionId: () => string | null;
  /** The messages on screen now (a ref mirror of the state). */
  getMessages: () => any[];
  setMessages: (next: any[] | ((prev: any[]) => any[])) => void;
  onOlderState?: (state: OlderMessagesState) => void;
  /** The window now holds this session's transcript (null: no session). */
  onSessionLoaded?: (sessionId: string | null) => void;
  pageSize?: number;
};

const NO_MESSAGES: any[] = [];

/** The loaded transcript when it belongs to the active session, else none. */
export function transcriptForSession(
  messages: any[],
  loadedSessionId: string | null,
  activeSessionId: string | null | undefined,
): any[] {
  return activeSessionId != null && loadedSessionId === activeSessionId ? messages : NO_MESSAGES;
}

/** Error code the server answers a `before` cursor it does not have with. */
export const CURSOR_NOT_FOUND = 'cursor_not_found';

/** Page size when reading back through history (refresh, a pushed message). */
export const GAP_PAGE_SIZE = 200;

function sameRow(a: any, b: any): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * The loaded window rebuilt around the server's copy of it (`server`, in
 * server order): loaded rows the server copy does not hold (local only) keep
 * their side of it, before or after, and the server copy replaces the rest.
 * Ids in `deleted` (rows the server had and no longer has) are dropped.
 * Unchanged rows keep their objects, and an unchanged window returns `prev`
 * itself so an idle refresh does not re-render the list.
 */
export function rebuildWindow(
  prev: any[],
  server: Page,
  deleted: ReadonlySet<unknown> = new Set(),
): any[] {
  const serverIds = new Set(server.map((m: any) => m?.id));
  const prevById = new Map(prev.filter((m: any) => m?.id != null).map((m: any) => [m.id, m]));
  const start = Math.max(
    0,
    prev.findIndex((m: any) => m?.id === server[0]?.id),
  );
  const keep = (m: any) => !serverIds.has(m?.id) && !deleted.has(m?.id);
  const front = prev.slice(0, start).filter(keep);
  const localOnly = prev.slice(start).filter(keep);
  const body = server.map((m: any) => {
    const loaded = prevById.get(m?.id);
    return loaded && sameRow(loaded, m) ? loaded : m;
  });
  const next = [...front, ...body, ...localOnly];
  const unchanged = next.length === prev.length && next.every((m, i) => m === prev[i]);
  return unchanged ? prev : next;
}

/**
 * What a request to load older messages came to. 'busy' only answers a
 * scroll load while another one is waiting.
 */
export type LoadThroughResult = 'found' | 'not_found' | 'busy' | 'failed';

export function createSessionMessagesLoader({
  fetchMessages,
  getActiveSessionId,
  getMessages,
  setMessages,
  onOlderState,
  onSessionLoaded,
  pageSize = MESSAGES_PAGE_SIZE,
}: SessionMessagesLoaderDeps) {
  /** Session whose window is in `messages`. */
  let loadedSessionId: string | null = null;
  /** Bumped whenever the window is replaced; work for a replaced window is dropped. */
  let generation = 0;
  /**
   * Ids of rows this loader received from the server for the window. Only
   * the ones still on screen count (see `onScreenServerRows`): rows removed
   * locally (a cancelled queued prompt) drop out without telling the loader.
   */
  let serverIds = new Set<string>();
  let older: OlderMessagesState = NO_OLDER_MESSAGES;
  const setOlder = (next: OlderMessagesState) => {
    if (next.hasMore === older.hasMore && next.loading === older.loading) return;
    older = next;
    onOlderState?.(older);
  };
  const idOf = (m: any): string | null => (m?.id != null ? String(m.id) : null);
  const track = (rows: Page) => {
    for (const m of rows) {
      const id = idOf(m);
      if (id != null) serverIds.add(id);
    }
  };
  /** Rows on screen that came from the server, oldest first; prunes the rest from tracking. */
  const onScreenServerRows = () => {
    const rows = getMessages().filter((m: any) => serverIds.has(idOf(m) ?? ''));
    serverIds = new Set(rows.map((m: any) => idOf(m) as string));
    return rows;
  };
  const replace = (sid: string | null, page: Page) => {
    loadedSessionId = sid;
    generation += 1;
    serverIds = new Set();
    track(page);
    setMessages(page);
    onSessionLoaded?.(sid);
    setOlder({ hasMore: sid != null && inferHasMore(page.length, pageSize), loading: false });
  };
  const live = (sid: string, gen: number) => getActiveSessionId() === sid && gen === generation;

  // One operation at a time per session: a refresh or an older load always
  // starts from what the previous one left, so out-of-order responses cannot
  // undo each other. Switching session starts a new lane, so the new
  // session's loads never wait on the old one's requests; work still queued
  // in an old lane is skipped when its turn comes, and work already running
  // there drops its results through the `live` checks.
  type Lane = {
    sessionId: string | null;
    tail: Promise<unknown>;
    pendingReload: Promise<any[]> | null;
    scrollLoadQueued: boolean;
  };
  const newLane = (sessionId: string | null): Lane => ({
    sessionId,
    tail: Promise.resolve(),
    pendingReload: null,
    scrollLoadQueued: false,
  });
  let lane = newLane(null);
  const laneFor = (sessionId: string | null) => {
    if (lane.sessionId !== sessionId) lane = newLane(sessionId);
    return lane;
  };
  const enqueue = <T>(own: Lane, op: () => Promise<T>, skipped: T): Promise<T> => {
    const step = () =>
      own === lane && getActiveSessionId() === own.sessionId ? op() : Promise.resolve(skipped);
    const run = own.tail.then(step, step);
    own.tail = run.catch(() => undefined);
    return run;
  };

  /**
   * Server rows from the newest back until every id in `required` has been
   * seen, or (with `toStart`) back to the start of history. Oldest first;
   * null when the session or window changed meanwhile.
   */
  async function readBack(
    sid: string,
    gen: number,
    newest: Page,
    required: ReadonlySet<string>,
    toStart: boolean,
  ) {
    let rows = newest;
    let more = inferHasMore(newest.length, pageSize);
    const seen = new Set(rows.map(idOf));
    const done = () => !toStart && [...required].every((id) => seen.has(id));
    while (more && !done()) {
      const before = idOf(rows[0]);
      if (before == null) break;
      const page = await fetchMessages(sid, { limit: GAP_PAGE_SIZE, before });
      if (!live(sid, gen)) return null;
      const got = Array.isArray(page) ? page : [];
      for (const m of got) seen.add(idOf(m));
      rows = [...got, ...rows];
      more = inferHasMore(got.length, GAP_PAGE_SIZE);
    }
    return { rows, exhausted: !more };
  }

  async function runReload(): Promise<any[]> {
    const sid = getActiveSessionId();
    if (!sid) {
      replace(null, []);
      return [];
    }
    const gen = generation;
    try {
      const data = await fetchMessages(sid, { limit: pageSize });
      if (getActiveSessionId() !== sid) return [];
      const page = Array.isArray(data) ? data : [];
      if (loadedSessionId !== sid || gen !== generation) {
        replace(sid, page);
        return page;
      }
      const tracked = onScreenServerRows();
      if (tracked.length === 0) {
        replace(sid, page);
        return page;
      }
      const required = new Set(tracked.map((m: any) => idOf(m) as string));
      // Queue promotion moves user messages to the end, so only a non-user
      // row bounds the window's start. Without one, or with all of history
      // loaded already, the window is the whole transcript.
      const bounded = older.hasMore && tracked.some((m: any) => m?.role !== 'user');
      const read = await readBack(sid, gen, page, required, !bounded);
      if (!read) return [];
      const positions = read.rows
        .map((m: any, i: number) => (required.has(idOf(m) ?? '') ? i : -1))
        .filter((i: number) => i >= 0);
      if (positions.length === 0) {
        // None of the loaded rows exist any more: the transcript was cleared.
        replace(sid, page);
        return page;
      }
      const start = bounded ? Math.min(...positions) : 0;
      const server = read.rows.slice(start);
      const serverNow = new Set(server.map(idOf));
      // Rows received from the server that it no longer has were deleted.
      const deleted = new Set<unknown>([...required].filter((id) => !serverNow.has(id)));
      for (const id of deleted) serverIds.delete(id as string);
      track(server);
      if (read.exhausted && start === 0) setOlder({ hasMore: false, loading: false });
      setMessages((prev) => rebuildWindow(prev, server, deleted));
      return page;
    } catch {
      if (getActiveSessionId() !== sid) return [];
      // A failed refresh keeps what is on screen; a failed open shows nothing
      // rather than another session's transcript.
      if (loadedSessionId !== sid) replace(sid, []);
      return [];
    }
  }

  function reload(): Promise<any[]> {
    const own = laneFor(getActiveSessionId());
    if (own.pendingReload) return own.pendingReload;
    const run = enqueue(own, () => {
      // Requests from here on start another refresh after this one.
      own.pendingReload = null;
      return runReload();
    }, []);
    own.pendingReload = run;
    void run
      .finally(() => {
        if (own.pendingReload === run) own.pendingReload = null;
      })
      .catch(() => undefined);
    return run;
  }

  /**
   * One page older than the window, from the oldest server row on screen.
   * The server reports a cursor it no longer has (deleted since it loaded)
   * as `cursor_not_found`; the next row up is tried then, through every row
   * on screen. An empty page from a cursor the server knows is the start of
   * history. Returns null when the session or window changed.
   */
  async function olderPage(
    sid: string,
    gen: number,
    limit: number,
    cursors: string[],
  ): Promise<{ rows: Page; more: boolean } | null> {
    for (const before of cursors) {
      let page: Page;
      try {
        page = await fetchMessages(sid, { limit, before });
      } catch (err) {
        if (!live(sid, gen)) return null;
        if ((err as { code?: unknown })?.code === CURSOR_NOT_FOUND) continue;
        throw err;
      }
      if (!live(sid, gen)) return null;
      const got = Array.isArray(page) ? page : [];
      const onScreen = new Set(getMessages().map(idOf));
      return {
        rows: got.filter((m: any) => !onScreen.has(idOf(m))),
        more: inferHasMore(got.length, limit),
      };
    }
    // The server knew none of the rows on screen: leave older loading on.
    return { rows: [], more: true };
  }

  /**
   * Prepend older pages: one page, or (with `untilId`) as many as it takes to
   * reach that message.
   */
  // Scroll requests repeat on every scroll event near the top; one waiting
  // is enough. A lookup for a pushed message always waits its turn.
  function prependOlder(limit: number, untilId?: string): Promise<LoadThroughResult> {
    const has = (rows: any[]) => untilId != null && rows.some((m) => idOf(m) === untilId);
    if (has(getMessages())) return Promise.resolve('found');
    const own = laneFor(getActiveSessionId());
    const scroll = untilId == null;
    if (scroll && own.scrollLoadQueued) return Promise.resolve('busy');
    if (scroll) own.scrollLoadQueued = true;
    const run = enqueue(
      own,
      async (): Promise<LoadThroughResult> => {
        const sid = getActiveSessionId();
        try {
          if (has(getMessages())) return 'found';
          if (!sid || sid !== loadedSessionId || !older.hasMore) return 'not_found';
          const gen = generation;
          const cursors = onScreenServerRows().map((m: any) => idOf(m) as string);
          if (cursors.length === 0) return 'not_found';
          setOlder({ hasMore: true, loading: true });
          let collected: any[] = [];
          let more = true;
          let failed = false;
          try {
            while (more) {
              const next = await olderPage(
                sid,
                gen,
                limit,
                collected.length > 0 ? [idOf(collected[0]) as string] : cursors,
              );
              if (!next) return 'not_found';
              collected = [...next.rows, ...collected];
              more = next.more;
              if (untilId == null || has(next.rows) || next.rows.length === 0) break;
            }
          } catch {
            failed = true;
            more = true;
          }
          if (!live(sid, gen)) return 'not_found';
          setOlder({ hasMore: more, loading: false });
          if (collected.length > 0) {
            track(collected);
            setMessages((prev) => {
              const have = new Set(prev.map((m: any) => m?.id));
              const fresh = collected.filter((m: any) => m && !have.has(m.id));
              return fresh.length > 0 ? [...fresh, ...prev] : prev;
            });
          }
          if (has(collected)) return 'found';
          return failed ? 'failed' : 'not_found';
        } finally {
          if (older.loading && own === lane && getActiveSessionId() === sid) {
            setOlder({ hasMore: older.hasMore, loading: false });
          }
        }
      },
      'not_found',
    );
    if (scroll) {
      void run
        .finally(() => {
          own.scrollLoadQueued = false;
        })
        .catch(() => undefined);
    }
    return run;
  }

  const loadOlder = () => prependOlder(pageSize).then(() => undefined);
  /** Load older pages until `messageId` is loaded (a pushed message). */
  const loadThrough = (messageId: string) => prependOlder(GAP_PAGE_SIZE, messageId);

  return { reload, loadOlder, loadThrough };
}
