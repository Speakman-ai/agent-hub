import http from 'http';
import {
  createEditorBridge,
  type EditorBridgeDeps,
  type EditorBridgeTarget,
} from './code-mode-editor-bridge.js';
import {
  EDITOR_BRIDGE_SETTINGS,
  EDITOR_BRIDGE_EVENTS_PATH,
  parseEditorBridgeEvent,
  parseEditorBridgeRequest,
  type EditorBridgeEvent,
  type EditorBridgeEventBody,
  type EditorSelection,
} from './code-mode-editor-protocol.js';
import { createBridgeClient } from './vscode-extension/src/bridge-client.js';
import {
  connectEvents,
  parseEventStream,
  reconnectDelay,
  RECONNECT_MAX_MS,
} from './vscode-extension/src/events-client.js';

const TARGET: EditorBridgeTarget = {
  sessionId: 's1',
  hubUrl: 'https://hub.example.com',
  projectId: 'p',
};
const OPEN: EditorBridgeEventBody = { type: 'openFile', path: '/work/s1/a.ts', line: 3, column: 1 };
const SELECTION: EditorSelection = {
  path: 'src/a.ts',
  startLine: 2,
  endLine: 4,
  languageId: 'typescript',
  text: 'x',
};

let bridges: Array<ReturnType<typeof createEditorBridge>> = [];
afterEach(async () => {
  await Promise.all(bridges.map((b) => b.close()));
  bridges = [];
});

function setup(deps: Partial<EditorBridgeDeps> = {}) {
  let n = 0;
  const bridge = createEditorBridge({
    focusPanelTab: () => true,
    loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
    newToken: () => `token-${++n}`,
    holdMs: 200,
    ...deps,
  });
  bridges.push(bridge);
  return bridge;
}

/** Open the events stream; resolves with its status and a reader for received events. */
function openStream(
  port: number,
  opts: { token?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; events: EditorBridgeEvent[]; close(): void }> {
  return new Promise((resolve, reject) => {
    const events: EditorBridgeEvent[] = [];
    let buffer = '';
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: EDITOR_BRIDGE_EVENTS_PATH,
        method: 'GET',
        headers: {
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          const parsed = parseEventStream(buffer + chunk);
          buffer = parsed.rest;
          for (const d of parsed.events) events.push(JSON.parse(d) as EditorBridgeEvent);
        });
        res.on('error', () => {});
        resolve({ status: res.statusCode ?? 0, events, close: () => req.destroy() });
      },
    );
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });
}

const until = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('protocol', () => {
  it('parses a job log target on the chat tab only', () => {
    const log = { runId: 'run-1', stepIndex: 4, name: 'lint' };
    expect(parseEditorBridgeRequest({ type: 'focusPanel', tab: 'chat', target: { log } })).toEqual({
      ok: true,
      value: { type: 'focusPanel', tab: 'chat', target: { log } },
    });
    expect(
      parseEditorBridgeRequest({
        type: 'focusPanel',
        tab: 'chat',
        target: { log: { runId: 'run-1', stepIndex: 4 } },
      }),
    ).toEqual({
      ok: true,
      value: { type: 'focusPanel', tab: 'chat', target: { log: { ...log, name: null } } },
    });
    for (const bad of [
      { tab: 'board', target: { log } },
      { tab: 'chat', target: { log: { ...log, stepIndex: 0 } } },
      { tab: 'chat', target: { log: { ...log, stepIndex: 1.5 } } },
      { tab: 'chat', target: { log: { ...log, runId: '../x' } } },
      { tab: 'chat', target: { log, cardId: 'c1' } },
    ]) {
      expect(parseEditorBridgeRequest({ type: 'focusPanel', ...bad }).ok).toBe(false);
    }
  });

  it('parses sendSelection and refuses absolute or escaping paths', () => {
    expect(parseEditorBridgeRequest({ type: 'sendSelection', selection: SELECTION })).toEqual({
      ok: true,
      value: { type: 'sendSelection', selection: SELECTION },
    });
    for (const path of [
      '/etc/passwd',
      '../x.ts',
      'a/../../x.ts',
      'C:/x.ts',
      'a\\b.ts',
      '',
      'a//b',
    ]) {
      expect(
        parseEditorBridgeRequest({ type: 'sendSelection', selection: { ...SELECTION, path } }).ok,
      ).toBe(false);
    }
    expect(
      parseEditorBridgeRequest({
        type: 'sendSelection',
        selection: { ...SELECTION, startLine: 5, endLine: 4 },
      }).ok,
    ).toBe(false);
    expect(
      parseEditorBridgeRequest({ type: 'sendSelection', selection: { ...SELECTION, startLine: 0 } })
        .ok,
    ).toBe(false);
  });

  it('accepts the wiki tab', () => {
    expect(parseEditorBridgeRequest({ type: 'focusPanel', tab: 'wiki' }).ok).toBe(true);
  });

  it('parses openFile events and drops malformed ones', () => {
    expect(parseEditorBridgeEvent({ ...OPEN, id: 'e1' })).toEqual({ ...OPEN, id: 'e1' });
    const quiet = { ...OPEN, id: 'e1', preserveFocus: true };
    expect(parseEditorBridgeEvent(quiet)).toEqual(quiet);
    expect(parseEditorBridgeEvent(OPEN)).toBeNull();
    expect(parseEditorBridgeEvent({ ...OPEN, id: 'e1', line: 0 })).toBeNull();
    expect(parseEditorBridgeEvent({ ...OPEN, path: '' })).toBeNull();
    expect(parseEditorBridgeEvent({ type: 'other' })).toBeNull();
  });

  it('splits an event stream across chunks', () => {
    const a = parseEventStream(': hi\n\ndata: {"a":1}\n\ndata: {"b"');
    expect(a).toEqual({ events: ['{"a":1}'], rest: 'data: {"b"' });
    expect(parseEventStream(`${a.rest}:2}\r\n\r\n`)).toEqual({ events: ['{"b":2}'], rest: '' });
  });

  it('backs off exponentially up to a cap', () => {
    expect(reconnectDelay(0)).toBe(500);
    expect(reconnectDelay(1)).toBe(1000);
    expect(reconnectDelay(40)).toBe(RECONNECT_MAX_MS);
  });
});

describe('sendSelection (extension to main)', () => {
  it('routes the selection to the token session', async () => {
    const sendSelection = vi.fn(() => ({ ok: true as const }));
    const bridge = setup({ sendSelection });
    bridge.register({ ...TARGET, sessionId: 'other' });
    bridge.register(TARGET);
    expect(await bridge.handle('token-2', { type: 'sendSelection', selection: SELECTION })).toEqual(
      { status: 200, body: { ok: true } },
    );
    expect(sendSelection).toHaveBeenCalledWith('s1', SELECTION);
  });

  it('passes no-panel back and refuses without a token', async () => {
    const sendSelection = vi.fn(() => ({
      ok: false as const,
      error: 'no-panel' as const,
      message: 'The Agent Hub panel is offline.',
    }));
    const bridge = setup({ sendSelection });
    bridge.register(TARGET);
    expect(
      await bridge.handle('token-1', { type: 'sendSelection', selection: SELECTION }),
    ).toMatchObject({ status: 409, body: { ok: false, error: 'no-panel' } });
    expect(
      (await bridge.handle(null, { type: 'sendSelection', selection: SELECTION })).status,
    ).toBe(401);
    expect(sendSelection).toHaveBeenCalledTimes(1);
  });

  it('works over HTTP with the extension client', async () => {
    const sendSelection = vi.fn(() => ({ ok: true as const }));
    const bridge = setup({ sendSelection });
    const env = await bridge.register(TARGET).settings;
    const send = createBridgeClient({
      port: Number(env[EDITOR_BRIDGE_SETTINGS.port]),
      token: env[EDITOR_BRIDGE_SETTINGS.token],
      sessionId: 's1',
    });
    expect(await send({ type: 'sendSelection', selection: SELECTION })).toEqual({ ok: true });
    expect(sendSelection).toHaveBeenCalledWith('s1', SELECTION);
  });
});

describe('events stream (main to extension)', () => {
  /** The extension's ack, as extension.ts sends it on receipt. */
  const ack = (bridge: ReturnType<typeof setup>, token: string, event: EditorBridgeEvent) =>
    bridge.handle(token, { type: 'ack', id: event.id });

  it('refuses no token, a wrong token, a browser origin and a revoked token', async () => {
    const bridge = setup();
    const reg = bridge.register(TARGET);
    await reg.settings;
    const port = bridge.port()!;
    expect((await openStream(port)).status).toBe(401);
    expect((await openStream(port, { token: 'wrong' })).status).toBe(401);
    expect(
      (await openStream(port, { token: 'token-1', headers: { Origin: 'https://evil.example' } }))
        .status,
    ).toBe(403);
    reg.revoke();
    expect((await openStream(port, { token: 'token-1' })).status).toBe(401);
  });

  it("delivers a push to the session's stream only and resolves on the ack", async () => {
    const bridge = setup({ holdMs: 2000 });
    await bridge.register(TARGET).settings;
    bridge.register({ ...TARGET, sessionId: 'other' });
    const port = bridge.port()!;
    const mine = await openStream(port, { token: 'token-1' });
    const theirs = await openStream(port, { token: 'token-2' });
    let settled = false;
    const pending = bridge.push('s1', OPEN).then((r) => {
      settled = true;
      return r;
    });
    await until(() => mine.events.length === 1);
    expect(mine.events).toEqual([{ ...OPEN, id: expect.any(String) }]);
    expect(theirs.events).toEqual([]);
    expect(settled).toBe(false);
    // Another session's token cannot ack this event.
    await bridge.handle('token-2', { type: 'ack', id: mine.events[0].id });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    await ack(bridge, 'token-1', mine.events[0]);
    expect(await pending).toEqual({ ok: true });
    mine.close();
    theirs.close();
  });

  it('holds a push until the extension connects', async () => {
    const bridge = setup({ holdMs: 2000 });
    await bridge.register(TARGET).settings;
    const pending = bridge.push('s1', OPEN);
    const stream = await openStream(bridge.port()!, { token: 'token-1' });
    await until(() => stream.events.length === 1);
    await ack(bridge, 'token-1', stream.events[0]);
    expect(await pending).toEqual({ ok: true });
    stream.close();
  });

  it('resends an unacked event on the next stream after a reload', async () => {
    const bridge = setup({ holdMs: 2000 });
    await bridge.register(TARGET).settings;
    const first = await openStream(bridge.port()!, { token: 'token-1' });
    const pending = bridge.push('s1', OPEN);
    await until(() => first.events.length === 1);
    // The editor reloads before acking: the stream drops, a new one opens.
    first.close();
    const second = await openStream(bridge.port()!, { token: 'token-1' });
    await until(() => second.events.length === 1);
    expect(second.events[0]).toEqual(first.events[0]);
    await ack(bridge, 'token-1', second.events[0]);
    expect(await pending).toEqual({ ok: true });
    second.close();
  });

  it('fails a push with a readable error when nobody acks in time', async () => {
    const bridge = setup({ holdMs: 30 });
    bridge.register(TARGET);
    expect(await bridge.push('s1', OPEN)).toEqual({
      ok: false,
      error: expect.stringMatching(/editor did not answer/),
    });
  });

  it('fails a pending push when the window closes, and a push for a closed window', async () => {
    const bridge = setup({ holdMs: 5000 });
    const reg = bridge.register(TARGET);
    const pending = bridge.push('s1', OPEN);
    reg.revoke();
    expect(await pending).toEqual({ ok: false, error: expect.stringMatching(/closed/) });
    expect(await bridge.push('s1', OPEN)).toMatchObject({ ok: false });
  });

  it('works end to end with the extension clients, across a reconnect', async () => {
    const bridge = setup({ holdMs: 2000 });
    const env = await bridge.register(TARGET).settings;
    const config = {
      port: Number(env[EDITOR_BRIDGE_SETTINGS.port]),
      token: env[EDITOR_BRIDGE_SETTINGS.token],
      sessionId: 's1',
    };
    const send = createBridgeClient(config);
    const received: EditorBridgeEvent[] = [];
    const onEvent = (e: EditorBridgeEvent) => {
      received.push(e);
      void send({ type: 'ack', id: e.id });
    };
    const conn = connectEvents(config, onEvent);
    expect(await bridge.push('s1', OPEN)).toEqual({ ok: true });
    conn.dispose();
    // Pushed while no extension is connected; delivered once it is back.
    const pending = bridge.push('s1', { ...OPEN, line: 9 });
    const again = connectEvents(config, onEvent);
    expect(await pending).toEqual({ ok: true });
    expect(received.map((e) => (e.type === 'openFile' ? e.line : null))).toEqual([3, 9]);
    again.dispose();
  });
});

describe('automated turn (status bar item)', () => {
  it('parses the event and the stop request', () => {
    expect(
      parseEditorBridgeEvent({
        type: 'automatedTurn',
        id: 'e1',
        state: { source: 'Poller', startedAt: 5, stopping: false },
      }),
    ).toEqual({
      type: 'automatedTurn',
      id: 'e1',
      state: { source: 'Poller', startedAt: 5, stopping: false },
    });
    expect(parseEditorBridgeEvent({ type: 'automatedTurn', id: 'e2', state: null })).toEqual({
      type: 'automatedTurn',
      id: 'e2',
      state: null,
    });
    expect(parseEditorBridgeEvent({ type: 'automatedTurn', id: 'e3', state: { source: '' } })).toBe(
      null,
    );
    expect(parseEditorBridgeRequest({ type: 'stopAutomatedTurn' })).toEqual({
      ok: true,
      value: { type: 'stopAutomatedTurn' },
    });
  });

  it('stops the turn on the token session and says when none runs', async () => {
    const stop = vi.fn((sessionId: string) => sessionId === 's1');
    const bridge = setup({ automatedTurn: { stop, replay: () => {} } });
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'stopAutomatedTurn' })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(stop).toHaveBeenCalledWith('s1');
    bridge.register({ ...TARGET, sessionId: 'other' });
    expect((await bridge.handle('token-2', { type: 'stopAutomatedTurn' })).status).toBe(404);
  });
});

describe('AI provider readiness', () => {
  const ack = (bridge: ReturnType<typeof setup>, token: string, event: EditorBridgeEvent) =>
    bridge.handle(token, { type: 'ack', id: event.id });

  it('answers which editor AI purposes have a provider, without a model request', async () => {
    const aiProviders = vi.fn(() => ({ completion: false, edit: true }));
    const bridge = setup({ aiProviders });
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'aiProviders' })).toEqual({
      status: 200,
      body: { ok: true, aiProviders: { completion: false, edit: true } },
    });
    aiProviders.mockImplementationOnce(() => {
      throw new Error('keystore locked');
    });
    expect(await bridge.handle('token-1', { type: 'aiProviders' })).toMatchObject({
      status: 503,
      body: { ok: false, error: 'unavailable' },
    });
    const without = setup({ newToken: () => 'other-token' });
    without.register(TARGET);
    expect((await without.handle('other-token', { type: 'aiProviders' })).status).toBe(503);
  });

  it('sends the state when a stream opens, and broadcasts changes to every window', async () => {
    let ready = { completion: false, edit: false };
    const bridge = setup({ holdMs: 2000, aiProviders: () => ready });
    await bridge.register(TARGET).settings;
    bridge.register({ ...TARGET, sessionId: 'other' });
    const port = bridge.port()!;
    const mine = await openStream(port, { token: 'token-1' });
    const theirs = await openStream(port, { token: 'token-2' });
    await until(() => mine.events.length === 1 && theirs.events.length === 1);
    expect(mine.events[0]).toMatchObject({ type: 'aiProviders', state: ready });
    await ack(bridge, 'token-1', mine.events[0]);
    await ack(bridge, 'token-2', theirs.events[0]);

    ready = { completion: true, edit: true };
    bridge.broadcast({ type: 'aiProviders', state: ready });
    await until(() => mine.events.length === 2 && theirs.events.length === 2);
    expect(mine.events[1]).toMatchObject({ type: 'aiProviders', state: ready });
    expect(theirs.events[1]).toMatchObject({ type: 'aiProviders', state: ready });
    mine.close();
    theirs.close();
  });

  it('parses the request and event, and drops a malformed state', () => {
    expect(parseEditorBridgeRequest({ type: 'aiProviders' })).toEqual({
      ok: true,
      value: { type: 'aiProviders' },
    });
    expect(
      parseEditorBridgeEvent({
        type: 'aiProviders',
        id: 'e1',
        state: { completion: true, edit: false },
      }),
    ).toEqual({ type: 'aiProviders', id: 'e1', state: { completion: true, edit: false } });
    expect(
      parseEditorBridgeEvent({ type: 'aiProviders', id: 'e1', state: { completion: 'yes' } }),
    ).toBeNull();
    expect(parseEditorBridgeEvent({ type: 'aiProviders', id: 'e1' })).toBeNull();
  });
});

describe('turn changes event', () => {
  const base = {
    type: 'turnChanges',
    id: 'e1',
    turn: { turnId: 't1', startedAt: 'a', finishedAt: 'b', files: [], truncated: false },
  };
  const move = {
    from: { sha: 'a'.repeat(40), branch: 'feature' },
    to: { sha: 'b'.repeat(40), branch: null },
  };

  it('keeps a valid head move and drops a malformed one', () => {
    const parsed = parseEditorBridgeEvent({ ...base, turn: { ...base.turn, headMove: move } });
    expect(parsed?.type === 'turnChanges' && parsed.turn.headMove).toEqual(move);
    const bad = parseEditorBridgeEvent({
      ...base,
      turn: { ...base.turn, headMove: { from: move.from, to: { sha: 'nope', branch: 'x' } } },
    });
    expect(bad?.type === 'turnChanges' && 'headMove' in bad.turn).toBe(false);
  });
});
