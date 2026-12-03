/**
 * The extension's end of main's push channel: a server-sent events stream on
 * the editor bridge (see code-mode-editor-protocol.ts). Opened at activation
 * and reopened with backoff whenever it drops, so a window reload or a main
 * restart only delays events; main holds them briefly meanwhile.
 */
import http from 'http';
import {
  EDITOR_BRIDGE_EVENTS_PATH,
  parseEditorBridgeEvent,
  type EditorBridgeEvent,
} from '../../code-mode-editor-protocol.js';
import type { BridgeConfig } from './bridge-client.js';

export const RECONNECT_MIN_MS = 500;
export const RECONNECT_MAX_MS = 30_000;

/** Delay before reconnect attempt `n` (0-based): doubling, capped. */
export function reconnectDelay(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(attempt, 16));
}

/**
 * Splits an event-stream body into the `data` payloads of complete events.
 * Returns the payloads and the unfinished tail to keep for the next chunk.
 */
export function parseEventStream(buffer: string): { events: string[]; rest: string } {
  const normalized = buffer.replace(/\r\n?/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: string[] = [];
  for (const block of blocks) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (data.length) events.push(data.join('\n'));
  }
  return { events, rest };
}

export interface EventsConnection {
  dispose(): void;
}

export function connectEvents(
  config: BridgeConfig,
  onEvent: (event: EditorBridgeEvent) => void,
  opts: {
    log?: (message: string) => void;
    setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  } = {},
): EventsConnection {
  const log = opts.log ?? (() => {});
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return { cancel: () => clearTimeout(t) };
    });
  let disposed = false;
  let attempt = 0;
  let req: http.ClientRequest | null = null;
  let timer: { cancel(): void } | null = null;

  function scheduleReconnect(): void {
    if (disposed || timer) return;
    const delay = reconnectDelay(attempt++);
    timer = setTimer(() => {
      timer = null;
      open();
    }, delay);
  }

  function open(): void {
    if (disposed) return;
    let buffer = '';
    const current = http.request(
      {
        host: '127.0.0.1',
        port: config.port,
        path: EDITOR_BRIDGE_EVENTS_PATH,
        method: 'GET',
        headers: { Authorization: `Bearer ${config.token}`, Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          log(`Agent Hub events: HTTP ${res.statusCode}`);
          res.resume();
          scheduleReconnect();
          return;
        }
        attempt = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          const parsed = parseEventStream(buffer + chunk);
          buffer = parsed.rest;
          for (const data of parsed.events) {
            let raw: unknown;
            try {
              raw = JSON.parse(data);
            } catch {
              continue;
            }
            const event = parseEditorBridgeEvent(raw);
            if (event) onEvent(event);
          }
        });
        res.on('close', () => {
          if (req === current) req = null;
          scheduleReconnect();
        });
      },
    );
    req = current;
    current.on('error', (err) => {
      log(`Agent Hub events: ${err.message}`);
      if (req === current) req = null;
      scheduleReconnect();
    });
    current.end();
  }

  open();
  return {
    dispose() {
      disposed = true;
      timer?.cancel();
      timer = null;
      req?.destroy();
      req = null;
    },
  };
}
