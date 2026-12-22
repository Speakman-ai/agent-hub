import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAiProviderGateway } from './ai-provider-auth.js';
import { createAiProviderStore, type AiProviderStore } from './ai-provider-store.js';
import { createAiModelGateway, requestMessages } from './ai-model-gateway.js';
import { createAiUsageStore } from './ai-usage-store.js';
import { fakeCipher } from './test/fake-key-cipher.js';
import type { AiProviderId } from '../shared/utils/aiProviders.js';

const ANTHROPIC_KEY = 'sk-ant-api03-gatewaysecret0123456789abcdef';
const OPENAI_KEY = 'sk-proj-gatewaysecret0123456789abcdef';
const GEMINI_KEY = 'AIzaSyGatewaySecret0123456789abcdef';
const CUSTOM_KEY = 'opaque-local-token-qwertyuiop';

const enc = new TextEncoder();

/** A provider stream that sends `chunks` and then ends, or hangs until aborted. */
function streamResponse(
  chunks: string[],
  opts: { hang?: boolean; signal?: AbortSignal | null; status?: number } = {},
) {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      if (!opts.hang) {
        c.close();
        return;
      }
      opts.signal?.addEventListener('abort', () =>
        c.error(new DOMException('This operation was aborted', 'AbortError')),
      );
    },
  });
  return new Response(body, {
    status: opts.status ?? 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const OPENAI_OK = [
  'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
  'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":2}}\n\n',
  'data: [DONE]\n\n',
];

type Call = { url: string; init: RequestInit; headers: Record<string, string>; body: any };

function fakeFetch(respond: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const call: Call = {
      url,
      init: init ?? {},
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body ? JSON.parse(String(init.body)) : null,
    };
    calls.push(call);
    return respond(call, calls.length);
  });
  return { fn, calls };
}

/** fetch that never answers until its signal aborts, like a hung endpoint. */
function hangingFetch() {
  const calls: Call[] = [];
  const fn = vi.fn(
    (url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        calls.push({ url, init: init ?? {}, headers: {}, body: null });
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('This operation was aborted', 'AbortError')),
        );
      }),
  );
  return { fn, calls };
}

let dir: string;
let store: AiProviderStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-'));
  store = createAiProviderStore(dir, fakeCipher());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setUp(provider: AiProviderId, model = 'm-1', extra: { baseUrl?: string } = {}) {
  const key = {
    anthropic: ANTHROPIC_KEY,
    openai: OPENAI_KEY,
    gemini: GEMINI_KEY,
    custom: CUSTOM_KEY,
  }[provider];
  store.save({ provider, key, ...extra });
  store.setModels(provider, { completion: model, edit: `${model}-edit` });
  store.setDefaults({ completion: provider, edit: provider });
}

function gatewayWith(fetch: (url: string, init?: RequestInit) => Promise<Response>, opts = {}) {
  const usage = createAiUsageStore(dir, { writeDelayMs: 60_000 });
  const gateway = createAiModelGateway({
    providers: createAiProviderGateway({ store }),
    usage,
    fetch,
    ...opts,
  });
  return { gateway, usage };
}

function run(
  gateway: ReturnType<typeof createAiModelGateway>,
  request: unknown,
  opts: { windowKey?: string; signal?: AbortSignal } = {},
) {
  const deltas: string[] = [];
  const done = gateway.stream({
    windowKey: opts.windowKey ?? 'w1',
    request,
    signal: opts.signal,
    onDelta: (t) => deltas.push(t),
  });
  return { done, deltas };
}

describe('model gateway streaming', () => {
  it('adds the stored key in main, streams deltas and reports usage', async () => {
    setUp('openai', 'gpt-4.1-mini');
    const { fn, calls } = fakeFetch(() => streamResponse(OPENAI_OK));
    const { gateway, usage } = gatewayWith(fn);
    const { done, deltas } = run(gateway, { purpose: 'completion', prompt: 'say hi' });
    const result = await done;
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(result).toEqual({
      ok: true,
      text: 'Hello',
      finishReason: 'stop',
      usage: { inputTokens: 9, outputTokens: 2, cachedInputTokens: null },
      provider: 'openai',
      model: 'gpt-4.1-mini',
    });
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[0].body.max_completion_tokens).toBe(256);
    expect(usage.summary().providers[0]).toMatchObject({
      provider: 'openai',
      today: { requests: 1, inputTokens: 9, outputTokens: 2, errors: 0 },
    });
  });

  it.each([
    [
      'anthropic' as const,
      'https://api.anthropic.com/v1/messages',
      (h: Record<string, string>) => expect(h['x-api-key']).toBe(ANTHROPIC_KEY),
      [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":4}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ],
    ],
    [
      'gemini' as const,
      'https://generativelanguage.googleapis.com/v1beta/models/m-1:streamGenerateContent?alt=sse',
      (h: Record<string, string>) => {
        expect(Object.values(h)).toContain(GEMINI_KEY);
        expect(h.Authorization).toBeUndefined();
        expect(JSON.stringify(h)).not.toMatch(/Bearer/);
      },
      [
        'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4}}\n\n',
      ],
    ],
  ])(
    'calls %s at its own endpoint with its own auth',
    async (provider, url, checkHeaders, stream) => {
      setUp(provider);
      const { fn, calls } = fakeFetch(() => streamResponse(stream));
      const { gateway } = gatewayWith(fn);
      const result = await run(gateway, { purpose: 'completion', prompt: 'x' }).done;
      expect(result).toMatchObject({ ok: true, text: 'ok', finishReason: 'length' });
      expect(calls[0].url).toBe(url);
      checkHeaders(calls[0].headers);
    },
  );

  it('calls a custom endpoint at its base URL', async () => {
    setUp('custom', 'qwen', { baseUrl: 'http://localhost:11434/v1' });
    const { fn, calls } = fakeFetch(() =>
      streamResponse(['data: {"choices":[{"delta":{"content":"z"},"finish_reason":"stop"}]}\n\n']),
    );
    const { gateway } = gatewayWith(fn);
    const result = await run(gateway, { purpose: 'edit', prompt: 'x' }).done;
    expect(result).toMatchObject({
      ok: true,
      text: 'z',
      usage: { inputTokens: null, outputTokens: null },
    });
    expect(calls[0].url).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${CUSTOM_KEY}`);
    expect(calls[0].body.model).toBe('qwen-edit');
  });

  it('honors a provider and model override', async () => {
    setUp('openai');
    setUp('anthropic');
    store.setDefaults({ completion: 'anthropic' });
    const { fn, calls } = fakeFetch(() => streamResponse(OPENAI_OK));
    const { gateway } = gatewayWith(fn);
    const result = await run(gateway, {
      purpose: 'completion',
      prompt: 'x',
      provider: 'openai',
      model: 'gpt-4.1-nano',
    }).done;
    expect(result).toMatchObject({ ok: true, provider: 'openai', model: 'gpt-4.1-nano' });
    expect(calls[0].body.model).toBe('gpt-4.1-nano');
  });

  it('turns a prompt with a suffix into a fill-in request', () => {
    expect(
      requestMessages({ purpose: 'completion', prompt: 'a(', suffix: ')' })[0].content,
    ).toMatch(/a\(<CURSOR>\)$/);
    expect(requestMessages({ purpose: 'completion', prompt: 'a' })).toEqual([
      { role: 'user', content: 'a' },
    ]);
  });
});

describe('model gateway errors', () => {
  it('says when no provider is chosen for the purpose', async () => {
    const { fn } = fakeFetch(() => streamResponse(OPENAI_OK));
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'no_provider', message: expect.stringContaining('Settings > AI providers') },
    });
    setUp('openai');
    store.setModels('openai', { edit: null });
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'no_provider', message: expect.stringContaining('No OpenAI model') },
    });
    expect(
      await run(gateway, { purpose: 'edit', prompt: 'x', provider: 'gemini' }).done,
    ).toMatchObject({ ok: false, error: { kind: 'no_provider' } });
    expect(fn).not.toHaveBeenCalled();
  });

  it('fails a request it cannot build with a typed error and leaves no slot taken', async () => {
    setUp('gemini');
    // A saved model id the URL cannot hold (the request parser refuses this shape).
    store.setModels('gemini', { completion: 'gemini-\ud800', edit: 'gemini-\ud800' });
    const { fn } = hangingFetch();
    const { gateway } = gatewayWith(fn);
    const ok = run(gateway, { purpose: 'completion', prompt: 'a', model: 'gemini-ok' });
    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 5; i += 1) {
      expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
        ok: false,
        error: { kind: 'invalid_input' },
      });
    }
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'invalid_input' },
    });
    // Only the first request holds a slot, and the failed completion did not supersede it.
    expect(gateway.inFlight('w1')).toBe(1);
    expect(fn).toHaveBeenCalledTimes(1);
    gateway.cancelWindow('w1');
    expect(await ok.done).toMatchObject({ error: { kind: 'cancelled', message: 'Cancelled.' } });
    expect(gateway.inFlight('w1')).toBe(0);
  });

  it('rejects a malformed request before calling anyone', async () => {
    setUp('openai');
    const { fn } = fakeFetch(() => streamResponse(OPENAI_OK));
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'edit' }).done).toMatchObject({
      ok: false,
      error: { kind: 'invalid_input' },
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ['openai' as const, 401, '{"error":{"message":"bad"}}', {}, 'bad_key'],
    [
      'gemini' as const,
      400,
      '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
      {},
      'bad_key',
    ],
    [
      'anthropic' as const,
      403,
      '{"type":"error","error":{"type":"permission_error"}}',
      {},
      'no_access',
    ],
    ['openai' as const, 404, '{"error":{"message":"The model does not exist"}}', {}, 'no_access'],
    [
      'anthropic' as const,
      400,
      '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 300000 tokens > 200000 maximum"}}',
      {},
      'context_too_long',
    ],
    [
      'openai' as const,
      400,
      '{"error":{"code":"context_length_exceeded","message":"too long"}}',
      {},
      'context_too_long',
    ],
    [
      'anthropic' as const,
      413,
      '{"type":"error","error":{"type":"request_too_large"}}',
      {},
      'context_too_long',
    ],
    [
      'anthropic' as const,
      529,
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      {},
      'provider_error',
    ],
  ])('maps %s HTTP %i to %s', async (provider, status, body, headers, kind) => {
    setUp(provider);
    const { fn } = fakeFetch(() => new Response(body, { status, headers }));
    const { gateway, usage } = gatewayWith(fn);
    const result = await run(gateway, { purpose: 'completion', prompt: 'x' }).done;
    expect(result).toMatchObject({ ok: false, error: { kind } });
    expect(usage.summary().providers[0].today).toMatchObject({ requests: 1, errors: 1 });
  });

  it('passes on retry-after for a rate limit', async () => {
    setUp('openai');
    const { fn } = fakeFetch(
      () =>
        new Response('{"error":{"message":"Rate limit reached"}}', {
          status: 429,
          headers: { 'retry-after': '20' },
        }),
    );
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: {
        kind: 'rate_limited',
        retryAfterSeconds: 20,
        message: expect.stringContaining('Try again in 20s'),
      },
    });
  });

  it('never puts the key in an error, even when a custom endpoint echoes it', async () => {
    setUp('custom', 'm', { baseUrl: 'https://llm.example.com/v1' });
    const { fn } = fakeFetch(
      () =>
        new Response(
          `{"error":{"message":"bad auth header: Authorization: Bearer ${CUSTOM_KEY} (${CUSTOM_KEY})"}}`,
          {
            status: 500,
          },
        ),
    );
    const { gateway } = gatewayWith(fn);
    const result = await run(gateway, { purpose: 'completion', prompt: 'x' }).done;
    expect(result.ok).toBe(false);
    const message = !result.ok ? result.error.message : '';
    expect(message).toContain('[redacted]');
    expect(message).not.toContain(CUSTOM_KEY);
  });

  it('still redacts the key that was sent after the settings change mid-request', async () => {
    setUp('custom', 'm', { baseUrl: 'https://llm.example.com/v1' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { fn } = fakeFetch(async () => {
      await gate;
      return new Response(`{"error":{"message":"refused ${CUSTOM_KEY}"}}`, { status: 500 });
    });
    const { gateway } = gatewayWith(fn);
    const pending = run(gateway, { purpose: 'completion', prompt: 'x' }).done;
    await vi.waitFor(() => expect(fn).toHaveBeenCalled());
    store.remove('custom');
    release();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, error: { kind: 'provider_error' } });
    expect(JSON.stringify(result)).not.toContain(CUSTOM_KEY);
    expect(JSON.stringify(result)).toContain('[redacted]');
  });

  it('scrubs a key echoed in a mid-stream error and keeps the partial text', async () => {
    setUp('custom', 'm', { baseUrl: 'https://llm.example.com/v1' });
    const { fn } = fakeFetch(() =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"part"}}]}\n\n',
        `data: {"error":{"message":"token ${CUSTOM_KEY} expired","code":401}}\n\n`,
      ]),
    );
    const { gateway } = gatewayWith(fn);
    const result = await run(gateway, { purpose: 'completion', prompt: 'x' }).done;
    expect(result).toMatchObject({ ok: false, text: 'part', error: { kind: 'bad_key' } });
    expect(JSON.stringify(result)).not.toContain(CUSTOM_KEY);
  });

  it('sends no sampling parameters to Sonnet 5.6 for an inline edit', async () => {
    setUp('anthropic');
    store.setModels('anthropic', { completion: 'claude-haiku-5-5', edit: 'claude-sonnet-5-6' });
    const { fn, calls } = fakeFetch(() =>
      streamResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const { gateway } = gatewayWith(fn);
    const result = await run(gateway, { purpose: 'edit', prompt: 'x', temperature: 0.2 }).done;
    expect(result).toMatchObject({ ok: true, text: 'ok' });
    expect(calls[0].body.model).toBe('claude-sonnet-5-6');
    expect(calls[0].body).not.toHaveProperty('temperature');
    expect(calls[0].body).not.toHaveProperty('top_p');
    expect(calls[0].body).not.toHaveProperty('top_k');
  });

  it('sends no sampling parameters to Haiku 5.5 for a completion', async () => {
    setUp('anthropic');
    store.setModels('anthropic', { completion: 'claude-haiku-5-5', edit: 'claude-sonnet-5-6' });
    const { fn, calls } = fakeFetch(() =>
      streamResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const { gateway } = gatewayWith(fn);
    const result = await run(gateway, { purpose: 'completion', prompt: 'x', temperature: 0 }).done;
    expect(result).toMatchObject({ ok: true, text: 'ok' });
    expect(calls[0].body.model).toBe('claude-haiku-5-5');
    expect(calls[0].body).not.toHaveProperty('temperature');
    expect(calls[0].body).not.toHaveProperty('top_p');
    expect(calls[0].body).not.toHaveProperty('top_k');
  });

  it('reports an Anthropic error event in the stream', async () => {
    setUp('anthropic');
    const { fn } = fakeFetch(() =>
      streamResponse([
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      ]),
    );
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'provider_error', message: expect.stringContaining('Overloaded') },
    });
  });

  it('reports a network failure without retrying a completion', async () => {
    setUp('openai');
    const { fn } = fakeFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'network', message: expect.stringContaining('api.openai.com') },
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries an edit once when the connection resets before any text', async () => {
    setUp('openai');
    const { fn } = fakeFetch((_call, n) => {
      if (n === 1)
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return streamResponse(OPENAI_OK);
    });
    const { gateway, usage } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: true,
      text: 'Hello',
    });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(usage.summary().providers[0].today).toMatchObject({ requests: 2, errors: 1 });
  });

  it('retries an edit at most once', async () => {
    setUp('openai');
    const { fn } = fakeFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'network' },
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not retry an edit on a refused connection', async () => {
    setUp('openai');
    const { fn } = fakeFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    const { gateway } = gatewayWith(fn);
    await run(gateway, { purpose: 'edit', prompt: 'x' }).done;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('reports a stream that stops before the provider finished', async () => {
    setUp('openai');
    const { fn } = fakeFetch(() =>
      streamResponse(['data: {"choices":[{"delta":{"content":"half"}}]}\n\n']),
    );
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      text: 'half',
      error: { kind: 'network', message: expect.stringContaining('before it finished') },
    });
  });

  it('refuses to follow a redirect', async () => {
    setUp('custom', 'm', { baseUrl: 'https://llm.example.com/v1' });
    const { fn } = fakeFetch(
      () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example' } }),
    );
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'provider_error', message: expect.stringContaining('redirect') },
    });
  });
});

/** Sends `chunks`, then hangs (recording a cancel) or fails like a reset connection. */
function thenResponse(chunks: string[], after: 'hang' | 'reset') {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      if (after === 'reset') {
        setTimeout(
          () =>
            c.error(Object.assign(new TypeError('terminated'), { cause: { code: 'ECONNRESET' } })),
          5,
        );
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, { status: 200 }), state };
}

describe('model gateway stream completion', () => {
  const ANTHROPIC_DONE = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];

  it.each([
    ['openai' as const, OPENAI_OK, 'Hello', { inputTokens: 9, outputTokens: 2 }],
    ['anthropic' as const, ANTHROPIC_DONE, 'ok', { inputTokens: 3, outputTokens: 4 }],
  ])(
    'finishes on the %s end marker while the connection stays open, and releases it',
    async (provider, chunks, text, usage) => {
      setUp(provider);
      const upstream = thenResponse(chunks, 'hang');
      const { fn } = fakeFetch(() => upstream.response);
      // Long tail and timeouts: only the end marker can finish this in time.
      const { gateway } = gatewayWith(fn, {
        tailMs: 60_000,
        timeouts: { completion: { totalMs: 60_000 } },
      });
      const result = await run(gateway, { purpose: 'completion', prompt: 'x' }).done;
      expect(result).toMatchObject({ ok: true, text, usage });
      expect(upstream.state.cancelled).toBe(true);
    },
  );

  it('keeps the usage chunk that follows the finish reason', async () => {
    setUp('openai');
    const upstream = thenResponse(OPENAI_OK.slice(0, 3), 'reset');
    const { fn } = fakeFetch(() => upstream.response);
    const { gateway, usage } = gatewayWith(fn, { tailMs: 60_000 });
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: true,
      text: 'Hello',
      usage: { inputTokens: 9, outputTokens: 2 },
    });
    expect(usage.summary().providers[0].today).toMatchObject({ requests: 1, errors: 0 });
  });

  it('finishes after a short wait when a server sends the finish reason and then nothing', async () => {
    setUp('custom', 'm', { baseUrl: 'http://localhost:8080/v1' });
    const upstream = thenResponse(
      ['data: {"choices":[{"delta":{"content":"z"},"finish_reason":"stop"}]}\n\n'],
      'hang',
    );
    const { fn } = fakeFetch(() => upstream.response);
    const { gateway } = gatewayWith(fn, {
      tailMs: 20,
      timeouts: { completion: { totalMs: 60_000 } },
    });
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: true,
      text: 'z',
      finishReason: 'stop',
    });
    expect(upstream.state.cancelled).toBe(true);
  });

  it('treats a Gemini answer with a finish reason as done when the connection then resets', async () => {
    setUp('gemini');
    const upstream = thenResponse(
      [
        'data: {"candidates":[{"content":{"parts":[{"text":"g"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1}}\n\n',
      ],
      'reset',
    );
    const { fn } = fakeFetch(() => upstream.response);
    const { gateway } = gatewayWith(fn, { tailMs: 60_000 });
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: true,
      text: 'g',
      usage: { inputTokens: 2, outputTokens: 1 },
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('returns an HTTP error without waiting for a stalled error body', async () => {
    setUp('openai');
    let upstream: AbortSignal | undefined;
    const { fn } = fakeFetch((call) => {
      upstream = call.init.signal ?? undefined;
      return streamResponse(['{"error":{"mess'], { hang: true, signal: upstream, status: 401 });
    });
    const { gateway } = gatewayWith(fn, { timeouts: { completion: { totalMs: 60_000 } } });
    const started = Date.now();
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'bad_key' },
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(upstream!.aborted).toBe(true);
  }, 15_000);

  it('still reports a reset before the answer was complete', async () => {
    setUp('openai');
    const upstream = thenResponse(
      ['data: {"choices":[{"delta":{"content":"half"}}]}\n\n'],
      'reset',
    );
    const { fn } = fakeFetch(() => upstream.response);
    const { gateway } = gatewayWith(fn);
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      text: 'half',
      error: { kind: 'network' },
    });
  });
});

describe('model gateway cancellation and limits', () => {
  it('aborts the upstream request as soon as the caller cancels', async () => {
    setUp('openai');
    let upstream: AbortSignal | null = null;
    const { fn } = fakeFetch((call) => {
      upstream = call.init.signal ?? null;
      return streamResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n'], {
        hang: true,
        signal: upstream,
      });
    });
    const { gateway, usage } = gatewayWith(fn);
    const caller = new AbortController();
    const { done, deltas } = run(
      gateway,
      { purpose: 'edit', prompt: 'x' },
      { signal: caller.signal },
    );
    await vi.waitFor(() => expect(deltas).toEqual(['a']));
    caller.abort();
    expect(upstream!.aborted).toBe(true);
    expect(await done).toMatchObject({
      ok: false,
      text: 'a',
      error: { kind: 'cancelled', message: 'Cancelled.' },
    });
    // Counted as a request, not an error.
    expect(usage.summary().providers[0].today).toMatchObject({ requests: 1, errors: 0 });
    expect(gateway.inFlight('w1')).toBe(0);
  });

  it('a new completion supersedes the previous one in the same window only', async () => {
    setUp('openai');
    const signals: AbortSignal[] = [];
    const { fn } = fakeFetch((call) => {
      signals.push(call.init.signal!);
      return streamResponse([], { hang: true, signal: call.init.signal });
    });
    const { gateway } = gatewayWith(fn);
    const first = run(gateway, { purpose: 'completion', prompt: '1' });
    const other = run(gateway, { purpose: 'completion', prompt: 'o' }, { windowKey: 'w2' });
    const edit = run(gateway, { purpose: 'edit', prompt: 'e' });
    await vi.waitFor(() => expect(signals).toHaveLength(3));
    const second = run(gateway, { purpose: 'completion', prompt: '2' });
    expect(await first.done).toMatchObject({
      ok: false,
      error: { kind: 'cancelled', message: expect.stringContaining('newer completion') },
    });
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(signals[2].aborted).toBe(false);
    gateway.cancelWindow('w1');
    gateway.cancelWindow('w2');
    for (const r of [second, other, edit]) {
      expect(await r.done).toMatchObject({ ok: false, error: { kind: 'cancelled' } });
    }
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('keeps an earlier completion when asked not to supersede, up to the cap', async () => {
    setUp('openai');
    const { fn } = hangingFetch();
    const { gateway } = gatewayWith(fn, { maxInFlight: 2 });
    const a = run(gateway, { purpose: 'completion', prompt: 'a' });
    const b = run(gateway, { purpose: 'completion', prompt: 'b', supersede: false });
    const c = run(gateway, { purpose: 'edit', prompt: 'c' });
    expect(await c.done).toMatchObject({ ok: false, error: { kind: 'busy' } });
    expect(gateway.inFlight('w1')).toBe(2);
    gateway.cancelWindow('w1');
    expect(await a.done).toMatchObject({ error: { kind: 'cancelled' } });
    expect(await b.done).toMatchObject({ error: { kind: 'cancelled' } });
  });

  it('fails fast when the endpoint sends nothing', async () => {
    setUp('openai');
    const { fn, calls } = hangingFetch();
    const { gateway, usage } = gatewayWith(fn, { timeouts: { completion: { firstEventMs: 20 } } });
    expect(await run(gateway, { purpose: 'completion', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'timeout', message: expect.stringContaining('sent nothing') },
    });
    expect(calls[0].init.signal!.aborted).toBe(true);
    expect(usage.summary().providers[0].today).toMatchObject({ requests: 1, errors: 1 });
  });

  it('gives a retried edit its own first-event deadline', async () => {
    setUp('openai');
    const signals: AbortSignal[] = [];
    const { fn } = fakeFetch((call, n) => {
      signals.push(call.init.signal!);
      if (n === 2) return streamResponse([], { hang: true, signal: call.init.signal });
      // An event with no text, then the connection resets.
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
          setTimeout(
            () =>
              c.error(
                Object.assign(new TypeError('terminated'), { cause: { code: 'ECONNRESET' } }),
              ),
            5,
          );
        },
      });
      return new Response(body, { status: 200 });
    });
    const { gateway } = gatewayWith(fn, {
      timeouts: { edit: { firstEventMs: 60, totalMs: 10_000 } },
    });
    const started = Date.now();
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: false,
      error: { kind: 'timeout', message: expect.stringContaining('sent nothing') },
    });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(signals[1].aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('times out a stream that keeps going past the total limit', async () => {
    setUp('openai');
    let upstream: AbortSignal | undefined;
    const { fn } = fakeFetch((call) => {
      upstream = call.init.signal ?? undefined;
      return streamResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n'], {
        hang: true,
        signal: upstream,
      });
    });
    const { gateway, usage } = gatewayWith(fn, {
      timeouts: { edit: { firstEventMs: 1_000, totalMs: 40 } },
    });
    expect(await run(gateway, { purpose: 'edit', prompt: 'x' }).done).toMatchObject({
      ok: false,
      text: 'a',
      error: { kind: 'timeout', message: expect.stringContaining('did not finish') },
    });
    expect(upstream!.aborted).toBe(true);
    expect(usage.summary().providers[0].today).toMatchObject({ requests: 1, errors: 1 });
  });

  it('stores counts only, never prompt or answer text', async () => {
    setUp('openai');
    const { fn } = fakeFetch(() => streamResponse(OPENAI_OK));
    const { gateway, usage } = gatewayWith(fn);
    await run(gateway, { purpose: 'completion', system: 'SYSTEM-TEXT', prompt: 'PROMPT-TEXT' })
      .done;
    usage.flush();
    const saved = readFileSync(usage.file, 'utf8');
    expect(saved).not.toMatch(/PROMPT-TEXT|SYSTEM-TEXT|Hello/);
    expect(saved).not.toContain(OPENAI_KEY);
  });
});
