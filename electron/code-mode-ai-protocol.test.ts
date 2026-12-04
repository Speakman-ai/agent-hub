import {
  AI_ERROR_KINDS,
  createSseDecoder,
  parseAiRequest,
  EDITOR_BRIDGE_AI_MAX_BODY_BYTES,
} from './code-mode-ai-protocol.js';
import { EDITOR_BRIDGE_MAX_BODY_BYTES } from './code-mode-editor-protocol.js';
import type { AiProviderErrorKind } from '../shared/utils/aiProviders.js';

describe('parseAiRequest', () => {
  it('accepts a prompt with suffix and options', () => {
    expect(
      parseAiRequest({
        purpose: 'completion',
        prompt: 'const a = ',
        suffix: ';',
        stop: ['\n'],
        maxOutputTokens: 64,
        temperature: 0.2,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        supersede: false,
      }),
    ).toEqual({
      ok: true,
      value: {
        purpose: 'completion',
        prompt: 'const a = ',
        suffix: ';',
        stop: ['\n'],
        maxOutputTokens: 64,
        temperature: 0.2,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        supersede: false,
      },
    });
  });

  it('accepts messages that start with the user', () => {
    const r = parseAiRequest({
      purpose: 'edit',
      system: 's',
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it.each([
    [null, 'Expected a JSON object.'],
    [{ purpose: 'chat', prompt: 'x' }, 'purpose must be'],
    [{ purpose: 'edit' }, 'Send messages or a prompt.'],
    [{ purpose: 'edit', prompt: 'x', messages: [{ role: 'user', content: 'y' }] }, 'not both'],
    [{ purpose: 'edit', messages: [{ role: 'assistant', content: 'y' }] }, 'first message'],
    [{ purpose: 'edit', messages: [{ role: 'system', content: 'y' }] }, 'role'],
    [{ purpose: 'edit', prompt: 'x', stop: ['a', 'b', 'c', 'd', 'e'] }, 'stop must be'],
    [{ purpose: 'edit', prompt: 'x', maxOutputTokens: 0 }, 'maxOutputTokens'],
    [{ purpose: 'edit', prompt: 'x', temperature: 3 }, 'temperature'],
    [{ purpose: 'edit', prompt: 'x', provider: 'mistral' }, 'provider must be'],
    [{ purpose: 'edit', prompt: 'x', model: 'has space' }, 'model'],
    [{ purpose: 'edit', prompt: 'x', model: 'gemini-\ud800' }, 'model'],
    [{ purpose: 'edit', prompt: 'x', model: '\udc00x' }, 'model'],
    [{ purpose: 'edit', prompt: 'x', key: 'sk-x', model: 1 }, 'model must be text'],
  ])('rejects %j', (raw, message) => {
    const r = parseAiRequest(raw);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain(message);
  });

  it('accepts a model name with a full surrogate pair', () => {
    expect(parseAiRequest({ purpose: 'edit', prompt: 'x', model: 'm-\ud83d\ude00' }).ok).toBe(true);
  });

  it('never carries a key or URL field into the request', () => {
    const r = parseAiRequest({
      purpose: 'edit',
      prompt: 'x',
      key: 'sk-secret',
      baseUrl: 'https://evil.example',
    });
    expect(r.ok && r.value).toEqual({ purpose: 'edit', prompt: 'x' });
  });

  it('lifts the body cap for AI requests only', () => {
    expect(EDITOR_BRIDGE_AI_MAX_BODY_BYTES).toBeGreaterThan(EDITOR_BRIDGE_MAX_BODY_BYTES);
  });

  it('can carry every error kind the provider settings use', () => {
    const shared: AiProviderErrorKind[] = [
      'bad_key',
      'no_access',
      'rate_limited',
      'network',
      'provider_error',
      'invalid_input',
      'storage_unavailable',
      'no_provider',
      'context_too_long',
      'timeout',
    ];
    for (const kind of shared) expect(AI_ERROR_KINDS).toContain(kind);
  });
});

describe('createSseDecoder', () => {
  it('joins events split across chunks and skips comments', () => {
    const d = createSseDecoder();
    expect(d.push(': keep-alive\n\nevent: message_start\nda')).toEqual([]);
    expect(d.push('ta: {"a":1}\n')).toEqual([]);
    expect(d.push('\ndata: x\ndata: y\n\n')).toEqual([
      { event: 'message_start', data: '{"a":1}' },
      { event: 'message', data: 'x\ny' },
    ]);
  });

  it('treats a CR LF split across chunks as one line break', () => {
    const d = createSseDecoder();
    expect(d.push('data: a\r')).toEqual([]);
    expect(d.push('\n\r\ndata: b\r\n\r\n')).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
    ]);
  });

  it('flushes an event with no trailing blank line at the end', () => {
    const d = createSseDecoder();
    expect(d.push('data: [DONE]')).toEqual([]);
    expect(d.end()).toEqual([{ event: 'message', data: '[DONE]' }]);
  });
});
