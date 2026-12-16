import { describe, it, expect, vi } from 'vitest';
import {
  createSessionMessagesLoader,
  rebuildWindow,
  transcriptForSession,
  type OlderMessagesState,
} from './sessionReload';

const CURSOR_GONE = { status: 404, code: 'cursor_not_found' };

const msgs = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ id: `m${from + i}` }));

/** A loader over plain state, with a fake paginated endpoint of `total` messages. */
function setup({ total = 100, pageSize = 40, active = 'session-a' as string | null } = {}) {
  const state = {
    active,
    messages: [] as any[],
    older: { hasMore: false, loading: false } as OlderMessagesState,
    loadedFor: undefined as string | null | undefined,
    transcript: msgs(1, total),
  };
  const fetchMessages = vi.fn(async (_sid: string, opts: { limit: number; before?: string }) => {
    const end = opts.before
      ? state.transcript.findIndex((m) => m.id === opts.before)
      : state.transcript.length;
    // Like the server with strictCursor=1 (what api.getMessages sends).
    if (end < 0) throw Object.assign(new Error('Cursor message not found'), CURSOR_GONE);
    return state.transcript.slice(Math.max(0, end - opts.limit), end);
  });
  const setMessages = vi.fn((next: any) => {
    state.messages = typeof next === 'function' ? next(state.messages) : next;
  });
  const loader = createSessionMessagesLoader({
    fetchMessages,
    getActiveSessionId: () => state.active,
    getMessages: () => state.messages,
    setMessages,
    onOlderState: (s) => {
      state.older = s;
    },
    onSessionLoaded: (sid) => {
      state.loadedFor = sid;
    },
    pageSize,
  });
  return { state, fetchMessages, setMessages, loader };
}

const ids = (list: any[]) => list.map((m) => m.id);

describe('createSessionMessagesLoader', () => {
  it('opens a session with its newest page, not the whole transcript', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    expect(fetchMessages).toHaveBeenCalledWith('session-a', { limit: 40 });
    expect(ids(state.messages)).toEqual(ids(msgs(61, 100)));
    expect(state.older).toEqual({ hasMore: true, loading: false });
  });

  it('reports no older messages for a short transcript', async () => {
    const { state, loader } = setup({ total: 5 });
    await loader.reload();
    expect(state.messages).toHaveLength(5);
    expect(state.older).toEqual({ hasMore: false, loading: false });
  });

  it('prepends older pages until the start, without duplicates', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    await loader.loadOlder();
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 40, before: 'm61' });
    expect(ids(state.messages)).toEqual(ids(msgs(21, 100)));
    expect(state.older?.hasMore).toBe(true);
    await loader.loadOlder();
    expect(ids(state.messages)).toEqual(ids(msgs(1, 100)));
    expect(state.older?.hasMore).toBe(false);
    const calls = fetchMessages.mock.calls.length;
    await loader.loadOlder();
    expect(fetchMessages.mock.calls.length).toBe(calls);
  });

  it('pages older from the oldest server row even when a local row comes first', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    state.messages = [{ id: 'err-local' }, ...state.messages];
    await loader.loadOlder();
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 40, before: 'm61' });
    expect(ids(state.messages).slice(0, 2)).toEqual(['m21', 'm22']);
  });

  it('does not start a second older load while one is in flight', async () => {
    const { loader, fetchMessages } = setup();
    await loader.reload();
    const a = loader.loadOlder();
    const b = loader.loadOlder();
    await Promise.all([a, b]);
    expect(fetchMessages).toHaveBeenCalledTimes(2);
  });

  it('keeps loaded older pages when the same session is refreshed', async () => {
    const { state, loader } = setup();
    await loader.reload();
    await loader.loadOlder();
    state.transcript.push({ id: 'm101' });
    await loader.reload();
    expect(ids(state.messages)).toEqual([...ids(msgs(21, 100)), 'm101']);
    expect(state.older?.hasMore).toBe(true);
  });

  it('keeps live rows that are not in the page yet on refresh', async () => {
    const { state, loader } = setup();
    await loader.reload();
    state.messages = [...state.messages, { id: 'live-1' }];
    await loader.reload();
    expect(ids(state.messages).slice(-2)).toEqual(['m100', 'live-1']);
  });

  it('keeps the window and fetches the gap when more than a page arrived', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    await loader.loadOlder();
    const reading = state.messages[5];
    state.transcript.push(...msgs(101, 400));
    await loader.reload();
    expect(ids(state.messages)).toEqual(ids(msgs(21, 400)));
    expect(state.messages).toContain(reading);
    expect(state.older?.hasMore).toBe(true);
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 200, before: 'm161' });
  });

  it('never drops loaded rows however much was missed', async () => {
    const { state, loader } = setup();
    await loader.reload();
    await loader.loadOlder();
    const reading = state.messages[3];
    state.transcript.push(...msgs(101, 2600));
    await loader.reload();
    expect(ids(state.messages)).toEqual(ids(msgs(21, 2600)));
    expect(state.messages).toContain(reading);
  });

  it('keeps the window when fetching the gap fails part way', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    const loaded = state.messages;
    state.transcript.push(...msgs(101, 500));
    fetchMessages.mockImplementationOnce(async () => state.transcript.slice(-40));
    fetchMessages.mockRejectedValueOnce(new Error('network down'));
    await loader.reload();
    expect(state.messages).toBe(loaded);
  });

  it('replaces the window only when the transcript no longer has any loaded row', async () => {
    const { state, loader } = setup();
    await loader.reload();
    state.transcript = [{ id: 'fresh-1' }, { id: 'fresh-2' }];
    await loader.reload();
    expect(ids(state.messages)).toEqual(['fresh-1', 'fresh-2']);
    expect(state.older?.hasMore).toBe(false);
  });

  it('drops a refresh whose session changed while it fetched the gap', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    state.transcript.push(...msgs(101, 300));
    let release!: () => void;
    const endpoint = fetchMessages.getMockImplementation()!;
    fetchMessages.mockImplementationOnce(endpoint);
    fetchMessages.mockImplementationOnce(
      (sid, opts) =>
        new Promise((resolve) => {
          release = () => resolve(endpoint(sid, opts));
        }),
    );
    const refreshing = loader.reload();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    state.active = 'session-b';
    state.transcript = msgs(900, 905);
    const opening = loader.reload();
    release();
    await refreshing;
    await opening;
    expect(ids(state.messages)).toEqual(ids(msgs(900, 905)));
  });

  it('recovers missed messages when a queued prompt at the window start was promoted', async () => {
    const { state, fetchMessages, loader } = setup({ total: 40 });
    state.transcript[0] = { id: 'm1', role: 'user' } as any;
    await loader.reload();
    expect(state.messages).toHaveLength(40);
    // While disconnected: m1 is promoted to the end and m41..m100 arrive before it.
    state.transcript = [...msgs(2, 100), { id: 'm1', role: 'user', queued: false } as any];
    await loader.reload();
    expect(ids(state.messages)).toEqual([...ids(msgs(2, 100)), 'm1']);
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 200, before: 'm62' });
  });

  it('loads back to a pushed message older than the loaded pages', async () => {
    const { state, loader } = setup({ total: 1000 });
    await loader.reload();
    expect(await loader.loadThrough('m300')).toBe('found');
    expect(ids(state.messages)).toContain('m300');
    expect(state.messages.at(-1).id).toBe('m1000');
    expect(state.older).toEqual({ hasMore: true, loading: false });
    // Already loaded: no fetch.
    expect(await loader.loadThrough('m961')).toBe('found');
  });

  it('stops at the start of history when the pushed message is not in it', async () => {
    const { state, loader } = setup({ total: 300 });
    await loader.reload();
    expect(await loader.loadThrough('missing')).toBe('not_found');
    expect(state.messages).toHaveLength(300);
    expect(state.older?.hasMore).toBe(false);
  });

  it('applies an edit to a user message at the start of the window', async () => {
    const { state, loader } = setup({ total: 0 });
    state.transcript = [
      { id: 'u', role: 'user', content: 'first' },
      { id: 'a', role: 'assistant' },
    ] as any;
    await loader.reload();
    state.transcript = [
      { id: 'u', role: 'user', content: 'edited' },
      { id: 'a', role: 'assistant' },
    ] as any;
    await loader.reload();
    expect(state.messages.map((m) => m.content)).toEqual(['edited', undefined]);
  });

  it('keeps messages the server ordered before a promoted prompt that was the whole window', async () => {
    const { state, loader } = setup({ total: 0 });
    state.transcript = [{ id: 'u', role: 'user' }] as any;
    await loader.reload();
    state.transcript = [
      { id: 'a', role: 'assistant' },
      { id: 'u', role: 'user' },
    ] as any;
    await loader.reload();
    expect(ids(state.messages)).toEqual(['a', 'u']);
  });

  it('pages older from a surviving row after the oldest loaded message is deleted', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    state.transcript = state.transcript.filter((m) => m.id !== 'm61');
    await loader.reload();
    expect(ids(state.messages)).toEqual(ids(msgs(62, 100)));
    await loader.loadOlder();
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 40, before: 'm62' });
    expect(ids(state.messages).slice(0, 2)).toEqual(['m21', 'm22']);
    expect(state.older?.hasMore).toBe(true);
  });

  it('runs an older load requested during a refresh after it, from what it left', async () => {
    const { state, fetchMessages, loader } = setup({ total: 300 });
    await loader.reload();
    state.transcript.push(...msgs(301, 400));
    let releaseRefresh!: () => void;
    const endpoint = fetchMessages.getMockImplementation()!;
    fetchMessages.mockImplementationOnce(
      (sid, opts) =>
        new Promise((resolve) => {
          releaseRefresh = () => resolve(endpoint(sid, opts));
        }),
    );
    const refreshing = loader.reload();
    const scrolling = loader.loadOlder();
    await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf('function'));
    releaseRefresh();
    await refreshing;
    await scrolling;
    expect(ids(state.messages)).toEqual(ids(msgs(221, 400)));
    await loader.loadOlder();
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 40, before: 'm221' });
    expect(ids(state.messages)).toEqual(ids(msgs(181, 400)));
  });

  it('keeps a newer message when an older refresh response arrives late', async () => {
    const { state, fetchMessages, loader } = setup({ total: 1 });
    await loader.reload();
    let releaseA!: () => void;
    fetchMessages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          // Refresh A's response is the transcript before m2 arrived.
          const snapshot = state.transcript.slice();
          releaseA = () => resolve(snapshot);
        }),
    );
    const a = loader.reload();
    await vi.waitFor(() => expect(releaseA).toBeTypeOf('function'));
    state.transcript.push({ id: 'm2' });
    state.messages = [...state.messages, { id: 'm2' }];
    const b = loader.reload();
    releaseA();
    await a;
    await b;
    expect(ids(state.messages)).toEqual(['m1', 'm2']);
  });

  it('shares one refresh between requests made while it waits', async () => {
    const { fetchMessages, loader } = setup();
    await loader.reload();
    fetchMessages.mockClear();
    const held = loader.loadOlder();
    const r1 = loader.reload();
    const r2 = loader.reload();
    expect(r2).toBe(r1);
    await Promise.all([held, r1, r2]);
  });

  it('loads older from the next row when the oldest loaded one was removed locally', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    // A cancelled queued prompt: gone from the server and the screen, no refresh.
    state.transcript = state.transcript.filter((m) => m.id !== 'm61');
    state.messages = state.messages.filter((m) => m.id !== 'm61');
    await loader.loadOlder();
    expect(fetchMessages).toHaveBeenLastCalledWith('session-a', { limit: 40, before: 'm62' });
    expect(ids(state.messages)[0]).toBe('m21');
    expect(state.older).toEqual({ hasMore: true, loading: false });
  });

  it('recovers from a cursor the server no longer knows', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    // Deleted on the server while still on screen.
    state.transcript = state.transcript.filter((m) => m.id !== 'm61');
    await loader.loadOlder();
    expect(fetchMessages.mock.calls.slice(-2).map(([, o]) => o.before)).toEqual(['m61', 'm62']);
    expect(ids(state.messages).slice(0, 2)).toEqual(['m21', 'm22']);
    expect(state.older).toEqual({ hasMore: true, loading: false });
  });

  it('walks past several cursors the server no longer has', async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    state.transcript = state.transcript.filter((m) => m.id !== 'm61' && m.id !== 'm62');
    await loader.loadOlder();
    expect(fetchMessages.mock.calls.slice(-3).map(([, o]) => o.before)).toEqual([
      'm61',
      'm62',
      'm63',
    ]);
    expect(ids(state.messages).slice(0, 2)).toEqual(['m21', 'm22']);
    expect(state.older).toEqual({ hasMore: true, loading: false });
  });

  it('keeps older loading on when the server knows none of the rows on screen', async () => {
    const { state, loader } = setup({ total: 100 });
    await loader.reload();
    state.transcript = msgs(1, 20);
    await loader.loadOlder();
    expect(state.older).toEqual({ hasMore: true, loading: false });
  });

  it("starts a switched-to session's load without waiting on the old session's request", async () => {
    const { state, fetchMessages, loader } = setup();
    await loader.reload();
    let releaseA!: () => void;
    fetchMessages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseA = () => resolve(msgs(61, 100));
        }),
    );
    const refreshA = loader.reload();
    // Queued behind the held refresh in session A's lane.
    const olderA = loader.loadOlder();
    await vi.waitFor(() => expect(releaseA).toBeTypeOf('function'));
    state.active = 'session-b';
    state.transcript = msgs(500, 505);
    await loader.reload();
    expect(ids(state.messages)).toEqual(ids(msgs(500, 505)));
    const calls = fetchMessages.mock.calls.length;
    releaseA();
    await refreshA;
    await olderA;
    // A's late response and its queued older load change nothing for B.
    expect(fetchMessages.mock.calls.length).toBe(calls);
    expect(ids(state.messages)).toEqual(ids(msgs(500, 505)));
    expect(state.loadedFor).toBe('session-b');
  });

  it('ends older loading at the true start of history', async () => {
    const { state, loader } = setup({ total: 80 });
    await loader.reload();
    await loader.loadOlder();
    expect(state.older.hasMore).toBe(true);
    await loader.loadOlder();
    expect(ids(state.messages)).toEqual(ids(msgs(1, 80)));
    expect(state.older).toEqual({ hasMore: false, loading: false });
  });

  it('reports a failed lookup of a pushed message once, without retrying', async () => {
    const { state, fetchMessages, loader } = setup({ total: 1000 });
    await loader.reload();
    fetchMessages.mockRejectedValueOnce(new Error('network down'));
    expect(await loader.loadThrough('m5')).toBe('failed');
    expect(state.older).toEqual({ hasMore: true, loading: false });
  });

  it('queues a pushed-message lookup behind a scroll load, and drops repeat scroll loads', async () => {
    const { state, fetchMessages, loader } = setup({ total: 1000 });
    await loader.reload();
    fetchMessages.mockClear();
    const scrolling = loader.loadOlder();
    const repeat = loader.loadOlder();
    const lookup = loader.loadThrough('m5');
    await Promise.all([scrolling, repeat]);
    expect(await lookup).toBe('found');
    expect(fetchMessages.mock.calls[0][1]).toEqual({ limit: 40, before: 'm961' });
    expect(fetchMessages.mock.calls[1][1]).toEqual({ limit: 200, before: 'm921' });
    expect(ids(state.messages)).toContain('m5');
  });

  it('applies changed contents of loaded rows on refresh', async () => {
    const { state, loader } = setup({ total: 3 });
    await loader.reload();
    const untouched = state.messages[0];
    state.transcript = state.transcript.map((m) =>
      m.id === 'm3' ? { ...m, content: 'edited elsewhere' } : { ...m },
    );
    await loader.reload();
    expect(state.messages.map((m) => m.content)).toEqual([
      undefined,
      undefined,
      'edited elsewhere',
    ]);
    expect(state.messages[0]).toBe(untouched);
  });

  it('keeps the same array when a refresh brings nothing new', async () => {
    const { state, loader } = setup();
    await loader.reload();
    const before = state.messages;
    state.transcript = state.transcript.map((m) => ({ ...m }));
    await loader.reload();
    expect(state.messages).toBe(before);
  });

  it('replaces the window for a different session and drops its older load', async () => {
    const { state, loader } = setup();
    await loader.reload();
    const pending = loader.loadOlder();
    state.active = 'session-b';
    state.transcript = msgs(500, 510);
    await pending;
    await loader.reload();
    expect(ids(state.messages)).toEqual(ids(msgs(500, 510)));
    expect(state.older).toEqual({ hasMore: false, loading: false });
    expect(state.loadedFor).toBe('session-b');
  });

  it('clears messages and does not fetch when no session is active', async () => {
    const { state, fetchMessages, loader } = setup({ active: null });
    state.messages = [{ id: 'x' }];
    expect(await loader.reload()).toEqual([]);
    expect(state.messages).toEqual([]);
    expect(fetchMessages).not.toHaveBeenCalled();
  });

  it('discards the response if the active session changed mid-flight', async () => {
    const { state, setMessages, fetchMessages, loader } = setup();
    fetchMessages.mockImplementationOnce(async () => {
      state.active = 'session-b';
      return msgs(1, 3);
    });
    expect(await loader.reload()).toEqual([]);
    expect(setMessages).not.toHaveBeenCalled();
  });

  it('shows nothing when opening a session fails, and keeps the window when a refresh fails', async () => {
    const { state, fetchMessages, loader } = setup();
    fetchMessages.mockRejectedValueOnce(new Error('network down'));
    state.messages = [{ id: 'other-session' }];
    expect(await loader.reload()).toEqual([]);
    expect(state.messages).toEqual([]);

    await loader.reload();
    const loaded = state.messages;
    fetchMessages.mockRejectedValueOnce(new Error('network down'));
    await loader.reload();
    expect(state.messages).toBe(loaded);
  });
});

describe('rebuildWindow', () => {
  it('keeps rows before the anchor and local rows, and takes the server copy between', () => {
    const prev = [{ id: 'u0', role: 'user' }, { id: 'b', content: 'old' }, { id: 'local' }];
    const next = rebuildWindow(prev, [{ id: 'b', content: 'new' }, { id: 'c' }]);
    expect(next).toEqual([
      { id: 'u0', role: 'user' },
      { id: 'b', content: 'new' },
      { id: 'c' },
      { id: 'local' },
    ]);
    expect(next[0]).toBe(prev[0]);
  });
});

describe('transcriptForSession', () => {
  it('shows the transcript only for the session it was loaded for', () => {
    const rows = [{ id: 'old' }];
    expect(transcriptForSession(rows, 'a', 'a')).toBe(rows);
    expect(transcriptForSession(rows, 'a', 'b')).toEqual([]);
    expect(transcriptForSession(rows, null, null)).toEqual([]);
  });
});
