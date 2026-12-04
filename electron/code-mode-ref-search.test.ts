import http from 'http';
import { createEditorBridge, type EditorBridgeTarget } from './code-mode-editor-bridge.js';
import {
  EDITOR_BRIDGE_EVENTS_PATH,
  EDITOR_BRIDGE_SETTINGS,
  parseEditorBridgeEvent,
  parseEditorBridgeRequest,
  parseRefAnswer,
  REF_RESULT_MAX,
  type EditorBridgeEvent,
  type EditorBridgeEventBody,
  type RefAnswer,
} from './code-mode-editor-protocol.js';
import {
  CODE_MODE_ACTIVE_REF_CHANNEL,
  CODE_MODE_SEARCH_REFS_CHANNEL,
  codeModePanelApiAllowed,
} from './code-mode-panel.js';
import { createRefSearch, parseRefSearchRequest } from './code-mode-ref-search.js';
import { createBridgeClient } from './vscode-extension/src/bridge-client.js';
import { parseEventStream } from './vscode-extension/src/events-client.js';

const FILE = { kind: 'file' as const, name: 'a.ts', path: 'src/a.ts' };
const SYMBOL = {
  kind: 'symbol',
  name: 'render',
  path: 'src/view.ts',
  container: 'Widget',
  symbolKind: 'Function',
  startLine: 120,
  endLine: 164,
};

describe('reference search protocol', () => {
  it('parses a search and an active query event', () => {
    expect(
      parseEditorBridgeEvent({
        id: 'e1',
        type: 'refQuery',
        query: { searchId: 'r1', op: 'search', query: 'ren', kind: 'all', limit: 500 },
      }),
    ).toEqual({
      id: 'e1',
      type: 'refQuery',
      query: { searchId: 'r1', op: 'search', query: 'ren', kind: 'all', limit: REF_RESULT_MAX },
    });
    expect(
      parseEditorBridgeEvent({
        id: 'e2',
        type: 'refQuery',
        query: { searchId: 'r2', op: 'active' },
      }),
    ).toEqual({ id: 'e2', type: 'refQuery', query: { searchId: 'r2', op: 'active' } });
    for (const query of [
      { searchId: 'r1', op: 'search', query: 'x', kind: 'folders' },
      { searchId: '../r', op: 'active' },
      { searchId: 'r1', op: 'search', query: 'x'.repeat(201), kind: 'all' },
      { searchId: 'r1', op: 'delete' },
    ]) {
      expect(parseEditorBridgeEvent({ id: 'e1', type: 'refQuery', query })).toBeNull();
    }
  });

  it('parses an answer and drops items with absolute or escaping paths', () => {
    const parsed = parseEditorBridgeRequest({
      type: 'refAnswer',
      answer: {
        searchId: 'r1',
        items: [
          FILE,
          SYMBOL,
          { ...FILE, path: '/Users/me/work/a.ts' },
          { ...FILE, path: '../a.ts' },
          { ...SYMBOL, startLine: 9, endLine: 3 },
          { ...SYMBOL, startLine: undefined },
          { ...FILE, name: 'a\nb' },
        ],
        active: { path: 'src/a.ts', selection: { startLine: 3, endLine: 9 } },
        symbols: true,
      },
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        type: 'refAnswer',
        answer: {
          searchId: 'r1',
          items: [FILE, SYMBOL],
          active: { path: 'src/a.ts', selection: { startLine: 3, endLine: 9 } },
          symbols: true,
        },
      },
    });
    expect(parseRefAnswer({ searchId: 'r1', items: [], active: { path: 'C:/x.ts' } })?.active).toBe(
      null,
    );
    expect(parseEditorBridgeRequest({ type: 'refAnswer', answer: { items: [] } }).ok).toBe(false);
  });

  it('validates what the panel may ask', () => {
    expect(parseRefSearchRequest({ query: 'a' })).toEqual({
      ok: true,
      value: { query: 'a', kind: 'all' },
    });
    expect(parseRefSearchRequest({ query: 'a', kind: 'symbol', limit: 999 })).toEqual({
      ok: true,
      value: { query: 'a', kind: 'symbol', limit: REF_RESULT_MAX },
    });
    expect(parseRefSearchRequest({ query: 3 }).ok).toBe(false);
    expect(parseRefSearchRequest({ query: 'a', kind: 'dirs' }).ok).toBe(false);
    expect(parseRefSearchRequest(null).ok).toBe(false);
  });
});

describe('createRefSearch', () => {
  function setup(opts: { hasWindow?: boolean; connected?: boolean; timeoutMs?: number } = {}) {
    const pushed: EditorBridgeEventBody[] = [];
    let n = 0;
    const search = createRefSearch({
      hasWindow: () => opts.hasWindow ?? true,
      connected: () => opts.connected ?? true,
      push: async (_sessionId, body) => {
        pushed.push(body);
        return { ok: true };
      },
      timeoutMs: opts.timeoutMs ?? 1000,
      newId: () => `r${++n}`,
    });
    return { search, pushed };
  }

  const answer = (searchId: string, items: unknown[] = [FILE]): RefAnswer =>
    parseRefAnswer({ searchId, items, active: null, symbols: false })!;

  it('pushes a query and resolves with the matching answer', async () => {
    const { search, pushed } = setup();
    const result = search.search('s1', { query: 'a', kind: 'all' });
    expect(pushed).toEqual([
      {
        type: 'refQuery',
        query: { searchId: 'r1', op: 'search', query: 'a', kind: 'all', limit: REF_RESULT_MAX },
      },
    ]);
    expect(search.answer('s1', answer('nope'))).toBe(false);
    expect(search.answer('s2', answer('r1'))).toBe(false);
    expect(search.answer('s1', answer('r1'))).toBe(true);
    expect(await result).toEqual({ items: [FILE], active: null, symbols: false });
  });

  it('resolves a superseded search empty and ignores its late answer', async () => {
    const { search } = setup();
    const first = search.search('s1', { query: 'a', kind: 'all' });
    const second = search.search('s1', { query: 'ab', kind: 'all' });
    expect(await first).toMatchObject({ items: [], reason: 'superseded' });
    expect(search.answer('s1', answer('r1'))).toBe(false);
    search.answer('s1', answer('r2', [SYMBOL]));
    expect((await second).items).toEqual([SYMBOL]);
  });

  it('keeps an active read apart from a search in flight', async () => {
    const { search } = setup();
    const found = search.search('s1', { query: 'a', kind: 'all' });
    const active = search.active('s1');
    search.answer(
      's1',
      parseRefAnswer({ searchId: 'r2', items: [], active: { path: 'src/a.ts' }, symbols: false })!,
    );
    expect((await active).active).toEqual({ path: 'src/a.ts', selection: null });
    search.answer('s1', answer('r1'));
    expect((await found).items).toEqual([FILE]);
  });

  it('times out when the editor does not answer', async () => {
    const { search } = setup({ timeoutMs: 10 });
    expect(await search.search('s1', { query: 'a', kind: 'all' })).toEqual({
      items: [],
      active: null,
      symbols: false,
      reason: 'timeout',
    });
  });

  it('answers empty with a reason when the editor is not ready or there is no window', async () => {
    const notReady = setup({ connected: false });
    expect(await notReady.search.search('s1', { query: 'a', kind: 'all' })).toMatchObject({
      items: [],
      reason: 'editor-not-ready',
    });
    expect(notReady.pushed).toEqual([]);
    const closed = setup({ hasWindow: false });
    expect(await closed.search.active('s1')).toMatchObject({ reason: 'no-window' });
  });

  it('answers empty when the push fails', async () => {
    const search = createRefSearch({
      hasWindow: () => true,
      connected: () => true,
      push: async () => ({ ok: false, error: 'closed' }),
    });
    expect(await search.search('s1', { query: 'a', kind: 'all' })).toMatchObject({
      reason: 'editor-not-ready',
    });
  });
});

describe('panel gate for the search channels', () => {
  const allowed = (origin: string, panelHubUrl: string | null, panelSessionId: string | null) =>
    codeModePanelApiAllowed({
      senderOrigin: origin,
      panelHubUrl,
      panelSessionId,
      isAllowedBridgeOrigin: (o) => o === 'https://hub.example.com',
    });

  it('allows only a registered panel on its own Hub origin', () => {
    expect(CODE_MODE_SEARCH_REFS_CHANNEL).toBe('code-mode:search-refs');
    expect(CODE_MODE_ACTIVE_REF_CHANNEL).toBe('code-mode:active-ref');
    expect(allowed('https://hub.example.com', 'https://hub.example.com', 's1')).toBe(true);
    expect(allowed('https://evil.example.com', 'https://hub.example.com', 's1')).toBe(false);
    expect(allowed('https://hub.example.com', null, null)).toBe(false);
  });
});

describe('search over the bridge', () => {
  const TARGET: EditorBridgeTarget = {
    sessionId: 's1',
    hubUrl: 'https://hub.test',
    projectId: 'p',
  };
  let bridge: ReturnType<typeof createEditorBridge> | null = null;
  afterEach(async () => {
    await bridge?.close();
    bridge = null;
  });

  it('round-trips a query to the extension and its answer back', async () => {
    let n = 0;
    // Read at call time, as main does.
    const search: { current: ReturnType<typeof createRefSearch> | null } = { current: null };
    bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
      newToken: () => `token-${++n}`,
      refAnswer: (sessionId, a) => search.current!.answer(sessionId, a),
    });
    const b = bridge;
    search.current = createRefSearch({
      hasWindow: () => true,
      connected: (id) => b.connected(id),
      push: (id, body) => b.push(id, body),
      newId: () => 'q1',
    });
    const settings = await bridge.register(TARGET).settings;
    const port = Number(settings[EDITOR_BRIDGE_SETTINGS.port]);
    const token = settings[EDITOR_BRIDGE_SETTINGS.token];
    expect(bridge.connected('s1')).toBe(false);
    expect(await search.current.search('s1', { query: 'a', kind: 'all' })).toMatchObject({
      reason: 'editor-not-ready',
    });

    const client = createBridgeClient({ port, token, sessionId: 's1' });
    const events: EditorBridgeEvent[] = [];
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: EDITOR_BRIDGE_EVENTS_PATH,
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          const parsed = parseEventStream(buffer + chunk);
          buffer = parsed.rest;
          for (const d of parsed.events) {
            const event = parseEditorBridgeEvent(JSON.parse(d))!;
            events.push(event);
            if (event.type !== 'refQuery') continue;
            void client({ type: 'ack', id: event.id });
            void client({
              type: 'refAnswer',
              answer: {
                searchId: event.query.searchId,
                items: [FILE],
                active: null,
                symbols: false,
              },
            });
          }
        });
        res.on('error', () => {});
      },
    );
    req.on('error', () => {});
    req.end();
    const end = Date.now() + 1000;
    while (!bridge.connected('s1')) {
      if (Date.now() > end) throw new Error('stream did not open');
      await new Promise((r) => setTimeout(r, 5));
    }
    const result = await search.current.search('s1', { query: 'a', kind: 'file' });
    expect(result).toEqual({ items: [FILE], active: null, symbols: false });
    expect(events.map((e) => e.type)).toEqual(['refQuery']);
    req.destroy();
  });
});
