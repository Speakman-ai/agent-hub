/**
 * The one place a provider key is decrypted and turned into request headers.
 * Everything here runs in Electron main; the page, the editor extension host
 * and the Hub never see a key or a header built from one. Provider errors are
 * scrubbed before they leave this module.
 *
 * Endpoints (checked against each provider's API reference):
 *   Anthropic  GET https://api.anthropic.com/v1/models  x-api-key + anthropic-version,
 *              paged with limit / after_id / has_more / last_id
 *   OpenAI     GET https://api.openai.com/v1/models     Authorization: Bearer
 *   Gemini     GET https://generativelanguage.googleapis.com/v1beta/models
 *              x-goog-api-key, paged with pageSize / pageToken / nextPageToken
 *   Custom     GET <base URL>/models (OpenAI-compatible), Bearer when a key is saved
 */
import {
  AI_PROVIDER_LABELS,
  AI_PURPOSES,
  sameOrigin,
  validateCustomBaseUrl,
  type AiProviderErrorKind,
  type AiProviderId,
  type AiProvidersResult,
  type AiProviderTestInput,
  type AiProviderTestResult,
  type AiProviderView,
  type AiPurpose,
} from '../shared/utils/aiProviders.js';
import { KEYSTORE_UNAVAILABLE_MESSAGE, KeystoreUnavailableError } from './key-cipher.js';
import type { AiProviderStore } from './ai-provider-store.js';

export type AiProviderKind = 'anthropic' | 'openai' | 'gemini' | 'openai-compatible';

export const PROVIDER_API_BASES: Record<Exclude<AiProviderId, 'custom'>, string> = {
  anthropic: 'https://api.anthropic.com/v1',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

/** Anthropic API version sent on every request. */
export const ANTHROPIC_VERSION = '2023-06-01';

/**
 * Pre-selected only when the provider's live list has a matching id (equal,
 * or a dated snapshot of it). Anything else stays a free choice for the user.
 */
export const SUGGESTED_MODELS: Partial<Record<AiProviderId, Record<AiPurpose, string>>> = {
  anthropic: { completion: 'claude-haiku-4-5', edit: 'claude-sonnet-4-5' },
  openai: { completion: 'gpt-4.1-mini', edit: 'gpt-4.1' },
  gemini: { completion: 'gemini-2.5-flash', edit: 'gemini-2.5-pro' },
};

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 10;
const MAX_DETAIL_LENGTH = 240;

export function providerKind(id: AiProviderId): AiProviderKind {
  return id === 'custom' ? 'openai-compatible' : id;
}

/** Auth headers for one request. The only code that puts a key into a header. */
export function buildAuthHeaders(kind: AiProviderKind, key: string | null): Record<string, string> {
  switch (kind) {
    case 'anthropic':
      return key ? { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION } : {};
    case 'gemini':
      return key ? { 'x-goog-api-key': key } : {};
    case 'openai':
    case 'openai-compatible':
      return key ? { Authorization: `Bearer ${key}` } : {};
  }
}

const KEY_SHAPES = [
  /sk-[A-Za-z0-9_-]{6,}/g,
  /AIza[0-9A-Za-z_-]{10,}/g,
  /Bearer\s+[^\s"',]+/gi,
  /(x-api-key|x-goog-api-key)["']?\s*[:=]\s*["']?[^\s"',]+/gi,
];

/** Replace the key and anything key-shaped, without shortening the text. */
function redactSecrets(text: string, key: string | null): string {
  let out = text;
  if (key) out = out.split(key).join('[redacted]');
  for (const shape of KEY_SHAPES) out = out.replace(shape, '[redacted]');
  return out;
}

/**
 * Text bound for the page: redacted in full first, then shortened, so a cut
 * can never leave part of a key that exact matching would have caught.
 */
export function scrubSecrets(text: string, key: string | null): string {
  const out = redactSecrets(text, key);
  return out.length > MAX_DETAIL_LENGTH ? `${out.slice(0, MAX_DETAIL_LENGTH)}...` : out;
}

export class AiProviderRequestError extends Error {
  constructor(
    readonly kind: AiProviderErrorKind,
    message: string,
    /** For `rate_limited`, when the provider said how long to wait. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

function providerDetail(body: unknown): string | null {
  if (!body || typeof body !== 'object') return typeof body === 'string' && body ? body : null;
  const b = body as Record<string, unknown>;
  const err = b.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const m = (err as Record<string, unknown>).message;
    if (typeof m === 'string') return m;
  }
  return typeof b.message === 'string' ? b.message : null;
}

/** Every string in an error body (codes, types, reasons), to classify it. */
function errorCodes(body: unknown): string {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 4) return;
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(body, 0);
  return out.join(' ');
}

const CONTEXT_TOO_LONG =
  /context_length_exceeded|prompt is too long|maximum context length|context window|exceeds the maximum number of tokens|too many tokens|input is too long/i;
const INVALID_KEY =
  /API_KEY_INVALID|API key not valid|invalid[ _-]?api[ _-]?key|incorrect api key/i;

/** Seconds from a Retry-After header (seconds or an HTTP date), or undefined. */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.ceil(Number(text));
  const at = Date.parse(text);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * Plain-words error for an HTTP failure, with the provider's own reason when
 * it gives one. `operation` is what was asked: listing models (Test) or
 * generating text (the model gateway).
 */
export function describeHttpError(
  status: number,
  body: unknown,
  key: string | null,
  opts: { operation?: 'models' | 'generate'; model?: string; retryAfter?: string | null } = {},
): AiProviderRequestError {
  const generate = opts.operation === 'generate';
  const detail = providerDetail(body);
  const suffix = detail ? ` Provider said: ${scrubSecrets(detail, key)}` : '';
  const codes = errorCodes(body);
  const model = opts.model ? ` ${scrubSecrets(opts.model, key)}` : '';
  if (status === 401 || (status === 400 && INVALID_KEY.test(codes))) {
    return new AiProviderRequestError(
      'bad_key',
      `The provider rejected the key. Check that it is complete and not revoked.${suffix}`,
    );
  }
  if (status === 403) {
    return new AiProviderRequestError(
      'no_access',
      generate
        ? `The key was accepted but has no access to the model${model}.${suffix}`
        : `The key was accepted but has no access to the models list.${suffix}`,
    );
  }
  if (status === 429) {
    const retryAfterSeconds = parseRetryAfter(opts.retryAfter);
    const wait = retryAfterSeconds !== undefined ? ` Try again in ${retryAfterSeconds}s.` : '';
    return new AiProviderRequestError(
      'rate_limited',
      `The provider is rate limiting this key, or its quota or spend limit is used up.${wait}${suffix}`,
      retryAfterSeconds,
    );
  }
  if (generate && (status === 413 || CONTEXT_TOO_LONG.test(codes))) {
    return new AiProviderRequestError(
      'context_too_long',
      `The request is longer than the model${model} accepts. Send less context.${suffix}`,
    );
  }
  if (status === 404) {
    return generate
      ? new AiProviderRequestError(
          'no_access',
          `The model${model} was not found, or this key cannot use it. Pick another model in Settings.${suffix}`,
        )
      : new AiProviderRequestError(
          'not_found',
          `No models endpoint at this address. Check the base URL; it usually ends in /v1.${suffix}`,
        );
  }
  return new AiProviderRequestError(
    'provider_error',
    `The provider returned HTTP ${status}.${suffix}`,
  );
}

export function describeNetworkError(err: unknown, url: string, key: string | null) {
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return 'the provider';
    }
  })();
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new AiProviderRequestError('network', `${host} did not answer in time.`);
  }
  const reason = e?.cause?.code ?? e?.message ?? 'network error';
  return new AiProviderRequestError(
    'network',
    `Could not reach ${host} (${scrubSecrets(String(reason), key)}).`,
  );
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface Connection {
  provider: AiProviderId;
  /** Saved configuration this connection was read from; null when nothing is saved. */
  revision: string | null;
  kind: AiProviderKind;
  baseUrl: string;
  key: string | null;
}

async function getJson(fetchImpl: FetchLike, url: string, conn: Connection): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...buildAuthHeaders(conn.kind, conn.key) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // Never follow a redirect: x-api-key and x-goog-api-key survive a
      // cross-origin hop, and the target would skip the base URL checks.
      redirect: 'manual',
    });
  } catch (err) {
    throw describeNetworkError(err, url, conn.key);
  }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new AiProviderRequestError(
      'provider_error',
      'The endpoint answered with a redirect, which is not followed so the key stays with this address. Enter the final URL as the base URL.',
    );
  }
  let body: unknown = null;
  const text = await res.text().catch(() => '');
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Plain-text error: keep it whole so describeHttpError redacts before it truncates.
    body = redactSecrets(text, conn.key);
  }
  if (!res.ok) throw describeHttpError(res.status, body, conn.key);
  return body;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

const NOT_A_LIST = new AiProviderRequestError(
  'provider_error',
  'The endpoint answered but did not return a model list.',
);

const MAX_MODEL_ID_LENGTH = 200;

/**
 * Model ids the provider offers, in the provider's order. Every branch goes
 * through here so the list that reaches the page drops anything carrying the
 * key or a key-shaped string (a misbehaving endpoint could echo it back).
 */
export async function fetchModelIds(fetchImpl: FetchLike, conn: Connection): Promise<string[]> {
  const ids = await collectModelIds(fetchImpl, conn);
  return [...new Set(ids)].filter(
    (id) => id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH && redactSecrets(id, conn.key) === id,
  );
}

async function collectModelIds(fetchImpl: FetchLike, conn: Connection): Promise<string[]> {
  const ids: string[] = [];
  if (conn.kind === 'anthropic') {
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({ limit: '1000' });
      if (after) qs.set('after_id', after);
      const body = asRecord(await getJson(fetchImpl, `${conn.baseUrl}/models?${qs}`, conn));
      if (!Array.isArray(body.data)) throw NOT_A_LIST;
      for (const m of body.data) {
        const id = asRecord(m).id;
        if (typeof id === 'string') ids.push(id);
      }
      if (body.has_more !== true || typeof body.last_id !== 'string') break;
      after = body.last_id;
    }
    return ids;
  }
  if (conn.kind === 'gemini') {
    let token: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({ pageSize: '1000' });
      if (token) qs.set('pageToken', token);
      const body = asRecord(await getJson(fetchImpl, `${conn.baseUrl}/models?${qs}`, conn));
      if (!Array.isArray(body.models)) throw NOT_A_LIST;
      for (const m of body.models) {
        const model = asRecord(m);
        const methods = model.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
        if (typeof model.name === 'string') ids.push(model.name.replace(/^models\//, ''));
      }
      if (typeof body.nextPageToken !== 'string' || !body.nextPageToken) break;
      token = body.nextPageToken;
    }
    return ids;
  }
  const body = asRecord(await getJson(fetchImpl, `${conn.baseUrl}/models`, conn));
  if (!Array.isArray(body.data)) throw NOT_A_LIST;
  for (const m of body.data) {
    const id = asRecord(m).id;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/** The listed id matching a suggestion (the alias itself, or a dated snapshot), or null. */
export function pickSuggested(ids: string[], suggestion: string | undefined): string | null {
  if (!suggestion) return null;
  if (ids.includes(suggestion)) return suggestion;
  return ids.find((id) => id.startsWith(`${suggestion}-`)) ?? null;
}

/** What the model gateway needs to call a provider for one purpose. */
export interface ProviderForUse {
  provider: AiProviderId;
  kind: AiProviderKind;
  baseUrl: string;
  model: string;
  /** Pass to fetch with these headers: a redirect must not carry the key elsewhere. */
  redirect: 'manual';
  /** Fresh auth headers, built from the stored key at call time. */
  authHeaders(): Record<string, string>;
  /** Text with this provider's key and anything key-shaped redacted, then shortened. */
  scrub(text: string): string;
  /** Typed error for a failed generation request; the key never appears in it. */
  httpError(status: number, bodyText: string, retryAfter?: string | null): AiProviderRequestError;
  /** Typed error for a fetch that threw (connection refused, reset, timeout). */
  networkError(err: unknown): AiProviderRequestError;
}

export type ProviderForUseResult =
  | { ok: true; use: ProviderForUse }
  | { ok: false; kind: 'no_provider'; message: string };

const PURPOSE_NAMES: Record<AiPurpose, string> = {
  completion: 'Tab completions',
  edit: 'inline edit',
};

export function createAiProviderGateway(opts: {
  store: AiProviderStore;
  fetch?: FetchLike;
  now?: () => Date;
}) {
  const { store } = opts;
  const fetchImpl: FetchLike = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = opts.now ?? (() => new Date());

  function fail(kind: AiProviderErrorKind, error: string) {
    return { ok: false as const, error, errorKind: kind };
  }

  function failFrom(err: unknown, key: string | null) {
    if (err instanceof AiProviderRequestError) return fail(err.kind, err.message);
    if (err instanceof KeystoreUnavailableError) {
      return fail('storage_unavailable', KEYSTORE_UNAVAILABLE_MESSAGE);
    }
    const message = err instanceof Error ? err.message : String(err);
    return fail('provider_error', scrubSecrets(message, key));
  }

  /** Saved connection, with a typed but unsaved key or URL taking precedence. */
  function connection(input: AiProviderTestInput): Connection | ReturnType<typeof fail> {
    const id = input.provider;
    const saved = store.get(id);
    const revision = store.revisionOf(id);
    const draftKey = typeof input.key === 'string' ? input.key.trim() : '';
    let baseUrl: string;
    if (id === 'custom') {
      const raw =
        typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl : saved.baseUrl;
      const check = validateCustomBaseUrl(raw);
      if (!check.ok) return fail('invalid_input', check.error);
      baseUrl = check.url;
    } else {
      baseUrl = PROVIDER_API_BASES[id];
    }
    // Never send a custom endpoint's saved key to a different origin.
    const savedKeyApplies = id !== 'custom' || sameOrigin(baseUrl, saved.baseUrl);
    const key =
      draftKey || (savedKeyApplies && revision !== null ? store.revealKey(id, revision) : null);
    if (!key && id !== 'custom') return fail('invalid_input', 'Enter a key or save one first.');
    return { provider: id, revision, kind: providerKind(id), baseUrl, key };
  }

  /** True when the test used exactly what is saved, so its result belongs on the record. */
  function usesSaved(input: AiProviderTestInput, saved: AiProviderView, conn: Connection) {
    if (!saved.configured) return false;
    if (typeof input.key === 'string' && input.key.trim()) return false;
    return input.provider !== 'custom' || conn.baseUrl === saved.baseUrl;
  }

  async function test(input: AiProviderTestInput): Promise<
    AiProvidersResult<{
      modelCount: number;
      models: string[];
      result: AiProviderTestResult;
      provider: AiProviderView;
    }>
  > {
    let conn: Connection | ReturnType<typeof fail>;
    try {
      conn = connection(input);
    } catch (err) {
      return failFrom(err, null);
    }
    if ('ok' in conn) return conn;
    const saved = store.get(input.provider);
    // Results are written only to the configuration that was tested; a save,
    // delete or replacement while the request runs makes these writes no-ops.
    const revision = usesSaved(input, saved, conn) ? conn.revision : null;
    try {
      const models = await fetchModelIds(fetchImpl, conn);
      const result: AiProviderTestResult = {
        ok: true,
        at: now().toISOString(),
        message:
          models.length === 1
            ? 'Connected. 1 model available.'
            : `Connected. ${models.length} models available.`,
        modelCount: models.length,
        errorKind: null,
      };
      let provider = saved;
      if (revision !== null) {
        provider = store.recordTest(input.provider, result, revision) ?? saved;
        const suggested = SUGGESTED_MODELS[input.provider];
        const fill: Partial<Record<AiPurpose, string>> = {};
        for (const purpose of ['completion', 'edit'] as const) {
          const pick = pickSuggested(models, suggested?.[purpose]);
          if (!provider.models[purpose] && pick) fill[purpose] = pick;
        }
        if (Object.keys(fill).length) {
          provider = store.setModels(input.provider, fill, revision) ?? provider;
        }
      }
      return { ok: true, modelCount: models.length, models, result, provider };
    } catch (err) {
      const failure = failFrom(err, conn.key);
      if (revision !== null) {
        store.recordTest(
          input.provider,
          {
            ok: false,
            at: now().toISOString(),
            message: failure.error,
            modelCount: null,
            errorKind: failure.errorKind,
          },
          revision,
        );
      }
      return failure;
    }
  }

  async function listModels(
    provider: AiProviderId,
  ): Promise<AiProvidersResult<{ models: string[] }>> {
    let conn: Connection | ReturnType<typeof fail>;
    try {
      conn = connection({ provider });
    } catch (err) {
      return failFrom(err, null);
    }
    if ('ok' in conn) return conn;
    try {
      return { ok: true, models: await fetchModelIds(fetchImpl, conn) };
    } catch (err) {
      return failFrom(err, conn.key);
    }
  }

  /**
   * The provider and model for a purpose: the user's choice in Settings, or
   * `override` (a saved provider, a model id) when the caller names one.
   */
  function resolveProviderForUse(
    purpose: AiPurpose,
    override: { provider?: AiProviderId; model?: string } = {},
  ): ProviderForUseResult {
    const noProvider = (message: string) => ({
      ok: false as const,
      kind: 'no_provider' as const,
      message,
    });
    const id = override.provider ?? store.defaults()[purpose];
    if (!id) {
      return noProvider(
        `No AI provider is chosen for ${PURPOSE_NAMES[purpose]}. Choose one in Settings > AI providers.`,
      );
    }
    const saved = store.get(id);
    const revision = store.revisionOf(id);
    if (!saved.configured || revision === null) {
      return noProvider(
        `${AI_PROVIDER_LABELS[id]} is not set up. Add it in Settings > AI providers.`,
      );
    }
    const model = override.model ?? saved.models[purpose];
    if (!model) {
      return noProvider(
        `No ${AI_PROVIDER_LABELS[id]} model is chosen for ${PURPOSE_NAMES[purpose]}. Pick one in Settings > AI providers.`,
      );
    }
    const baseUrl = id === 'custom' ? saved.baseUrl : PROVIDER_API_BASES[id];
    if (!baseUrl)
      return noProvider('The custom endpoint has no base URL. Set it in Settings > AI providers.');
    const kind = providerKind(id);
    // Only the configuration this object describes; after a later save the
    // caller must ask again rather than mix URL and key.
    const key = () => {
      if (store.revisionOf(id) !== revision) {
        throw new AiProviderRequestError(
          'invalid_input',
          'The AI provider settings changed. Try again.',
        );
      }
      return store.revealKey(id, revision);
    };
    // The key last put into a header. Redaction uses it even after the
    // settings change, since an error can still echo the key that was sent.
    let sentKey: string | null = null;
    // Best effort: a key that cannot be read has nothing to redact beyond its shape.
    const keyForScrub = () => {
      if (sentKey) return sentKey;
      try {
        return key();
      } catch {
        return null;
      }
    };
    return {
      ok: true,
      use: {
        provider: id,
        kind,
        baseUrl,
        model,
        redirect: 'manual',
        authHeaders: () => {
          const k = key();
          if (k) sentKey = k;
          return buildAuthHeaders(kind, k);
        },
        scrub: (text) => scrubSecrets(text, keyForScrub()),
        httpError: (status, bodyText, retryAfter) => {
          const k = keyForScrub();
          let body: unknown;
          try {
            body = bodyText ? JSON.parse(bodyText) : null;
          } catch {
            body = redactSecrets(bodyText, k);
          }
          // Some servers wrap the error in a list (Gemini streams do).
          if (Array.isArray(body) && body.length === 1) body = body[0];
          return describeHttpError(status, body, k, { operation: 'generate', model, retryAfter });
        },
        networkError: (err) => describeNetworkError(err, baseUrl, keyForScrub()),
      },
    };
  }

  /** The provider and model chosen for a purpose, or null when none is set up. */
  function getProviderForUse(purpose: AiPurpose): ProviderForUse | null {
    const r = resolveProviderForUse(purpose);
    return r.ok ? r.use : null;
  }

  /** Whether each purpose has a usable provider, key and model; reads no key. */
  function readiness(): Record<AiPurpose, boolean> {
    const out = {} as Record<AiPurpose, boolean>;
    for (const purpose of AI_PURPOSES) out[purpose] = resolveProviderForUse(purpose).ok;
    return out;
  }

  return { test, listModels, getProviderForUse, resolveProviderForUse, readiness };
}

export type AiProviderGateway = ReturnType<typeof createAiProviderGateway>;
