/**
 * File and symbol search for the Code mode panel's `@` picker, answered by the
 * window's editor extension.
 *
 * Pushed events are one-way, so a search is a pair: main pushes a `refQuery`
 * event with a fresh `searchId`, and the extension answers with a `refAnswer`
 * request carrying it. Each session has at most one search of each op in
 * flight: a newer one supersedes the older, which resolves empty. A search
 * the editor cannot take (not started, extension disconnected) or does not
 * answer in time resolves empty with a reason, never an error, so the picker
 * just shows nothing.
 */
import type {
  ActiveEditorRef,
  EditorBridgeEventBody,
  RefAnswer,
  RefItem,
  RefSearchKind,
} from './code-mode-editor-protocol.js';
import { REF_QUERY_MAX, REF_RESULT_MAX, REF_SEARCH_KINDS } from './code-mode-editor-protocol.js';
import type { EditorPushResult } from './code-mode-editor-bridge.js';

/** How long the editor gets to answer. Symbol providers can be slow; the picker cannot wait long. */
export const REF_SEARCH_TIMEOUT_MS = 3_000;

export type RefSearchReason =
  /** No Code mode window is open for the session. */
  | 'no-window'
  /** The editor has not finished starting, or its extension is disconnected. */
  | 'editor-not-ready'
  /** A newer search replaced this one. */
  | 'superseded'
  /** The editor did not answer in time. */
  | 'timeout';

export interface RefSearchResult {
  items: RefItem[];
  active: ActiveEditorRef | null;
  /** False when the editor had no symbol provider, so the items are files only. */
  symbols: boolean;
  reason?: RefSearchReason;
}

export interface RefSearchRequest {
  query: string;
  kind: RefSearchKind;
  limit?: number;
}

/** What the panel may ask; anything else is refused before it reaches the editor. */
export function parseRefSearchRequest(
  raw: unknown,
): { ok: true; value: RefSearchRequest } | { ok: false; error: string } {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!r || typeof r.query !== 'string' || r.query.length > REF_QUERY_MAX) {
    return { ok: false, error: `query must be text of at most ${REF_QUERY_MAX} characters.` };
  }
  const kind = r.kind === undefined ? 'all' : r.kind;
  if (!REF_SEARCH_KINDS.includes(kind as RefSearchKind)) {
    return { ok: false, error: `kind must be one of ${REF_SEARCH_KINDS.join(', ')}.` };
  }
  const limit =
    typeof r.limit === 'number' && Number.isInteger(r.limit) && r.limit >= 1
      ? Math.min(r.limit, REF_RESULT_MAX)
      : undefined;
  return {
    ok: true,
    value: { query: r.query, kind: kind as RefSearchKind, ...(limit ? { limit } : {}) },
  };
}

export interface RefSearchDeps {
  /** Whether the session has a Code mode window. */
  hasWindow(sessionId: string): boolean;
  /** Whether the session's extension has its events stream open. */
  connected(sessionId: string): boolean;
  push(sessionId: string, body: EditorBridgeEventBody): Promise<EditorPushResult>;
  timeoutMs?: number;
  newId?: () => string;
}

interface Pending {
  searchId: string;
  op: 'search' | 'active';
  resolve(result: RefSearchResult): void;
  timer: ReturnType<typeof setTimeout>;
}

function empty(reason: RefSearchReason): RefSearchResult {
  return { items: [], active: null, symbols: false, reason };
}

export function createRefSearch(deps: RefSearchDeps) {
  const timeoutMs = deps.timeoutMs ?? REF_SEARCH_TIMEOUT_MS;
  let seq = 0;
  const newId = deps.newId ?? (() => `r${Date.now().toString(36)}${++seq}`);
  // Per session, the search in flight for each op.
  const pending = new Map<string, Map<'search' | 'active', Pending>>();

  function finish(sessionId: string, p: Pending, result: RefSearchResult): void {
    const bySession = pending.get(sessionId);
    if (bySession?.get(p.op) !== p) return;
    clearTimeout(p.timer);
    bySession.delete(p.op);
    if (bySession.size === 0) pending.delete(sessionId);
    p.resolve(result);
  }

  function ask(
    sessionId: string,
    op: 'search' | 'active',
    event: (searchId: string) => EditorBridgeEventBody,
  ): Promise<RefSearchResult> {
    if (!deps.hasWindow(sessionId)) return Promise.resolve(empty('no-window'));
    if (!deps.connected(sessionId)) return Promise.resolve(empty('editor-not-ready'));
    const previous = pending.get(sessionId)?.get(op);
    if (previous) finish(sessionId, previous, empty('superseded'));
    return new Promise((resolve) => {
      const searchId = newId();
      const entry: Pending = {
        searchId,
        op,
        resolve,
        timer: setTimeout(() => finish(sessionId, entry, empty('timeout')), timeoutMs),
      };
      entry.timer.unref?.();
      const bySession = pending.get(sessionId) ?? new Map();
      bySession.set(op, entry);
      pending.set(sessionId, bySession);
      void deps
        .push(sessionId, event(searchId))
        .then((pushed) => {
          if (!pushed.ok) finish(sessionId, entry, empty('editor-not-ready'));
        })
        .catch(() => finish(sessionId, entry, empty('editor-not-ready')));
    });
  }

  return {
    /** Files and symbols for `query`; an empty query lists open and recent files. */
    search(sessionId: string, request: RefSearchRequest): Promise<RefSearchResult> {
      return ask(sessionId, 'search', (searchId) => ({
        type: 'refQuery',
        query: {
          searchId,
          op: 'search',
          query: request.query,
          kind: request.kind,
          limit: request.limit ?? REF_RESULT_MAX,
        },
      }));
    },
    /** The active editor's file and selection, read now. */
    active(sessionId: string): Promise<RefSearchResult> {
      return ask(sessionId, 'active', (searchId) => ({
        type: 'refQuery',
        query: { searchId, op: 'active' },
      }));
    },
    /** The extension's answer. False when it matches no search in flight (late or superseded). */
    answer(sessionId: string, answer: RefAnswer): boolean {
      const bySession = pending.get(sessionId);
      const entry = [...(bySession?.values() ?? [])].find((p) => p.searchId === answer.searchId);
      if (!entry) return false;
      finish(sessionId, entry, {
        items: answer.items,
        active: answer.active,
        symbols: answer.symbols,
      });
      return true;
    },
  };
}

export type RefSearch = ReturnType<typeof createRefSearch>;
