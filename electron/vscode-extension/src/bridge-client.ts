/** The extension's end of the editor bridge (see code-mode-editor-protocol.ts). */
import http from 'http';
import {
  EDITOR_BRIDGE_SETTINGS,
  EDITOR_BRIDGE_PATH,
  type EditorBridgeRequest,
  type EditorBridgeResponse,
} from '../../code-mode-editor-protocol.js';

export interface BridgeConfig {
  port: number;
  token: string;
  sessionId: string;
}

/**
 * From the window's workspace settings (see code-mode-workspace.ts). Null when
 * the editor was not opened by Agent Hub, or the settings are malformed.
 */
export function bridgeConfigFromSettings(get: (key: string) => unknown): BridgeConfig | null {
  const text = (key: string) => {
    const value = get(key);
    return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  };
  const port = Number(text(EDITOR_BRIDGE_SETTINGS.port));
  const token = text(EDITOR_BRIDGE_SETTINGS.token);
  const sessionId = text(EDITOR_BRIDGE_SETTINGS.sessionId);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token || !sessionId) return null;
  return { port, token, sessionId };
}

export type BridgeSend = (msg: EditorBridgeRequest) => Promise<EditorBridgeResponse>;

/** Starting Finalize can take several Hub calls (level, start); give it longer. */
const SLOW_MESSAGES = new Set<EditorBridgeRequest['type']>(['startFinalize', 'cancelFinalize']);
export const SLOW_MESSAGE_TIMEOUT_MS = 60_000;

export function createBridgeClient(config: BridgeConfig, timeoutMs = 10_000): BridgeSend {
  return (msg) =>
    new Promise((resolve) => {
      const timeout = SLOW_MESSAGES.has(msg.type)
        ? Math.max(timeoutMs, SLOW_MESSAGE_TIMEOUT_MS)
        : timeoutMs;
      const body = JSON.stringify(msg);
      const unavailable = (message: string): void =>
        resolve({ ok: false, error: 'unavailable', message });
      const req = http.request(
        {
          host: '127.0.0.1',
          port: config.port,
          path: EDITOR_BRIDGE_PATH,
          method: 'POST',
          timeout,
          headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as EditorBridgeResponse);
            } catch {
              unavailable(`Agent Hub answered with HTTP ${res.statusCode}.`);
            }
          });
          res.on('error', () => unavailable('Agent Hub closed the connection.'));
        },
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', (err) => unavailable(`Could not reach Agent Hub: ${err.message}`));
      req.end(body);
    });
}
