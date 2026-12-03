/**
 * Messages between the bundled Agent Hub editor extension and Electron main.
 *
 * Main listens on 127.0.0.1 on a random port. Each Code mode window gets its
 * own random token; the port, token and session id reach the extension host
 * through code-server's env. Every request is a POST of one JSON message to
 * EDITOR_BRIDGE_PATH with `Authorization: Bearer <token>`.
 *
 * This file is bundled into the extension, so it imports nothing.
 */

/** Env vars the runtime passes to code-server. Only names with this prefix are accepted. */
export const EDITOR_BRIDGE_ENV_PREFIX = 'AGENT_HUB_CODE_MODE_';
export const EDITOR_BRIDGE_ENV = {
  port: 'AGENT_HUB_CODE_MODE_BRIDGE_PORT',
  token: 'AGENT_HUB_CODE_MODE_BRIDGE_TOKEN',
  sessionId: 'AGENT_HUB_CODE_MODE_SESSION_ID',
} as const;

export const EDITOR_BRIDGE_PATH = '/agent-hub/editor-bridge/v1';
export const EDITOR_BRIDGE_MAX_BODY_BYTES = 64 * 1024;

/** Panel tabs the editor may focus. */
export const EDITOR_PANEL_TABS = ['chat', 'board', 'epic'] as const;
export type EditorPanelTab = (typeof EDITOR_PANEL_TABS)[number];

export type EditorBridgeRequest =
  /** The session's linked card and epic. */
  | { type: 'context' }
  /** Show the Hub panel on `tab` and focus it. */
  | { type: 'focusPanel'; tab: EditorPanelTab };

export interface EditorSessionContext {
  sessionId: string;
  card: { id: string; shortId: string; title: string } | null;
  epicId: string | null;
}

export type EditorBridgeErrorCode =
  | 'unauthorized'
  | 'bad-request'
  | 'no-epic'
  | 'no-window'
  | 'unavailable';

export type EditorBridgeResponse =
  | { ok: true; context?: EditorSessionContext }
  | { ok: false; error: EditorBridgeErrorCode; message: string };

export function parseEditorBridgeRequest(
  raw: unknown,
): { ok: true; value: EditorBridgeRequest } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'Expected a JSON object.' };
  const r = raw as Record<string, unknown>;
  switch (r.type) {
    case 'context':
      return { ok: true, value: { type: 'context' } };
    case 'focusPanel':
      if (!EDITOR_PANEL_TABS.includes(r.tab as EditorPanelTab)) {
        return { ok: false, message: `tab must be one of ${EDITOR_PANEL_TABS.join(', ')}.` };
      }
      return { ok: true, value: { type: 'focusPanel', tab: r.tab as EditorPanelTab } };
    default:
      return { ok: false, message: 'Unknown message type.' };
  }
}

/** First eight characters, the form the Hub shows card ids in. */
export function shortCardId(id: string): string {
  return id.slice(0, 8);
}
