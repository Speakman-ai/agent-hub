/**
 * Editor AI over the editor bridge: what the bundled extension sends to ask
 * for a completion or an edit, and the stream main sends back.
 *
 * The extension POSTs one AiRequest as JSON to EDITOR_BRIDGE_AI_PATH with the
 * window's bridge token. Main answers with a server-sent events stream: one
 * `data:` line per AiStreamEvent, any number of `delta` events, then exactly
 * one `done` or `error`. Closing the connection cancels the request, and main
 * aborts the provider call at once.
 *
 * The request never names a key or a base URL: main picks the provider the
 * user chose for the purpose (or the override) and adds the stored key.
 *
 * This file is bundled into the extension, so it imports nothing.
 */

export const EDITOR_BRIDGE_AI_PATH = '/agent-hub/editor-bridge/v1/ai';
/** Larger than the other bridge messages: a request carries code context. */
export const EDITOR_BRIDGE_AI_MAX_BODY_BYTES = 1024 * 1024;

export const AI_REQUEST_PURPOSES = ['completion', 'edit'] as const;
export type AiRequestPurpose = (typeof AI_REQUEST_PURPOSES)[number];

export const AI_REQUEST_PROVIDERS = ['anthropic', 'openai', 'gemini', 'custom'] as const;
export type AiRequestProvider = (typeof AI_REQUEST_PROVIDERS)[number];

export interface AiMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiRequest {
  purpose: AiRequestPurpose;
  /** System instruction. */
  system?: string;
  /** A conversation; give this or `prompt`, not both. */
  messages?: AiMessage[];
  /** Text before the cursor (or the whole prompt). */
  prompt?: string;
  /** Text after the cursor, for fill-in-the-middle completions. */
  suffix?: string;
  stop?: string[];
  maxOutputTokens?: number;
  temperature?: number;
  /** Override the provider chosen for this purpose in Settings. */
  provider?: AiRequestProvider;
  /** Override the model saved for this purpose and provider. */
  model?: string;
  /**
   * For `completion` only: false keeps an earlier completion from this window
   * running. By default a new completion cancels the previous one.
   */
  supersede?: boolean;
}

export const AI_ERROR_KINDS = [
  /** No provider or model is chosen for this purpose. */
  'no_provider',
  'bad_key',
  /** The key has no access to the model, or the model does not exist. */
  'no_access',
  'rate_limited',
  'context_too_long',
  'network',
  'timeout',
  'provider_error',
  'cancelled',
  /** The window already has as many requests running as it may. */
  'busy',
  'invalid_input',
  'storage_unavailable',
  /** The bridge itself could not be reached or refused the request. */
  'unavailable',
] as const;
export type AiErrorKind = (typeof AI_ERROR_KINDS)[number];

export interface AiError {
  kind: AiErrorKind;
  /** Readable, and never carries a key or auth header. */
  message: string;
  /** For `rate_limited`, when the provider said how long to wait. */
  retryAfterSeconds?: number;
}

export type AiFinishReason = 'stop' | 'length' | 'stop_sequence' | 'content_filter' | 'other';

export interface AiUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  /** Input tokens read from the provider's prompt cache, where it reports them. */
  cachedInputTokens: number | null;
}

export type AiStreamEvent =
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      finishReason: AiFinishReason;
      usage: AiUsage;
      provider: AiRequestProvider;
      model: string;
    }
  | { type: 'error'; error: AiError };

export type AiStreamResult =
  | {
      ok: true;
      text: string;
      finishReason: AiFinishReason;
      usage: AiUsage;
      provider: AiRequestProvider;
      model: string;
    }
  | { ok: false; error: AiError; text: string };

export const AI_LIMITS = {
  maxMessages: 200,
  maxStop: 4,
  maxStopLength: 100,
  maxOutputTokens: 32_000,
  maxModelLength: 200,
} as const;

/** Default output budget when the request does not set one. */
export const AI_DEFAULT_MAX_OUTPUT_TOKENS: Record<AiRequestPurpose, number> = {
  completion: 256,
  edit: 4096,
};

export function isAiErrorKind(value: unknown): value is AiErrorKind {
  return AI_ERROR_KINDS.includes(value as AiErrorKind);
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function optionalString(r: Record<string, unknown>, key: string): Parsed<string | undefined> {
  const v = r[key];
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v !== 'string') return { ok: false, message: `${key} must be text.` };
  return { ok: true, value: v };
}

/** Validate a request from the extension. Size is bounded by the body cap. */
export function parseAiRequest(raw: unknown): Parsed<AiRequest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'Expected a JSON object.' };
  }
  const r = raw as Record<string, unknown>;
  if (!AI_REQUEST_PURPOSES.includes(r.purpose as AiRequestPurpose)) {
    return { ok: false, message: `purpose must be one of ${AI_REQUEST_PURPOSES.join(', ')}.` };
  }
  const out: AiRequest = { purpose: r.purpose as AiRequestPurpose };
  for (const key of ['system', 'prompt', 'suffix'] as const) {
    const s = optionalString(r, key);
    if (!s.ok) return s;
    if (s.value !== undefined) out[key] = s.value;
  }
  if (r.messages !== undefined && r.messages !== null) {
    if (!Array.isArray(r.messages)) return { ok: false, message: 'messages must be a list.' };
    if (r.messages.length === 0 || r.messages.length > AI_LIMITS.maxMessages) {
      return { ok: false, message: `messages must have 1 to ${AI_LIMITS.maxMessages} entries.` };
    }
    const messages: AiMessage[] = [];
    for (const m of r.messages) {
      const msg = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
      if (msg.role !== 'user' && msg.role !== 'assistant') {
        return { ok: false, message: 'Each message role must be user or assistant.' };
      }
      if (typeof msg.content !== 'string') {
        return { ok: false, message: 'Each message content must be text.' };
      }
      messages.push({ role: msg.role, content: msg.content });
    }
    if (messages[0].role !== 'user') {
      return { ok: false, message: 'The first message must be from the user.' };
    }
    out.messages = messages;
  }
  if (out.messages && (out.prompt !== undefined || out.suffix !== undefined)) {
    return { ok: false, message: 'Send messages or a prompt, not both.' };
  }
  if (!out.messages && !out.prompt) {
    return { ok: false, message: 'Send messages or a prompt.' };
  }
  if (r.stop !== undefined && r.stop !== null) {
    if (
      !Array.isArray(r.stop) ||
      r.stop.length > AI_LIMITS.maxStop ||
      !r.stop.every(
        (s) => typeof s === 'string' && s.length > 0 && s.length <= AI_LIMITS.maxStopLength,
      )
    ) {
      return {
        ok: false,
        message: `stop must be up to ${AI_LIMITS.maxStop} non-empty strings of at most ${AI_LIMITS.maxStopLength} characters.`,
      };
    }
    if (r.stop.length) out.stop = r.stop as string[];
  }
  if (r.maxOutputTokens !== undefined && r.maxOutputTokens !== null) {
    const n = r.maxOutputTokens;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > AI_LIMITS.maxOutputTokens) {
      return {
        ok: false,
        message: `maxOutputTokens must be a whole number from 1 to ${AI_LIMITS.maxOutputTokens}.`,
      };
    }
    out.maxOutputTokens = n;
  }
  if (r.temperature !== undefined && r.temperature !== null) {
    const t = r.temperature;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 2) {
      return { ok: false, message: 'temperature must be a number from 0 to 2.' };
    }
    out.temperature = t;
  }
  if (r.provider !== undefined && r.provider !== null) {
    if (!AI_REQUEST_PROVIDERS.includes(r.provider as AiRequestProvider)) {
      return { ok: false, message: `provider must be one of ${AI_REQUEST_PROVIDERS.join(', ')}.` };
    }
    out.provider = r.provider as AiRequestProvider;
  }
  const model = optionalString(r, 'model');
  if (!model.ok) return model;
  if (model.value !== undefined) {
    const m = model.value.trim();
    if (
      !m ||
      m.length > AI_LIMITS.maxModelLength ||
      /[\s\p{Cc}]/u.test(m) ||
      // A lone surrogate cannot go into a URL (Gemini puts the model in the path).
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m)
    ) {
      return { ok: false, message: 'model is not a valid model name.' };
    }
    out.model = m;
  }
  if (r.supersede !== undefined && r.supersede !== null) {
    if (typeof r.supersede !== 'boolean')
      return { ok: false, message: 'supersede must be true or false.' };
    out.supersede = r.supersede;
  }
  return { ok: true, value: out };
}

/**
 * Incremental server-sent events decoder: feed text as it arrives, get each
 * complete event's `event` name and joined `data`. Comment lines (keep-alives)
 * are skipped, and a CR LF split across two chunks is one line break.
 */
export function createSseDecoder() {
  let buffer = '';
  let data: string[] = [];
  let event = '';

  function line(text: string, out: Array<{ event: string; data: string }>): void {
    if (text === '') {
      if (data.length) out.push({ event: event || 'message', data: data.join('\n') });
      data = [];
      event = '';
      return;
    }
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
  }

  return {
    push(chunk: string): Array<{ event: string; data: string }> {
      buffer += chunk;
      const out: Array<{ event: string; data: string }> = [];
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buffer);
        if (!m) break;
        // A lone CR at the very end may be the first half of a CR LF.
        if (m[0] === '\r' && m.index === buffer.length - 1) break;
        line(buffer.slice(0, m.index), out);
        buffer = buffer.slice(m.index + m[0].length);
      }
      return out;
    },
    /** The stream ended: flush an event that had no blank line after it. */
    end(): Array<{ event: string; data: string }> {
      const out: Array<{ event: string; data: string }> = [];
      if (buffer) line(buffer.replace(/\r$/, ''), out);
      buffer = '';
      line('', out);
      return out;
    },
  };
}
