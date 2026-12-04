import http from 'http';
import { createEditorBridge, type EditorBridgeTarget } from './code-mode-editor-bridge.js';
import { EDITOR_BRIDGE_AI_PATH, type AiStreamResult } from './code-mode-ai-protocol.js';
import { EDITOR_BRIDGE_PATH, EDITOR_BRIDGE_SETTINGS } from './code-mode-editor-protocol.js';
import type { AiStreamCall } from './ai-model-gateway.js';
import { streamAi } from './vscode-extension/src/ai-client.js';
import type { BridgeConfig } from './vscode-extension/src/bridge-client.js';

const TARGET: EditorBridgeTarget = {
  sessionId: 's1',
  hubUrl: 'https://hub.example.com',
  projectId: 'p',
};

const OK: AiStreamResult = {
  ok: true,
  text: 'ab',
  finishReason: 'stop',
  usage: { inputTokens: 1, outputTokens: 2, cachedInputTokens: null },
  provider: 'openai',
  model: 'm',
};

let bridges: Array<ReturnType<typeof createEditorBridge>> = [];
afterEach(async () => {
  await Promise.all(bridges.map((b) => b.close()));
  bridges = [];
});

/** A gateway stand-in: `behave` drives the call; calls are recorded. */
function fakeAi(behave: (call: AiStreamCall) => Promise<AiStreamResult>) {
  const calls: AiStreamCall[] = [];
  return {
    calls,
    stream: vi.fn(async (call: AiStreamCall) => {
      calls.push(call);
      return behave(call);
    }),
    cancelWindow: vi.fn(),
  };
}

/** Resolves with `cancelled` once the call's signal aborts. */
function untilAborted(call: AiStreamCall): Promise<AiStreamResult> {
  return new Promise((resolve) => {
    const done = () =>
      resolve({ ok: false, text: '', error: { kind: 'cancelled', message: 'Cancelled.' } });
    if (call.signal?.aborted) done();
    else call.signal?.addEventListener('abort', done);
  });
}

async function setup(ai?: ReturnType<typeof fakeAi>, opts: { noAi?: boolean } = {}) {
  let n = 0;
  const bridge = createEditorBridge({
    focusPanelTab: () => true,
    loadContext: async () => ({ sessionId: 's1', card: null, epicId: null }),
    newToken: () => `token-${++n}`,
    ...(opts.noAi ? {} : { ai: ai ?? fakeAi(async () => OK) }),
  });
  bridges.push(bridge);
  const reg = bridge.register(TARGET);
  const settings = await reg.settings;
  const config: BridgeConfig = {
    port: Number(settings[EDITOR_BRIDGE_SETTINGS.port]),
    token: settings[EDITOR_BRIDGE_SETTINGS.token],
    sessionId: 's1',
  };
  return { bridge, reg, config };
}

function post(
  port: number,
  urlPath: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        agent: false,
        headers: { 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('editor bridge AI route', () => {
  it('streams deltas and the result to the extension client', async () => {
    const ai = fakeAi(async (call) => {
      call.onDelta('a');
      await new Promise((r) => setTimeout(r, 5));
      call.onDelta('b');
      return OK;
    });
    const { config } = await setup(ai);
    const seen: string[] = [];
    const result = await streamAi(
      config,
      { purpose: 'completion', prompt: 'x' },
      { onDelta: (t) => seen.push(t) },
    );
    expect(seen).toEqual(['a', 'b']);
    expect(result).toEqual(OK);
    expect(ai.calls[0].windowKey).toBe(config.token);
    expect(ai.calls[0].request).toEqual({ purpose: 'completion', prompt: 'x' });
  });

  it('passes a typed gateway error through', async () => {
    const ai = fakeAi(async () => ({
      ok: false,
      text: '',
      error: { kind: 'rate_limited', message: 'Slow down.', retryAfterSeconds: 3 },
    }));
    const { config } = await setup(ai);
    expect(await streamAi(config, { purpose: 'edit', prompt: 'x' })).toEqual({
      ok: false,
      text: '',
      error: { kind: 'rate_limited', message: 'Slow down.', retryAfterSeconds: 3 },
    });
  });

  it('refuses a missing, wrong or revoked token before calling the gateway', async () => {
    const ai = fakeAi(async () => OK);
    const { config, reg } = await setup(ai);
    const body = JSON.stringify({ purpose: 'completion', prompt: 'x' });
    expect((await post(config.port, EDITOR_BRIDGE_AI_PATH, body)).status).toBe(401);
    expect(
      (await post(config.port, EDITOR_BRIDGE_AI_PATH, body, { Authorization: 'Bearer nope' }))
        .status,
    ).toBe(401);
    reg.revoke();
    expect(await streamAi(config, { purpose: 'completion', prompt: 'x' })).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', message: 'Missing or unknown bridge token.' },
    });
    expect(ai.stream).not.toHaveBeenCalled();
  });

  it('refuses a browser page', async () => {
    const { config } = await setup();
    const res = await post(config.port, EDITOR_BRIDGE_AI_PATH, '{}', {
      Authorization: `Bearer ${config.token}`,
      Origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });

  it('takes a larger body than other messages, up to its own cap', async () => {
    const ai = fakeAi(async () => OK);
    const { config } = await setup(ai);
    const auth = { Authorization: `Bearer ${config.token}` };
    const big = JSON.stringify({ purpose: 'edit', prompt: 'x'.repeat(200_000) });
    expect((await post(config.port, EDITOR_BRIDGE_PATH, big, auth)).status).toBe(413);
    // Full result on failure, so a flake shows the error kind.
    const large = await streamAi(config, { purpose: 'edit', prompt: 'x'.repeat(200_000) });
    expect(large.ok ? 'ok' : large.error).toBe('ok');
    expect(ai.stream).toHaveBeenCalledTimes(1);
    // Over the cap: refused, or the connection is dropped mid-upload; never handled.
    const huge = JSON.stringify({ purpose: 'edit', prompt: 'x'.repeat(1024 * 1024) });
    const res = await post(config.port, EDITOR_BRIDGE_AI_PATH, huge, auth).catch(() => null);
    if (res) expect(res.status).toBe(413);
    expect(ai.stream).toHaveBeenCalledTimes(1);
    // The client refuses it before connecting.
    expect(
      await streamAi(config, { purpose: 'edit', prompt: 'x'.repeat(1024 * 1024) }),
    ).toMatchObject({ ok: false, error: { kind: 'context_too_long' } });
  });

  it('cancels the gateway call when the extension aborts', async () => {
    const ai = fakeAi(async (call) => {
      call.onDelta('a');
      return untilAborted(call);
    });
    const { config } = await setup(ai);
    const controller = new AbortController();
    const seen: string[] = [];
    const pending = streamAi(
      config,
      { purpose: 'completion', prompt: 'x' },
      {
        signal: controller.signal,
        onDelta: (t) => seen.push(t),
      },
    );
    await vi.waitFor(() => expect(seen).toEqual(['a']));
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, text: 'a', error: { kind: 'cancelled' } });
    await vi.waitFor(() => expect(ai.calls[0].signal?.aborted).toBe(true));
  });

  it('cancels in-flight requests when the window token is revoked', async () => {
    const ai = fakeAi(untilAborted);
    const { config, reg } = await setup(ai);
    const pending = streamAi(config, { purpose: 'edit', prompt: 'x' });
    await vi.waitFor(() => expect(ai.calls).toHaveLength(1));
    reg.revoke();
    expect(ai.calls[0].signal?.aborted).toBe(true);
    expect(ai.cancelWindow).toHaveBeenCalledWith(config.token);
    expect(await pending).toMatchObject({ ok: false, error: { kind: 'cancelled' } });
  });

  it('says so when editor AI is not wired up', async () => {
    const { config } = await setup(undefined, { noAi: true });
    expect(await streamAi(config, { purpose: 'edit', prompt: 'x' })).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', message: 'Editor AI is not available here.' },
    });
  });
});
