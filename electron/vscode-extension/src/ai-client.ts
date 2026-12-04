/**
 * Editor AI from the extension: send one request to Electron main over the
 * bridge and read the streamed answer (see code-mode-ai-protocol.ts). The
 * extension never sees a key or a provider URL; main picks the provider.
 *
 * Aborting `signal` closes the connection, which makes main abort the
 * provider request. Every failure resolves as a typed error; this never
 * throws.
 */
import http from 'http';
import {
  EDITOR_BRIDGE_AI_MAX_BODY_BYTES,
  EDITOR_BRIDGE_AI_PATH,
  createSseDecoder,
  isAiErrorKind,
  type AiError,
  type AiRequest,
  type AiStreamEvent,
  type AiStreamResult,
} from '../../code-mode-ai-protocol.js';
import type { BridgeConfig } from './bridge-client.js';

export interface StreamAiOptions {
  signal?: AbortSignal;
  /** Called for each piece of text as it arrives. */
  onDelta?: (text: string) => void;
  /** Give up when the bridge sends nothing for this long (main has its own provider timeouts). */
  idleTimeoutMs?: number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 200_000;

function parseEvent(data: string): AiStreamEvent | null {
  try {
    const e = JSON.parse(data) as AiStreamEvent;
    return e && typeof e === 'object' && typeof e.type === 'string' ? e : null;
  } catch {
    return null;
  }
}

export function streamAi(
  config: BridgeConfig,
  request: AiRequest,
  opts: StreamAiOptions = {},
): Promise<AiStreamResult> {
  return new Promise((resolve) => {
    let text = '';
    let settled = false;
    let req: http.ClientRequest | null = null;
    const finish = (result: AiStreamResult) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const fail = (error: AiError) => finish({ ok: false, error, text });
    const onAbort = () => {
      fail({ kind: 'cancelled', message: 'Cancelled.' });
      req?.destroy();
    };
    if (opts.signal?.aborted) {
      fail({ kind: 'cancelled', message: 'Cancelled.' });
      return;
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > EDITOR_BRIDGE_AI_MAX_BODY_BYTES) {
      fail({
        kind: 'context_too_long',
        message: `The request is over ${EDITOR_BRIDGE_AI_MAX_BODY_BYTES / 1024} KB. Send less context.`,
      });
      return;
    }
    req = http.request(
      {
        host: '127.0.0.1',
        port: config.port,
        path: EDITOR_BRIDGE_AI_PATH,
        method: 'POST',
        // A fresh connection: a pooled socket the bridge already closed would
        // fail the request with a reset. A stream holds its socket throughout anyway.
        agent: false,
        timeout: opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        res.setEncoding('utf8');
        // A connection dropped mid-body may never emit 'end'; settle on close.
        const dropped = () =>
          fail({ kind: 'unavailable', message: 'Agent Hub closed the connection.' });
        res.on('error', dropped);
        res.on('aborted', dropped);
        res.on('close', dropped);
        if (res.statusCode !== 200) {
          // Refused before streaming: a JSON bridge error.
          let raw = '';
          res.on('data', (chunk: string) => (raw += chunk));
          res.on('end', () => {
            let message = `Agent Hub answered with HTTP ${res.statusCode}.`;
            try {
              const parsed = JSON.parse(raw) as { message?: unknown };
              if (typeof parsed.message === 'string') message = parsed.message;
            } catch {
              // Keep the status line.
            }
            fail({
              kind:
                res.statusCode === 400 || res.statusCode === 413 ? 'invalid_input' : 'unavailable',
              message,
            });
          });
          return;
        }
        const sse = createSseDecoder();
        const handle = (events: Array<{ data: string }>) => {
          for (const { data } of events) {
            const event = parseEvent(data);
            if (!event || settled) continue;
            if (event.type === 'delta' && typeof event.text === 'string') {
              text += event.text;
              opts.onDelta?.(event.text);
            } else if (event.type === 'done') {
              finish({
                ok: true,
                text,
                finishReason: event.finishReason,
                usage: event.usage,
                provider: event.provider,
                model: event.model,
              });
            } else if (event.type === 'error') {
              const kind = isAiErrorKind(event.error?.kind) ? event.error.kind : 'provider_error';
              fail({ ...event.error, kind });
            }
          }
        };
        res.on('data', (chunk: string) => handle(sse.push(chunk)));
        res.on('end', () => {
          handle(sse.end());
          fail({ kind: 'unavailable', message: 'Agent Hub closed the stream before it finished.' });
        });
      },
    );
    req.on('timeout', () => {
      fail({ kind: 'timeout', message: 'Agent Hub stopped answering.' });
      req?.destroy();
    });
    req.on('error', (err) =>
      fail({ kind: 'unavailable', message: `Could not reach Agent Hub: ${err.message}` }),
    );
    req.end(body);
  });
}
