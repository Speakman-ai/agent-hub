import {
  anthropicAdapter,
  anthropicRejectsSampling,
  geminiAdapter,
  geminiCompletionThinking,
  openAiAdapter,
  openAiCompatibleAdapter,
  type GatewayRequest,
  type ProviderAdapter,
} from './ai-model-adapters.js';
import { createSseDecoder } from './code-mode-ai-protocol.js';

const REQ: GatewayRequest = {
  purpose: 'completion',
  system: 'Be brief.',
  messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'more' },
  ],
  stop: ['\n\n'],
  maxOutputTokens: 128,
  temperature: 1.5,
};

/** Run a raw provider stream through the SSE decoder and an adapter, one chunk at a time. */
function decode(adapter: ProviderAdapter, chunks: string[]) {
  const sse = createSseDecoder();
  const d = adapter.decoder();
  const items = [];
  for (const chunk of chunks) for (const ev of sse.push(chunk)) items.push(...d.feed(ev));
  for (const ev of sse.end()) items.push(...d.feed(ev));
  const text = items.flatMap((i) => (i.type === 'text' ? [i.text] : [])).join('');
  const errors = items.filter((i) => i.type === 'error');
  return {
    text,
    errors,
    complete: d.complete(),
    terminal: d.terminal(),
    finish: d.finishReason(),
    usage: d.usage(),
  };
}

/** Split a stream at awkward points: mid-line, mid-JSON and between CR and LF. */
function splitEvery(text: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
}

describe('Anthropic adapter', () => {
  it('builds a streaming Messages request', () => {
    const call = anthropicAdapter.build(REQ, {
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-haiku-4-5',
    });
    expect(call.url).toBe('https://api.anthropic.com/v1/messages');
    expect(call.headers).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    expect(call.body).toEqual({
      model: 'claude-haiku-4-5',
      max_tokens: 128,
      system: 'Be brief.',
      messages: REQ.messages,
      stop_sequences: ['\n\n'],
      // Anthropic's range is 0 to 1.
      temperature: 1,
      stream: true,
    });
  });

  it.each([
    'claude-haiku-5-5',
    'claude-haiku-5-5-20261015',
    'claude-sonnet-5-5',
    'claude-sonnet-5-6',
    'claude-opus-5-6',
    'claude-sonnet-5-6-20261021',
    'claude-opus-4-7',
    'claude-fable-5-2',
    'claude-opus-6',
  ])('omits temperature for %s, which rejects sampling parameters', (model) => {
    const call = anthropicAdapter.build(
      { ...REQ, purpose: 'edit', temperature: 0.2 },
      { baseUrl: 'https://api.anthropic.com/v1', model },
    );
    const body = call.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
  });

  it('keeps temperature for models before 4.7, which accept a range', () => {
    for (const model of [
      'claude-haiku-4-5',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-sonnet-4-20250514',
      'claude-3-5-sonnet-20241022',
    ]) {
      expect(anthropicRejectsSampling(model)).toBe(false);
    }
    const call = anthropicAdapter.build(REQ, {
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-6',
    });
    expect((call.body as Record<string, unknown>).temperature).toBe(1);
  });

  const STREAM = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":20,"cache_creation_input_tokens":5,"cache_read_input_tokens":100,"output_tokens":1}}}',
    '',
    'event: ping',
    'data: {"type":"ping"}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":7}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\r\n');

  it('reads text deltas, the stop reason and usage, across odd chunk splits', () => {
    for (const n of [1, 7, 64, STREAM.length]) {
      expect(decode(anthropicAdapter, splitEvery(STREAM, n))).toEqual({
        text: 'Hello',
        errors: [],
        complete: true,
        terminal: true,
        finish: 'stop',
        usage: { inputTokens: 125, outputTokens: 7, cachedInputTokens: 100 },
      });
    }
  });

  it('maps a mid-stream error event to an error item', () => {
    const r = decode(anthropicAdapter, [
      'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow"}}\n\n',
    ]);
    expect(r.errors).toEqual([{ type: 'error', status: 429, body: expect.any(String) }]);
    expect(r.complete).toBe(false);
  });
});

describe('OpenAI adapter', () => {
  it('builds a streaming Chat Completions request with usage', () => {
    const call = openAiAdapter.build(REQ, {
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4.1-mini',
    });
    expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(call.body).toEqual({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'system', content: 'Be brief.' }, ...REQ.messages],
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 128,
      temperature: 1.5,
      stop: ['\n\n'],
    });
  });

  it('drops temperature for reasoning models and leaves reasoning effort at the model default', () => {
    const gpt5 = openAiAdapter.build(REQ, { baseUrl: 'b', model: 'gpt-5-mini' }).body as Record<
      string,
      unknown
    >;
    expect(gpt5.temperature).toBeUndefined();
    expect(gpt5.reasoning_effort).toBeUndefined();
    const edit = openAiAdapter.build(
      { ...REQ, purpose: 'edit' },
      { baseUrl: 'b', model: 'gpt-5-mini' },
    ).body as Record<string, unknown>;
    expect(edit.reasoning_effort).toBeUndefined();
    const o4 = openAiAdapter.build(REQ, { baseUrl: 'b', model: 'o4-mini' }).body as Record<
      string,
      unknown
    >;
    expect(o4.stop).toBeUndefined();
    expect(o4.reasoning_effort).toBeUndefined();
  });

  const STREAM =
    ': OPENROUTER PROCESSING\n\n' +
    'data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}],"usage":null}\n\n' +
    'data: {"id":"c","choices":[{"index":0,"delta":{"content":"foo"},"finish_reason":null}],"usage":null}\n\n' +
    'data: {"id":"c","choices":[{"index":0,"delta":{"content":"bar"},"finish_reason":"length"}],"usage":null}\n\n' +
    'data: {"id":"c","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":2,"total_tokens":52,"prompt_tokens_details":{"cached_tokens":32}}}\n\n' +
    'data: [DONE]\n\n';

  it('reads content deltas, the finish reason and the final usage chunk', () => {
    for (const n of [3, 50, STREAM.length]) {
      expect(decode(openAiAdapter, splitEvery(STREAM, n))).toEqual({
        text: 'foobar',
        errors: [],
        complete: true,
        terminal: true,
        finish: 'length',
        usage: { inputTokens: 50, outputTokens: 2, cachedInputTokens: 32 },
      });
    }
  });
});

describe('OpenAI-compatible adapter', () => {
  it('sends max_tokens, which local servers read', () => {
    const body = openAiCompatibleAdapter.build(REQ, {
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5-coder',
    }).body as Record<string, unknown>;
    expect(body.max_tokens).toBe(128);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.temperature).toBe(1.5);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('tolerates a server with no usage, an unusual finish reason and no [DONE]', () => {
    const r = decode(openAiCompatibleAdapter, [
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"eos"}]}\n\n',
    ]);
    expect(r).toEqual({
      text: 'x',
      errors: [],
      complete: true,
      terminal: false,
      finish: 'stop',
      usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null },
    });
  });

  it('is not complete when the stream stops with neither [DONE] nor a finish reason', () => {
    expect(
      decode(openAiCompatibleAdapter, ['data: {"choices":[{"delta":{"content":"x"}}]}\n\n'])
        .complete,
    ).toBe(false);
  });

  it('turns an error object in the stream into an error item', () => {
    const r = decode(openAiCompatibleAdapter, [
      'data: {"error":{"message":"model not loaded","code":404}}\n\n',
    ]);
    expect(r.errors).toEqual([{ type: 'error', status: 404, body: expect.any(String) }]);
  });
});

describe('Gemini adapter', () => {
  it('builds a streamGenerateContent request with SSE', () => {
    const call = geminiAdapter.build(REQ, {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
    });
    expect(call.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(call.body).toEqual({
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ text: 'hello' }] },
        { role: 'user', parts: [{ text: 'more' }] },
      ],
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      generationConfig: {
        maxOutputTokens: 128,
        stopSequences: ['\n\n'],
        temperature: 1.5,
      },
    });
  });

  it('applies fast thinking settings only to exact models documented to accept them', () => {
    expect(geminiCompletionThinking('gemini-3-flash-preview')).toEqual({
      thinkingLevel: 'minimal',
    });
    expect(geminiCompletionThinking('gemini-3-pro-preview')).toEqual({ thinkingLevel: 'low' });
    expect(geminiCompletionThinking('gemini-3.1-pro-preview')).toEqual({ thinkingLevel: 'low' });
    // Later versions refuse `minimal`, and 2.5 Flash now resolves to a model
    // that cannot turn thinking off: leave them at their defaults.
    for (const model of [
      'gemini-3.7-flash',
      'gemini-3.8-flash',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro',
      'gemini-4-flash',
    ]) {
      expect(geminiCompletionThinking(model)).toBeNull();
    }
    const edit = geminiAdapter.build(
      { ...REQ, purpose: 'edit' },
      { baseUrl: 'b', model: 'gemini-3-flash-preview' },
    ).body as { generationConfig: Record<string, unknown> };
    expect(edit.generationConfig.thinkingConfig).toBeUndefined();
    const completion = geminiAdapter.build(REQ, { baseUrl: 'b', model: 'gemini-3-flash-preview' })
      .body as { generationConfig: Record<string, unknown> };
    expect(completion.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'minimal' });
  });

  const STREAM =
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"thinking...","thought":true}]}}],"usageMetadata":{"promptTokenCount":40}}\r\n\r\n' +
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ab"}]}}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":1}}\r\n\r\n' +
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"c"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":3,"thoughtsTokenCount":10,"cachedContentTokenCount":8}}\r\n\r\n';

  it('skips thought parts and takes the last usage metadata', () => {
    for (const n of [5, STREAM.length]) {
      expect(decode(geminiAdapter, splitEvery(STREAM, n))).toEqual({
        text: 'abc',
        errors: [],
        complete: true,
        terminal: false,
        finish: 'stop',
        usage: { inputTokens: 40, outputTokens: 13, cachedInputTokens: 8 },
      });
    }
  });

  it('reports a blocked prompt as a content filter finish', () => {
    const r = decode(geminiAdapter, ['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n']);
    expect(r.complete).toBe(true);
    expect(r.finish).toBe('content_filter');
  });
});
