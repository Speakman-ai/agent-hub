/**
 * Provider adapters for the model gateway: each turns the gateway's one
 * request shape into the provider's streaming request, and its event stream
 * back into text deltas, a finish reason and token usage.
 *
 * Formats (checked against each provider's API reference):
 *   Anthropic  POST <base>/messages, stream: true. Events: message_start
 *              (message.usage with input and cache tokens), content_block_delta
 *              with delta.type text_delta, message_delta (stop_reason, cumulative
 *              usage), message_stop, ping, error. max_tokens is required.
 *   OpenAI     POST <base>/chat/completions, stream: true with
 *              stream_options.include_usage; chunks carry choices[].delta.content
 *              and finish_reason, a last chunk with empty choices carries usage,
 *              then `data: [DONE]`. max_completion_tokens replaces max_tokens.
 *   Gemini     POST <base>/models/<model>:streamGenerateContent?alt=sse; chunks
 *              carry candidates[].content.parts[].text, finishReason and
 *              usageMetadata (last one seen wins).
 *   Custom     OpenAI Chat Completions; servers differ, so usage may be missing,
 *              finish reasons vary and stream_options may be ignored.
 *
 * Auth headers are not built here: the gateway adds ProviderForUse.authHeaders().
 */
import type {
  AiFinishReason,
  AiMessage,
  AiRequestPurpose,
  AiUsage,
} from './code-mode-ai-protocol.js';
import type { AiProviderKind } from './ai-provider-auth.js';

export interface GatewayRequest {
  purpose: AiRequestPurpose;
  system?: string;
  messages: AiMessage[];
  stop?: string[];
  maxOutputTokens: number;
  temperature?: number;
}

export interface ProviderCall {
  url: string;
  /** Request headers other than auth. */
  headers: Record<string, string>;
  body: unknown;
}

export type DecodedItem =
  | { type: 'text'; text: string }
  /** The provider reported an error inside the stream. */
  | { type: 'error'; status: number; body: string };

export interface StreamDecoder {
  /** One server-sent event from the provider. */
  feed(event: { event: string; data: string }): DecodedItem[];
  /**
   * The answer is whole: the provider sent a finish reason or its end
   * marker. Trailing usage may still follow.
   */
  complete(): boolean;
  /** The provider sent its end-of-stream marker; nothing more will come. */
  terminal(): boolean;
  finishReason(): AiFinishReason;
  usage(): AiUsage;
}

export interface ProviderAdapter {
  build(req: GatewayRequest, target: { baseUrl: string; model: string }): ProviderCall;
  decoder(): StreamDecoder;
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

const SSE_HEADERS = { 'content-type': 'application/json', accept: 'text/event-stream' };

function anthropicFinish(reason: unknown): AiFinishReason {
  switch (reason) {
    case 'end_turn':
      return 'stop';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'other';
  }
}

/**
 * Claude 4.7 and later (Haiku 5.5, Sonnet 5.6 and Opus 5.6 included) refuse
 * any temperature other than 1 under API version 2023-06-01, never take
 * top_k, and refuse all sampling parameters under newer versions, so they get
 * none. Matches family-major[-minor] ids, with or without a dated snapshot.
 */
export function anthropicRejectsSampling(model: string): boolean {
  const m = /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] === undefined ? 0 : Number(m[2]);
  return major > 4 || (major === 4 && minor >= 7);
}

export const anthropicAdapter: ProviderAdapter = {
  build(req, { baseUrl, model }) {
    // Thinking is left at the model's default: some models refuse
    // {type: "disabled"}, and the older ones already default to off.
    const body: Record<string, unknown> = {
      model,
      max_tokens: req.maxOutputTokens,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
    };
    if (req.system) body.system = req.system;
    if (req.stop?.length) body.stop_sequences = req.stop;
    if (req.temperature !== undefined && !anthropicRejectsSampling(model)) {
      body.temperature = Math.min(req.temperature, 1);
    }
    return { url: `${baseUrl}/messages`, headers: { ...SSE_HEADERS }, body };
  },
  decoder() {
    let done = false;
    let sawStop = false;
    let finish: AiFinishReason = 'other';
    const usage: AiUsage = { inputTokens: null, outputTokens: null, cachedInputTokens: null };
    const readUsage = (u: Record<string, unknown>) => {
      const input = num(u.input_tokens);
      const write = num(u.cache_creation_input_tokens) ?? 0;
      const read = num(u.cache_read_input_tokens);
      // Anthropic's input_tokens excludes cache reads and writes; report the total.
      if (input !== null) usage.inputTokens = input + write + (read ?? 0);
      if (read !== null) usage.cachedInputTokens = read;
      const output = num(u.output_tokens);
      if (output !== null) usage.outputTokens = output;
    };
    return {
      feed({ data }) {
        const msg = rec(parseJson(data));
        switch (msg.type) {
          case 'message_start':
            readUsage(rec(rec(msg.message).usage));
            return [];
          case 'content_block_delta': {
            const delta = rec(msg.delta);
            if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
              return [{ type: 'text', text: delta.text }];
            }
            return [];
          }
          case 'message_delta':
            if (rec(msg.delta).stop_reason) {
              finish = anthropicFinish(rec(msg.delta).stop_reason);
              sawStop = true;
            }
            readUsage(rec(msg.usage));
            return [];
          case 'message_stop':
            done = true;
            return [];
          case 'error': {
            const type = rec(msg.error).type;
            const status =
              type === 'rate_limit_error'
                ? 429
                : type === 'authentication_error'
                  ? 401
                  : type === 'permission_error'
                    ? 403
                    : type === 'overloaded_error'
                      ? 529
                      : 500;
            return [{ type: 'error', status, body: data }];
          }
          default:
            // ping, content_block_start/stop and any event type added later.
            return [];
        }
      },
      complete: () => done || sawStop,
      terminal: () => done,
      finishReason: () => finish,
      usage: () => usage,
    };
  },
};

/** Reasoning models refuse a custom temperature. */
function isOpenAiReasoningModel(model: string): boolean {
  return /^(o\d|gpt-[5-9])/.test(model);
}

function openAiFinish(reason: unknown): AiFinishReason {
  switch (reason) {
    case 'stop':
    case 'eos':
    case 'end_turn':
      return 'stop';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'other';
  }
}

function chatCompletionsAdapter(flavor: 'openai' | 'openai-compatible'): ProviderAdapter {
  return {
    build(req, { baseUrl, model }) {
      const messages: Array<{ role: string; content: string }> = [];
      if (req.system) messages.push({ role: 'system', content: req.system });
      for (const m of req.messages) messages.push({ role: m.role, content: m.content });
      const body: Record<string, unknown> = {
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
      };
      if (flavor === 'openai') {
        body.max_completion_tokens = req.maxOutputTokens;
        const reasoning = isOpenAiReasoningModel(model);
        if (req.temperature !== undefined && !reasoning) body.temperature = req.temperature;
        // o-series models refuse stop sequences.
        if (req.stop?.length && !/^o\d/.test(model)) body.stop = req.stop;
        // reasoning_effort is left at the model default: the accepted values
        // differ per model and an unsupported one is a 400.
      } else {
        // Local and hosted compatible servers still read max_tokens.
        body.max_tokens = req.maxOutputTokens;
        if (req.temperature !== undefined) body.temperature = req.temperature;
        if (req.stop?.length) body.stop = req.stop;
      }
      return { url: `${baseUrl}/chat/completions`, headers: { ...SSE_HEADERS }, body };
    },
    decoder() {
      let done = false;
      let sawFinish = false;
      let finish: AiFinishReason = 'other';
      const usage: AiUsage = { inputTokens: null, outputTokens: null, cachedInputTokens: null };
      return {
        feed({ data }) {
          const text = data.trim();
          if (text === '[DONE]') {
            done = true;
            return [];
          }
          const chunk = parseJson(text);
          if (chunk === undefined) return [];
          const c = rec(chunk);
          if (c.error)
            return [{ type: 'error', status: num(rec(c.error).code) ?? 500, body: text }];
          const u = rec(c.usage);
          if (Object.keys(u).length) {
            usage.inputTokens = num(u.prompt_tokens) ?? usage.inputTokens;
            usage.outputTokens = num(u.completion_tokens) ?? usage.outputTokens;
            usage.cachedInputTokens =
              num(rec(u.prompt_tokens_details).cached_tokens) ?? usage.cachedInputTokens;
          }
          const out: DecodedItem[] = [];
          const choices = Array.isArray(c.choices) ? c.choices : [];
          const first = rec(choices[0]);
          const content = rec(first.delta).content;
          if (typeof content === 'string' && content) out.push({ type: 'text', text: content });
          if (first.finish_reason) {
            finish = openAiFinish(first.finish_reason);
            sawFinish = true;
          }
          return out;
        },
        // Some compatible servers end without [DONE]; a finish reason is complete too.
        complete: () => done || sawFinish,
        // The usage chunk comes after the finish reason, so only [DONE] ends it.
        terminal: () => done,
        finishReason: () => finish,
        usage: () => usage,
      };
    },
  };
}

export const openAiAdapter = chatCompletionsAdapter('openai');
export const openAiCompatibleAdapter = chatCompletionsAdapter('openai-compatible');

/**
 * Lowest thinking level per model, only for exact ids whose supported levels
 * the Gemini thinking docs list. Newer versions of a family change what they
 * accept (some refuse `minimal`, some cannot turn thinking off, and an alias
 * can move to a model that refuses a zero budget), so every other model keeps
 * its default rather than risk a 400.
 */
const GEMINI_COMPLETION_THINKING: Record<string, Record<string, unknown>> = {
  'gemini-3-flash-preview': { thinkingLevel: 'minimal' },
  'gemini-3-pro-preview': { thinkingLevel: 'low' },
  'gemini-3.1-pro-preview': { thinkingLevel: 'low' },
};

export function geminiCompletionThinking(model: string): Record<string, unknown> | null {
  return GEMINI_COMPLETION_THINKING[model] ?? null;
}

function geminiFinish(reason: unknown): AiFinishReason {
  switch (reason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    default:
      return 'other';
  }
}

export const geminiAdapter: ProviderAdapter = {
  build(req, { baseUrl, model }) {
    const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxOutputTokens };
    if (req.stop?.length) generationConfig.stopSequences = req.stop;
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.purpose === 'completion') {
      const thinking = geminiCompletionThinking(model);
      if (thinking) generationConfig.thinkingConfig = thinking;
    }
    const body: Record<string, unknown> = {
      contents: req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig,
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    return {
      url: `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      headers: { ...SSE_HEADERS },
      body,
    };
  },
  decoder() {
    let finish: AiFinishReason = 'other';
    let sawFinish = false;
    const usage: AiUsage = { inputTokens: null, outputTokens: null, cachedInputTokens: null };
    return {
      feed({ data }) {
        const chunk = parseJson(data);
        if (chunk === undefined) return [];
        const c = rec(chunk);
        if (c.error) return [{ type: 'error', status: num(rec(c.error).code) ?? 500, body: data }];
        const meta = rec(c.usageMetadata);
        if (Object.keys(meta).length) {
          usage.inputTokens = num(meta.promptTokenCount) ?? usage.inputTokens;
          // Thinking tokens are billed as output.
          const candidates = num(meta.candidatesTokenCount);
          const thoughts = num(meta.thoughtsTokenCount);
          if (candidates !== null || thoughts !== null) {
            usage.outputTokens = (candidates ?? 0) + (thoughts ?? 0);
          }
          usage.cachedInputTokens = num(meta.cachedContentTokenCount) ?? usage.cachedInputTokens;
        }
        const blocked = rec(c.promptFeedback).blockReason;
        if (blocked) {
          finish = 'content_filter';
          sawFinish = true;
        }
        const out: DecodedItem[] = [];
        const candidate = rec(Array.isArray(c.candidates) ? c.candidates[0] : undefined);
        const parts = rec(candidate.content).parts;
        for (const part of Array.isArray(parts) ? parts : []) {
          const p = rec(part);
          if (p.thought === true) continue;
          if (typeof p.text === 'string' && p.text) out.push({ type: 'text', text: p.text });
        }
        if (candidate.finishReason) {
          finish = geminiFinish(candidate.finishReason);
          sawFinish = true;
        }
        return out;
      },
      // Gemini has no end marker: a finish reason means the answer is complete.
      complete: () => sawFinish,
      terminal: () => false,
      finishReason: () => finish,
      usage: () => usage,
    };
  },
};

export function adapterFor(kind: AiProviderKind): ProviderAdapter {
  switch (kind) {
    case 'anthropic':
      return anthropicAdapter;
    case 'openai':
      return openAiAdapter;
    case 'gemini':
      return geminiAdapter;
    case 'openai-compatible':
      return openAiCompatibleAdapter;
  }
}
