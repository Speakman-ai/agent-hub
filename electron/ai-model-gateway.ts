/**
 * The model gateway: the one place in Electron main that calls an AI
 * provider for the editor (Tab completions, inline edit). The extension sends
 * a request over the editor bridge; this picks the provider and model the user
 * chose for the purpose, adds the stored key (through ProviderForUse, so the
 * key never leaves ai-provider-auth.ts as anything but a header), calls the
 * provider straight from this computer and streams text back.
 *
 * Per window: a new completion cancels the previous one (completions are
 * superseded with every keystroke), and at most MAX_IN_FLIGHT requests run at
 * once. Every request has a first-event timeout, so a hung endpoint fails
 * fast, and a total timeout. Cancelling aborts the provider request at once,
 * so it stops spending tokens.
 *
 * Completions are never retried. An edit is retried once when the connection
 * resets before any text arrived.
 *
 * Nothing here talks to a Hub, and no prompt or answer text is logged or
 * stored: the usage store keeps counts only.
 */
import {
  AI_DEFAULT_MAX_OUTPUT_TOKENS,
  createSseDecoder,
  parseAiRequest,
  type AiError,
  type AiErrorKind,
  type AiMessage,
  type AiRequest,
  type AiRequestPurpose,
  type AiStreamResult,
  type AiUsage,
} from './code-mode-ai-protocol.js';
import {
  AiProviderRequestError,
  type AiProviderGateway,
  type ProviderForUse,
} from './ai-provider-auth.js';
import { adapterFor, type GatewayRequest } from './ai-model-adapters.js';
import { KEYSTORE_UNAVAILABLE_MESSAGE, KeystoreUnavailableError } from './key-cipher.js';
import type { AiProviderErrorKind } from '../shared/utils/aiProviders.js';
import type { AiUsageStore } from './ai-usage-store.js';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AiTimeouts {
  /** No event from the provider within this long fails the request. */
  firstEventMs: number;
  /** The whole request, first byte to last. */
  totalMs: number;
}

export const DEFAULT_AI_TIMEOUTS: Record<AiRequestPurpose, AiTimeouts> = {
  completion: { firstEventMs: 8_000, totalMs: 30_000 },
  // Edit models may think before the first event.
  edit: { firstEventMs: 60_000, totalMs: 180_000 },
};

export const MAX_IN_FLIGHT = 4;

export interface AiStreamCall {
  /** Requests are capped and superseded per window. */
  windowKey: string;
  /** The raw request from the extension; validated here. */
  request: unknown;
  /** Aborts when the extension cancels or its window goes away. */
  signal?: AbortSignal;
  onDelta(text: string): void;
}

type StopReason = 'cancelled' | 'superseded' | 'timeout' | 'first_event_timeout';

interface InFlight {
  purpose: AiRequestPurpose;
  stop(reason: StopReason): void;
}

// Kinds the settings Test shares with the gateway; `not_found` means a
// missing model when generating.
const KIND_MAP: Partial<Record<AiProviderErrorKind, AiErrorKind>> = {
  not_found: 'no_access',
};

function toAiKind(kind: AiProviderErrorKind): AiErrorKind {
  return KIND_MAP[kind] ?? (kind as AiErrorKind);
}

function aiError(kind: AiErrorKind, message: string, retryAfterSeconds?: number): AiError {
  return retryAfterSeconds !== undefined ? { kind, message, retryAfterSeconds } : { kind, message };
}

/**
 * The conversation sent to a chat model. A bare prompt is one user message;
 * a prompt with a suffix asks for the text that goes between them.
 */
export function requestMessages(req: AiRequest): AiMessage[] {
  if (req.messages) return req.messages;
  const prompt = req.prompt ?? '';
  if (req.suffix === undefined || req.suffix === '') return [{ role: 'user', content: prompt }];
  return [
    {
      role: 'user',
      content:
        'Write the text that belongs at <CURSOR>. Reply with only that text, without the code around it and without code fences.\n\n' +
        `${prompt}<CURSOR>${req.suffix}`,
    },
  ];
}

function isConnectionReset(err: unknown): boolean {
  const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const codes = [e?.code, e?.cause?.code];
  if (codes.some((c) => c === 'ECONNRESET' || c === 'UND_ERR_SOCKET' || c === 'EPIPE')) {
    return true;
  }
  return /ECONNRESET|other side closed|socket hang up/i.test(`${e?.message} ${e?.cause?.message}`);
}

class StreamCut extends Error {}

/** How long to wait after the finish reason for trailing usage. */
export const AI_TAIL_MS = 1_500;

const ERROR_BODY_MS = 5_000;

/** A response body as text, or '' when it does not arrive within `ms`. */
async function textWithin(res: Response, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const text = res.text().catch(() => '');
  try {
    return await Promise.race([
      text,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(''), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The next chunk, or null when none arrives within `ms`. */
async function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<ReadableStreamReadResult<Uint8Array> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createAiModelGateway(deps: {
  providers: Pick<AiProviderGateway, 'resolveProviderForUse'>;
  usage?: Pick<AiUsageStore, 'record'>;
  fetch?: FetchLike;
  timeouts?: Partial<Record<AiRequestPurpose, Partial<AiTimeouts>>>;
  maxInFlight?: number;
  /** Override AI_TAIL_MS (tests). */
  tailMs?: number;
}) {
  const tailMs = deps.tailMs ?? AI_TAIL_MS;
  const fetchImpl: FetchLike = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const maxInFlight = deps.maxInFlight ?? MAX_IN_FLIGHT;
  const windows = new Map<string, Set<InFlight>>();

  function timeoutsFor(purpose: AiRequestPurpose): AiTimeouts {
    return { ...DEFAULT_AI_TIMEOUTS[purpose], ...deps.timeouts?.[purpose] };
  }

  /** Cancel every request a window has running (it closed, or its token was revoked). */
  function cancelWindow(windowKey: string): void {
    for (const r of [...(windows.get(windowKey) ?? [])]) r.stop('cancelled');
    windows.delete(windowKey);
  }

  function inFlight(windowKey: string): number {
    return windows.get(windowKey)?.size ?? 0;
  }

  async function stream(call: AiStreamCall): Promise<AiStreamResult> {
    let text = '';
    const failed = (error: AiError): AiStreamResult => ({ ok: false, error, text });

    const parsed = parseAiRequest(call.request);
    if (!parsed.ok) return failed(aiError('invalid_input', parsed.message));
    const req = parsed.value;
    if (call.signal?.aborted) return failed(aiError('cancelled', 'Cancelled.'));

    let use: ProviderForUse;
    try {
      const resolved = deps.providers.resolveProviderForUse(req.purpose, {
        ...(req.provider ? { provider: req.provider } : {}),
        ...(req.model ? { model: req.model } : {}),
      });
      if (!resolved.ok) return failed(aiError('no_provider', resolved.message));
      use = resolved.use;
    } catch (err) {
      if (err instanceof KeystoreUnavailableError) {
        return failed(aiError('storage_unavailable', KEYSTORE_UNAVAILABLE_MESSAGE));
      }
      return failed(aiError('provider_error', 'Could not read the AI provider settings.'));
    }

    const gatewayReq: GatewayRequest = {
      purpose: req.purpose,
      ...(req.system ? { system: req.system } : {}),
      messages: requestMessages(req),
      ...(req.stop ? { stop: req.stop } : {}),
      maxOutputTokens: req.maxOutputTokens ?? AI_DEFAULT_MAX_OUTPUT_TOKENS[req.purpose],
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    };
    const adapter = adapterFor(use.kind);
    // Built before the request takes a slot or arms timers: a build that
    // throws must leave nothing behind, and must not supersede anything.
    let providerCall: ReturnType<typeof adapter.build>;
    try {
      providerCall = adapter.build(gatewayReq, { baseUrl: use.baseUrl, model: use.model });
    } catch {
      return failed(aiError('invalid_input', 'The request could not be sent to this provider.'));
    }

    const running = windows.get(call.windowKey) ?? new Set<InFlight>();
    windows.set(call.windowKey, running);
    if (req.purpose === 'completion' && req.supersede !== false) {
      for (const r of [...running]) {
        if (r.purpose !== 'completion') continue;
        r.stop('superseded');
        // Its slot frees now; the stopped request settles on its own.
        running.delete(r);
      }
    }
    if (running.size >= maxInFlight) {
      return failed(
        aiError(
          'busy',
          `This window already has ${running.size} AI requests running. Wait for one to finish.`,
        ),
      );
    }

    const controller = new AbortController();
    let stopReason: StopReason | null = null;
    const stop = (reason: StopReason) => {
      if (stopReason) return;
      stopReason = reason;
      controller.abort();
    };
    const entry: InFlight = { purpose: req.purpose, stop };
    running.add(entry);
    const onAbort = () => stop('cancelled');
    call.signal?.addEventListener('abort', onAbort, { once: true });

    const timeouts = timeoutsFor(req.purpose);
    const totalTimer = setTimeout(() => stop('timeout'), timeouts.totalMs);
    let firstEventTimer: ReturnType<typeof setTimeout> | null = null;
    // Each attempt gets its own first-event deadline; the total one spans them all.
    const armFirstEvent = () => {
      if (firstEventTimer) clearTimeout(firstEventTimer);
      firstEventTimer = setTimeout(() => stop('first_event_timeout'), timeouts.firstEventMs);
    };
    const sawEvent = () => {
      if (firstEventTimer) clearTimeout(firstEventTimer);
      firstEventTimer = null;
    };

    const stoppedError = (): AiError => {
      switch (stopReason) {
        case 'superseded':
          return aiError('cancelled', 'Replaced by a newer completion.');
        case 'timeout':
          return aiError(
            'timeout',
            `The provider did not finish within ${Math.round(timeouts.totalMs / 1000)}s.`,
          );
        case 'first_event_timeout':
          return aiError(
            'timeout',
            `The provider sent nothing for ${Math.round(timeouts.firstEventMs / 1000)}s.`,
          );
        default:
          return aiError('cancelled', 'Cancelled.');
      }
    };

    const maxAttempts = req.purpose === 'edit' ? 2 : 1;

    try {
      for (let attempt = 1; ; attempt += 1) {
        armFirstEvent();
        const decoder = adapter.decoder();
        let usage: AiUsage = decoder.usage();
        let recorded = false;
        const record = (error: boolean) => {
          if (recorded) return;
          recorded = true;
          usage = decoder.usage();
          deps.usage?.record({
            provider: use.provider,
            purpose: req.purpose,
            model: use.model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            error,
          });
        };
        try {
          const headers = { ...providerCall.headers, ...use.authHeaders() };
          let res: Response;
          try {
            res = await fetchImpl(providerCall.url, {
              method: 'POST',
              headers,
              body: JSON.stringify(providerCall.body),
              signal: controller.signal,
              redirect: use.redirect,
            });
          } catch (err) {
            if (stopReason) throw err;
            throw Object.assign(use.networkError(err), { reset: isConnectionReset(err) });
          }
          if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
            throw new AiProviderRequestError(
              'provider_error',
              'The endpoint answered with a redirect, which is not followed so the key stays with this address. Enter the final URL as the base URL.',
            );
          }
          if (!res.ok) {
            sawEvent();
            // The status is enough to classify the error; do not wait on a stalled body.
            const body = await textWithin(res, ERROR_BODY_MS);
            throw use.httpError(res.status, body, res.headers.get('retry-after'));
          }
          if (!res.body) {
            throw new AiProviderRequestError(
              'provider_error',
              'The provider sent an empty response.',
            );
          }
          const sse = createSseDecoder();
          const utf8 = new TextDecoder();
          const reader = res.body.getReader();
          const handle = (events: Array<{ event: string; data: string }>) => {
            for (const ev of events) {
              sawEvent();
              for (const item of decoder.feed(ev)) {
                if (item.type === 'error') throw use.httpError(item.status, item.body);
                text += item.text;
                call.onDelta(item.text);
              }
            }
          };
          try {
            // Stop on the provider's own end, not the transport's: an endpoint
            // may hold the connection open, or drop it, after a whole answer.
            while (!decoder.terminal()) {
              // After the finish reason, wait briefly for trailing usage only.
              const chunk = decoder.complete()
                ? await readWithin(reader, tailMs)
                : await reader.read();
              if (chunk === null) break;
              if (chunk.done) {
                handle(sse.push(utf8.decode()));
                handle(sse.end());
                break;
              }
              handle(sse.push(utf8.decode(chunk.value, { stream: true })));
            }
          } catch (err) {
            if (err instanceof AiProviderRequestError) throw err;
            // The user no longer wants it, even if it was complete.
            if (stopReason === 'cancelled' || stopReason === 'superseded') throw err;
            if (!decoder.complete()) {
              if (stopReason) throw err;
              throw Object.assign(use.networkError(err), { reset: isConnectionReset(err) });
            }
            // A whole answer, then a reset or timeout while waiting for its tail.
          } finally {
            // Releases the connection when the answer ended before the transport did.
            void reader.cancel().catch(() => {});
          }
          if (!decoder.complete()) throw new StreamCut();
          record(false);
          return {
            ok: true,
            text,
            finishReason: decoder.finishReason(),
            usage: decoder.usage(),
            provider: use.provider,
            model: use.model,
          };
        } catch (err) {
          // A cancel or supersede still counts the request and any tokens
          // already reported, but is not an error; a timeout is.
          record(stopReason !== 'cancelled' && stopReason !== 'superseded');
          const reset = (err as { reset?: boolean }).reset === true;
          if (!stopReason && reset && attempt < maxAttempts && text === '') continue;
          throw err;
        }
      }
    } catch (err) {
      if (stopReason) return failed(stoppedError());
      if (err instanceof StreamCut) {
        return failed(aiError('network', 'The provider closed the stream before it finished.'));
      }
      if (err instanceof KeystoreUnavailableError) {
        return failed(aiError('storage_unavailable', KEYSTORE_UNAVAILABLE_MESSAGE));
      }
      if (err instanceof AiProviderRequestError) {
        // Built from scrubbed parts already.
        return failed(aiError(toAiKind(err.kind), err.message, err.retryAfterSeconds));
      }
      const message = err instanceof Error ? err.message : String(err);
      return failed(aiError('provider_error', use.scrub(message)));
    } finally {
      // However the request ended, release the provider connection (a body
      // still streaming or stalled). stopReason stays as it was.
      controller.abort();
      clearTimeout(totalTimer);
      if (firstEventTimer) clearTimeout(firstEventTimer);
      call.signal?.removeEventListener('abort', onAbort);
      running.delete(entry);
      if (running.size === 0 && windows.get(call.windowKey) === running) {
        windows.delete(call.windowKey);
      }
    }
  }

  return { stream, cancelWindow, inFlight };
}

export type AiModelGateway = ReturnType<typeof createAiModelGateway>;
