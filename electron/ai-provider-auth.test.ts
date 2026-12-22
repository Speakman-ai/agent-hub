import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANTHROPIC_VERSION,
  buildAuthHeaders,
  createAiProviderGateway,
  describeHttpError,
  parseRetryAfter,
  pickSuggested,
  scrubSecrets,
} from './ai-provider-auth.js';
import { createAiProviderStore, type AiProviderStore } from './ai-provider-store.js';
import { fakeCipher } from './test/fake-key-cipher.js';
import { stripComments } from '../shared/sourceComments.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ANTHROPIC_KEY = 'sk-ant-api03-anthropicsecret0123456789abcdef';
const OPENAI_KEY = 'sk-proj-openaisecret0123456789abcdef';
const GEMINI_KEY = 'AIzaSyGeminiSecret0123456789abcdef';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type Call = { url: string; headers: Record<string, string> };

function mockFetch(respond: (url: string) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    return respond(url);
  });
  return { fn, calls };
}

let dir: string;
let store: AiProviderStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ai-auth-'));
  store = createAiProviderStore(dir, fakeCipher());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('buildAuthHeaders', () => {
  it('uses each provider documented auth header', () => {
    expect(buildAuthHeaders('anthropic', 'k')).toEqual({
      'x-api-key': 'k',
      'anthropic-version': ANTHROPIC_VERSION,
    });
    expect(buildAuthHeaders('openai', 'k')).toEqual({ Authorization: 'Bearer k' });
    expect(buildAuthHeaders('gemini', 'k')).toEqual({ 'x-goog-api-key': 'k' });
    expect(buildAuthHeaders('openai-compatible', null)).toEqual({});
  });
});

describe('provider Test and model list', () => {
  it('pages through Anthropic models with the stored key', async () => {
    store.save({ provider: 'anthropic', key: ANTHROPIC_KEY });
    const { fn, calls } = mockFetch((url) =>
      url.includes('after_id')
        ? json({ data: [{ id: 'claude-sonnet-5-6' }], has_more: false })
        : json({ data: [{ id: 'claude-haiku-5-5' }], has_more: true, last_id: 'p1' }),
    );
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.test({ provider: 'anthropic' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.modelCount).toBe(2);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(calls[1].url).toContain('after_id=p1');
    expect(calls[0].headers['x-api-key']).toBe(ANTHROPIC_KEY);
    expect(calls[0].headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
    // Saved key: the result and the suggested models land on the record.
    expect(store.get('anthropic').lastTest?.ok).toBe(true);
    expect(store.get('anthropic').models).toEqual({
      completion: 'claude-haiku-5-5',
      edit: 'claude-sonnet-5-6',
    });
    expect(JSON.stringify(res)).not.toContain(ANTHROPIC_KEY);
  });

  it('lists OpenAI models with a Bearer key typed but not saved', async () => {
    const { fn, calls } = mockFetch(() => json({ object: 'list', data: [{ id: 'gpt-x' }] }));
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.test({ provider: 'openai', key: OPENAI_KEY });
    expect(res.ok && res.models).toEqual(['gpt-x']);
    expect(calls[0].url).toBe('https://api.openai.com/v1/models');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(store.get('openai').configured).toBe(false);
  });

  it('lists Gemini models that generate content, key in the header not the URL', async () => {
    store.save({ provider: 'gemini', key: GEMINI_KEY });
    const { fn, calls } = mockFetch((url) =>
      url.includes('pageToken')
        ? json({
            models: [{ name: 'models/gemini-b', supportedGenerationMethods: ['generateContent'] }],
          })
        : json({
            models: [
              { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
            ],
            nextPageToken: 't2',
          }),
    );
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.listModels('gemini');
    expect(res.ok && res.models).toEqual(['gemini-a', 'gemini-b']);
    expect(calls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    );
    expect(calls[0].url).not.toContain(GEMINI_KEY);
    expect(calls[0].headers['x-goog-api-key']).toBe(GEMINI_KEY);
  });

  it('calls a keyless local OpenAI-compatible endpoint', async () => {
    store.save({ provider: 'custom', baseUrl: 'http://localhost:1234/v1' });
    const { fn, calls } = mockFetch(() => json({ data: [{ id: 'local-model' }] }));
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.test({ provider: 'custom' });
    expect(res.ok).toBe(true);
    expect(calls[0].url).toBe('http://localhost:1234/v1/models');
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it('never sends a saved custom key to a different origin', async () => {
    store.save({ provider: 'custom', baseUrl: 'https://a.example.com/v1', key: OPENAI_KEY });
    const { fn, calls } = mockFetch(() => json({ data: [{ id: 'm' }] }));
    const gw = createAiProviderGateway({ store, fetch: fn });
    await gw.test({ provider: 'custom', baseUrl: 'https://b.example.com/v1' });
    expect(calls[0].url).toBe('https://b.example.com/v1/models');
    expect(JSON.stringify(calls[0].headers)).not.toContain(OPENAI_KEY);
    // Same origin, different path: the saved key still applies.
    await gw.test({ provider: 'custom', baseUrl: 'https://a.example.com/openai/v1' });
    expect(calls[1].headers.Authorization).toBe(`Bearer ${OPENAI_KEY}`);
    // Saving the new origin without a key drops the old key.
    store.save({ provider: 'custom', baseUrl: 'https://b.example.com/v1' });
    expect(store.get('custom').keyPrefix).toBeNull();
    expect(store.revealKey('custom')).toBeNull();
    await gw.test({ provider: 'custom' });
    expect(JSON.stringify(calls[2].headers)).not.toContain(OPENAI_KEY);
  });

  it.each([
    [
      'custom',
      'https://a.example.com/v1',
      'opaque-custom-secret-0123456789',
      (k: string) => ({ data: [{ id: k }, { id: 'ok-model' }] }),
    ],
    [
      'openai',
      undefined,
      OPENAI_KEY,
      (k: string) => ({ data: [{ id: `x-${k}` }, { id: 'ok-model' }] }),
    ],
    [
      'anthropic',
      undefined,
      ANTHROPIC_KEY,
      (k: string) => ({ data: [{ id: k }, { id: 'ok-model' }], has_more: false }),
    ],
    [
      'gemini',
      undefined,
      GEMINI_KEY,
      (k: string) => ({ models: [{ name: `models/${k}` }, { name: 'models/ok-model' }] }),
    ],
  ] as const)('drops a %s model id that echoes the key', async (provider, baseUrl, key, body) => {
    store.save({ provider, key, ...(baseUrl ? { baseUrl } : {}) });
    const gw = createAiProviderGateway({ store, fetch: vi.fn(async () => json(body(key))) });
    const tested = await gw.test({ provider });
    const listed = await gw.listModels(provider);
    expect(tested.ok && tested.models).toEqual(['ok-model']);
    expect(listed.ok && listed.models).toEqual(['ok-model']);
    expect(JSON.stringify([tested, listed, store.state()])).not.toContain(key);
  });

  it.each([
    ['anthropic', undefined, ANTHROPIC_KEY],
    ['gemini', undefined, GEMINI_KEY],
    ['custom', 'https://a.example.com/v1', OPENAI_KEY],
  ] as const)('does not follow a %s redirect', async (provider, baseUrl, key) => {
    store.save({ provider, key, ...(baseUrl ? { baseUrl } : {}) });
    const inits: RequestInit[] = [];
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      inits.push(init ?? {});
      return new Response(null, {
        status: 302,
        headers: { location: 'http://evil.example.com/steal' },
      });
    });
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.test({ provider });
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/redirect/) });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(inits[0].redirect).toBe('manual');
    expect(JSON.stringify(res)).not.toContain(key);
  });

  it('refuses an invalid custom URL before any request', async () => {
    const { fn } = mockFetch(() => json({}));
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.test({ provider: 'custom', baseUrl: 'http://evil.example.com/v1' });
    expect(res).toMatchObject({ ok: false, errorKind: 'invalid_input' });
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'bad_key', /rejected the key/],
    [403, 'no_access', /no access/],
    [429, 'rate_limited', /rate limiting/],
    [404, 'not_found', /No models endpoint/],
    [500, 'provider_error', /HTTP 500/],
  ])('reports HTTP %i as %s in plain words', async (status, kind, text) => {
    store.save({ provider: 'openai', key: OPENAI_KEY });
    const { fn } = mockFetch(() =>
      json({ error: { message: `Incorrect API key provided: ${OPENAI_KEY}` } }, status),
    );
    const gw = createAiProviderGateway({ store, fetch: fn });
    const res = await gw.test({ provider: 'openai' });
    expect(res).toMatchObject({ ok: false, errorKind: kind });
    if (res.ok) return;
    expect(res.error).toMatch(text);
    expect(res.error).not.toContain(OPENAI_KEY);
    expect(store.get('openai').lastTest).toMatchObject({ ok: false, errorKind: kind });
  });

  it('redacts a custom key echoed in a long plain-text error before truncating', async () => {
    const opaque = 'zq'.repeat(60);
    store.save({ provider: 'custom', baseUrl: 'https://a.example.com/v1', key: opaque });
    // Puts the key across the 240-character cut.
    const text = `${'x'.repeat(200)} key ${opaque} was refused`;
    const gw = createAiProviderGateway({
      store,
      fetch: vi.fn(async () => new Response(text, { status: 401 })),
    });
    const res = await gw.test({ provider: 'custom' });
    expect(res.ok).toBe(false);
    const leaked = (s: string) => s.includes(opaque.slice(0, 16));
    if (!res.ok) expect(leaked(res.error)).toBe(false);
    expect(leaked(JSON.stringify(store.get('custom')))).toBe(false);
  });

  it('reports network failures and timeouts', async () => {
    store.save({ provider: 'anthropic', key: ANTHROPIC_KEY });
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    const gw = createAiProviderGateway({
      store,
      fetch: vi.fn().mockRejectedValue(refused),
    });
    expect(await gw.test({ provider: 'anthropic' })).toMatchObject({
      ok: false,
      errorKind: 'network',
      error: expect.stringContaining('api.anthropic.com (ECONNREFUSED)'),
    });
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const slow = createAiProviderGateway({ store, fetch: vi.fn().mockRejectedValue(timeout) });
    expect(await slow.test({ provider: 'anthropic' })).toMatchObject({
      ok: false,
      errorKind: 'network',
      error: expect.stringMatching(/did not answer in time/),
    });
  });

  it('asks for a key when none is typed or saved', async () => {
    const gw = createAiProviderGateway({ store, fetch: vi.fn() });
    expect(await gw.test({ provider: 'gemini' })).toMatchObject({
      ok: false,
      errorKind: 'invalid_input',
    });
  });
});

describe('a Test racing a save', () => {
  function deferredFetch() {
    let release!: (res: Response) => void;
    const fn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    return { fn, release: (res: Response) => release(res) };
  }
  const OTHER_KEY = 'sk-ant-api03-replacementsecret0123456789';

  it.each([
    ['success', () => json({ data: [{ id: 'claude-haiku-4-5-20251001' }], has_more: false })],
    ['failure', () => json({ error: { message: 'nope' } }, 401)],
  ])('does not record a %s against a key saved while it ran', async (_label, response) => {
    store.save({ provider: 'anthropic', key: ANTHROPIC_KEY });
    const { fn, release } = deferredFetch();
    const gw = createAiProviderGateway({ store, fetch: fn });
    const pending = gw.test({ provider: 'anthropic' });
    store.save({ provider: 'anthropic', key: OTHER_KEY });
    release(response());
    await pending;
    expect(store.get('anthropic').lastTest).toBeNull();
    expect(store.get('anthropic').models).toEqual({ completion: null, edit: null });
  });

  it('does not record against a provider deleted and saved again while it ran', async () => {
    store.save({ provider: 'anthropic', key: ANTHROPIC_KEY });
    const { fn, release } = deferredFetch();
    const gw = createAiProviderGateway({ store, fetch: fn });
    const pending = gw.test({ provider: 'anthropic' });
    store.remove('anthropic');
    store.save({ provider: 'anthropic', key: OTHER_KEY });
    release(json({ data: [{ id: 'claude-haiku-4-5-20251001' }], has_more: false }));
    await pending;
    expect(store.get('anthropic').lastTest).toBeNull();
  });

  it('still records when nothing changed during the Test', async () => {
    store.save({ provider: 'anthropic', key: ANTHROPIC_KEY });
    const { fn, release } = deferredFetch();
    const gw = createAiProviderGateway({ store, fetch: fn });
    const pending = gw.test({ provider: 'anthropic' });
    release(json({ data: [], has_more: false }));
    await pending;
    expect(store.get('anthropic').lastTest?.ok).toBe(true);
  });
});

describe('getProviderForUse', () => {
  it('returns the chosen provider and model with headers built on call', () => {
    const gw = createAiProviderGateway({ store, fetch: vi.fn() });
    expect(gw.getProviderForUse('completion')).toBeNull();
    store.save({ provider: 'openai', key: OPENAI_KEY });
    expect(gw.getProviderForUse('completion')).toBeNull();
    store.setModels('openai', { completion: 'gpt-x-mini' });
    const use = gw.getProviderForUse('completion');
    expect(use).toMatchObject({
      provider: 'openai',
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-x-mini',
      redirect: 'manual',
    });
    expect(use?.authHeaders()).toEqual({ Authorization: `Bearer ${OPENAI_KEY}` });
    // A later save invalidates headers for the configuration read earlier.
    store.save({ provider: 'openai', key: 'sk-proj-anotherkey0123456789' });
    expect(() => use?.authHeaders()).toThrow(/settings changed/);
  });
});

type SourceFile = { name: string; text: string };

/** Files whose code (not comments) matches. */
function filesWithCode(sources: SourceFile[], pattern: RegExp): string[] {
  return sources
    .filter(({ name, text }) => pattern.test(text) && pattern.test(stripComments(name, text)))
    .map(({ name }) => name)
    .sort();
}

const REVEAL_KEY = /\brevealKey\(/;
const AUTH_HEADER = /x-goog-api-key|anthropic-version/i;

describe('secrets', () => {
  it('scrubs the key and key-shaped strings', () => {
    const out = scrubSecrets(`bad ${OPENAI_KEY} and AIzaSyAnotherKey12345 Bearer abc`, OPENAI_KEY);
    expect(out).not.toContain(OPENAI_KEY);
    expect(out).not.toContain('AIzaSyAnotherKey12345');
    expect(out).not.toContain('Bearer abc');
  });

  it('pre-selects a suggestion only when the live list has it', () => {
    expect(pickSuggested(['a-1', 'b'], 'a')).toBe('a-1');
    expect(pickSuggested(['b'], 'a')).toBeNull();
  });

  it('decrypts keys and builds auth headers only in ai-provider-auth.ts', () => {
    const sources = readdirSync(here)
      .filter((f) => /\.(ts|cjs|js)$/.test(f) && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
      .map((name) => ({ name, text: readFileSync(path.join(here, name), 'utf8') }));
    // The store defines it; only the auth module calls it.
    expect(filesWithCode(sources, REVEAL_KEY)).toEqual([
      'ai-provider-auth.ts',
      'ai-provider-store.ts',
    ]);
    expect(filesWithCode(sources, AUTH_HEADER)).toEqual(['ai-provider-auth.ts']);
    const store = sources.find((s) => s.name === 'ai-provider-store.ts')!;
    expect(stripComments(store.name, store.text).match(/revealKey\(/g)).toHaveLength(1);
  });

  it('the header and key guard ignores comments', () => {
    const text = [
      '// The gateway sends `anthropic-version` and calls revealKey(provider).',
      '/** Gemini takes x-goog-api-key instead. */',
      'export const adapter = 1; // not revealKey()',
    ].join('\n');
    const sources = [{ name: 'ai-model-adapters.ts', text }];
    expect(filesWithCode(sources, AUTH_HEADER)).toEqual([]);
    expect(filesWithCode(sources, REVEAL_KEY)).toEqual([]);
  });

  it.each([
    ["const h = { 'anthropic-version': v };", AUTH_HEADER],
    ['headers.set("x-goog-api-key", key);', AUTH_HEADER],
    ['headers[`x-goog-api-key`] = key; // a comment too', AUTH_HEADER],
    ['const key = store.revealKey(provider);', REVEAL_KEY],
  ])('the header and key guard flags code in another file: %s', (text, pattern) => {
    expect(filesWithCode([{ name: 'ai-model-adapters.ts', text }], pattern)).toEqual([
      'ai-model-adapters.ts',
    ]);
  });
});

describe('generation errors', () => {
  it('reads Retry-After as seconds or an HTTP date', () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    expect(parseRetryAfter('7', now)).toBe(7);
    expect(parseRetryAfter('Fri, 04 Dec 2026 12:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });

  it('names the model and keeps the models-list wording for Test', () => {
    expect(
      describeHttpError(404, null, null, { operation: 'generate', model: 'x-1' }),
    ).toMatchObject({
      kind: 'no_access',
      message: expect.stringContaining('The model x-1 was not found'),
    });
    expect(describeHttpError(404, null, null).kind).toBe('not_found');
    // Only a generation request can be too long.
    expect(describeHttpError(413, null, null).kind).toBe('provider_error');
  });
});
