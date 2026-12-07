/** Messages between the popup or options page and the service worker. */
import type { ChromeExtensionSessionInfo } from '../../shared/utils/chromeExtensionProtocol.js';
import type { HubConnectionState } from './hub-connection.js';

export type ExtensionRequest =
  | { type: 'get-state'; tabId?: number }
  | { type: 'list-sessions' }
  | { type: 'attach-tab'; tabId: number; sessionId: string; label: string }
  | { type: 'detach-tab'; tabId: number }
  | { type: 'settings-changed' };

export interface StateReply {
  connection: HubConnectionState;
  /** The session the asked-about tab belongs to. */
  tabSession: string | null;
}

export type ListSessionsReply =
  | { ok: true; sessions: ChromeExtensionSessionInfo[] }
  | { ok: false; error: string };

/** Worker to pages: the connection changed. */
export interface ConnectionStateMessage {
  type: 'connection-state';
  state: HubConnectionState;
}

export type ActionReply = { ok: true } | { ok: false; error: string };
