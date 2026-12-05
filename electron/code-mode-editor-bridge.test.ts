import http from 'http';
import {
  bearerToken,
  createEditorBridge,
  createHubSessionContextLoader,
  type EditorBridgeTarget,
} from './code-mode-editor-bridge.js';
import {
  EDITOR_BRIDGE_SETTINGS,
  EDITOR_BRIDGE_PATH,
  type EditorSessionContext,
} from './code-mode-editor-protocol.js';
import { createBridgeClient } from './vscode-extension/src/bridge-client.js';

const TARGET: EditorBridgeTarget = {
  sessionId: 's1',
  hubUrl: 'https://hub.example.com',
  projectId: 'p',
};

function setup(context: Partial<EditorSessionContext> = {}) {
  const focusPanelTab = vi.fn((_sessionId: string, _tab: string) => true);
  const loadContext = vi.fn(async (target: EditorBridgeTarget) => ({
    sessionId: target.sessionId,
    card: { id: 'c1234567890', shortId: 'c1234567', title: 'Card' },
    epicId: 'e1',
    ...context,
  }));
  let n = 0;
  const bridge = createEditorBridge({
    focusPanelTab,
    loadContext,
    newToken: () => `token-${++n}`,
  });
  return { bridge, focusPanelTab, loadContext };
}

let bridges: Array<ReturnType<typeof createEditorBridge>> = [];
afterEach(async () => {
  await Promise.all(bridges.map((b) => b.close()));
  bridges = [];
});

describe('editor bridge messages', () => {
  it('refuses a missing or wrong token', async () => {
    const { bridge, focusPanelTab } = setup();
    bridge.register(TARGET);
    expect(await bridge.handle(null, { type: 'focusPanel', tab: 'chat' })).toMatchObject({
      status: 401,
      body: { ok: false, error: 'unauthorized' },
    });
    expect(await bridge.handle('token-2', { type: 'focusPanel', tab: 'chat' })).toMatchObject({
      status: 401,
    });
    expect(focusPanelTab).not.toHaveBeenCalled();
  });

  it('routes chat, board and epic to focusPanelTab for the token session', async () => {
    const { bridge, focusPanelTab } = setup();
    bridge.register({ ...TARGET, sessionId: 'other' });
    bridge.register(TARGET);
    for (const tab of ['chat', 'board', 'epic'] as const) {
      expect(await bridge.handle('token-2', { type: 'focusPanel', tab })).toEqual({
        status: 200,
        body: { ok: true },
      });
    }
    expect(focusPanelTab.mock.calls).toEqual([
      ['s1', 'chat'],
      ['s1', 'board'],
      ['s1', 'epic'],
    ]);
  });

  it('answers no-epic without focusing when the session has no epic', async () => {
    const { bridge, focusPanelTab } = setup({ epicId: null });
    bridge.register(TARGET);
    const reply = await bridge.handle('token-1', { type: 'focusPanel', tab: 'epic' });
    expect(reply).toMatchObject({ status: 409, body: { ok: false, error: 'no-epic' } });
    expect(focusPanelTab).not.toHaveBeenCalled();
  });

  it('still opens the epic tab when the Hub cannot be reached', async () => {
    const { bridge, focusPanelTab, loadContext } = setup();
    loadContext.mockRejectedValue(new Error('offline'));
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'focusPanel', tab: 'epic' })).toMatchObject({
      status: 200,
    });
    expect(focusPanelTab).toHaveBeenCalledWith('s1', 'epic');
  });

  it('returns the session context', async () => {
    const { bridge, loadContext } = setup();
    bridge.register(TARGET);
    const reply = await bridge.handle('token-1', { type: 'context' });
    expect(reply.body).toEqual({
      ok: true,
      context: {
        sessionId: 's1',
        card: { id: 'c1234567890', shortId: 'c1234567', title: 'Card' },
        epicId: 'e1',
      },
    });
    expect(loadContext).toHaveBeenCalledWith(TARGET);
  });

  it('opens Settings, AI providers in the desktop app', async () => {
    const openAiProviders = vi.fn(async () => true);
    const bridge = createEditorBridge({
      focusPanelTab: vi.fn(() => true),
      loadContext: vi.fn(),
      openAiProviders,
      newToken: () => 'token-1',
    });
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'openAiProviders' })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(openAiProviders).toHaveBeenCalledTimes(1);
    openAiProviders.mockResolvedValueOnce(false);
    expect(await bridge.handle('token-1', { type: 'openAiProviders' })).toMatchObject({
      status: 503,
      body: { ok: false, error: 'unavailable' },
    });
  });

  it("closes the session's window when the extension asks (Close Editor with no tabs)", async () => {
    const closeWindow = vi.fn((sessionId: string) => sessionId === TARGET.sessionId);
    const bridge = createEditorBridge({
      focusPanelTab: vi.fn(() => true),
      loadContext: vi.fn(),
      closeWindow,
      newToken: () => 'token-1',
    });
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'closeWindow' })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(closeWindow).toHaveBeenCalledWith(TARGET.sessionId);
    closeWindow.mockReturnValueOnce(false);
    expect(await bridge.handle('token-1', { type: 'closeWindow' })).toMatchObject({
      status: 404,
      body: { ok: false, error: 'no-window' },
    });
  });

  it('rejects unknown messages and tabs', async () => {
    const { bridge } = setup();
    bridge.register(TARGET);
    expect((await bridge.handle('token-1', { type: 'openFile' })).status).toBe(400);
    expect((await bridge.handle('token-1', { type: 'focusPanel', tab: 'nope' })).status).toBe(400);
  });

  it('reports a closed window', async () => {
    const { bridge, focusPanelTab } = setup();
    focusPanelTab.mockReturnValue(false);
    bridge.register(TARGET);
    expect(await bridge.handle('token-1', { type: 'focusPanel', tab: 'chat' })).toMatchObject({
      status: 404,
      body: { error: 'no-window' },
    });
  });

  it('refuses a revoked token', async () => {
    const { bridge } = setup();
    const reg = bridge.register(TARGET);
    reg.revoke();
    expect((await bridge.handle('token-1', { type: 'context' })).status).toBe(401);
  });

  it('parses bearer tokens', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer abc')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});

function post(
  port: number,
  opts: { token?: string; headers?: Record<string, string>; path?: string; body?: string },
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: opts.path ?? EDITOR_BRIDGE_PATH,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(opts.body ?? JSON.stringify({ type: 'focusPanel', tab: 'chat' }));
  });
}

describe('editor bridge over HTTP', () => {
  it("listens on loopback and hands the port, token and session to the window's workspace settings", async () => {
    const { bridge } = setup();
    bridges.push(bridge);
    const env = await bridge.register(TARGET).settings;
    expect(env).toEqual({
      [EDITOR_BRIDGE_SETTINGS.port]: String(bridge.port()),
      [EDITOR_BRIDGE_SETTINGS.token]: 'token-1',
      [EDITOR_BRIDGE_SETTINGS.sessionId]: 's1',
    });
  });

  it('refuses requests without the token, from a browser origin, or to another path', async () => {
    const { bridge, focusPanelTab } = setup();
    bridges.push(bridge);
    await bridge.register(TARGET).settings;
    const port = bridge.port()!;
    expect((await post(port, {})).status).toBe(401);
    expect((await post(port, { token: 'wrong' })).status).toBe(401);
    expect(
      (await post(port, { token: 'token-1', headers: { Origin: 'https://evil.example' } })).status,
    ).toBe(403);
    expect((await post(port, { token: 'token-1', headers: { Host: 'evil.example' } })).status).toBe(
      403,
    );
    expect((await post(port, { token: 'token-1', path: '/other' })).status).toBe(403);
    expect((await post(port, { token: 'token-1', body: 'not json' })).status).toBe(400);
    expect(focusPanelTab).not.toHaveBeenCalled();
    expect((await post(port, { token: 'token-1' })).status).toBe(200);
    expect(focusPanelTab).toHaveBeenCalledWith('s1', 'chat');
  });

  it('works end to end with the extension client', async () => {
    const { bridge, focusPanelTab } = setup({ epicId: null });
    bridges.push(bridge);
    const env = await bridge.register(TARGET).settings;
    const send = createBridgeClient({
      port: Number(env[EDITOR_BRIDGE_SETTINGS.port]),
      token: env[EDITOR_BRIDGE_SETTINGS.token],
      sessionId: 's1',
    });
    expect(await send({ type: 'focusPanel', tab: 'board' })).toEqual({ ok: true });
    expect(focusPanelTab).toHaveBeenCalledWith('s1', 'board');
    expect(await send({ type: 'focusPanel', tab: 'epic' })).toMatchObject({
      ok: false,
      error: 'no-epic',
    });
    const ctx = await send({ type: 'context' });
    expect(ctx).toMatchObject({ ok: true, context: { card: { shortId: 'c1234567' } } });

    const stranger = createBridgeClient({ port: bridge.port()!, token: 'nope', sessionId: 's1' });
    expect(await stranger({ type: 'context' })).toMatchObject({ ok: false, error: 'unauthorized' });
  });
});

describe('createHubSessionContextLoader', () => {
  it('reads the linked card from the summary and the epic from the session', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/summary')) {
        return Response.json({
          linkedCard: { id: '22890ff9-06b2-451d-ba33-f30142fa8e3a', title: 'Extension' },
        });
      }
      return Response.json({ id: 's1', linked_epic_id: 'epic-9', finalize_automation: 'push' });
    });
    const load = createHubSessionContextLoader({
      getKey: () => 'ahub_key',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await load({ ...TARGET, hubUrl: 'https://hub.example.com/prefix/' })).toEqual({
      sessionId: 's1',
      card: { id: '22890ff9-06b2-451d-ba33-f30142fa8e3a', shortId: '22890ff9', title: 'Extension' },
      epicId: 'epic-9',
      finalizeLevel: 'push',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://hub.example.com/prefix/api/sessions/s1/summary',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-API-Key': 'ahub_key' }),
        redirect: 'error',
      }),
    );
  });

  it('returns no card and no epic for an unlinked session', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      Response.json(url.endsWith('/summary') ? { linkedCard: null } : { linked_epic_id: null }),
    );
    const load = createHubSessionContextLoader({
      getKey: () => 'k',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await load(TARGET)).toEqual({
      sessionId: 's1',
      card: null,
      epicId: null,
      finalizeLevel: null,
    });
  });

  it('fails on an HTTP error', async () => {
    const load = createHubSessionContextLoader({
      getKey: () => 'k',
      fetch: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
    });
    await expect(load(TARGET)).rejects.toThrow(/HTTP 401/);
  });
});
