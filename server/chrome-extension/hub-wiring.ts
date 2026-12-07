/**
 * Boot wiring for the Chrome extension on a Hub: the socket, the relay for
 * desktop-run sessions, the session list a tab is attached from, and closing
 * a session's tab group when it is archived or deleted.
 */
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import { attachChromeExtensionWebSocket } from './websocket.js';
import type { ChromeExtensionRegistry } from './registry.js';
import { createChromeHubRelay, type ChromeHubRelayDeps } from './hub-relay.js';
import { clearChromeSessionGrant } from './chrome-session-grant.js';
import { abortChromeConnect, attachChromeConnectToRegistry } from './chrome-connect-handoff.js';
import {
  CHROME_MAX_LISTED_SESSIONS,
  type ChromeExtensionSessionInfo,
} from '../../shared/utils/chromeExtensionProtocol.js';

/** Sessions listed for attaching a tab: the user's own, newest first. */
export const CHROME_LISTED_SESSIONS = 50;

type Db = Pick<Database.Database, 'prepare'>;

export function listChromeSessions(
  db: Db,
  userId: string,
  agentOf: (agentId: string) => { name: string | null; projectId: string | null } | null,
  limit = CHROME_LISTED_SESSIONS,
): ChromeExtensionSessionInfo[] {
  const rows = db
    .prepare(
      `SELECT id, name, agent_id FROM sessions
       WHERE owner_user_id = ? AND deleted_at IS NULL AND discarded_at IS NULL
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(userId, Math.min(limit, CHROME_MAX_LISTED_SESSIONS)) as Array<{
    id: string;
    name: string | null;
    agent_id: string;
  }>;
  return rows.map((r) => {
    const agent = agentOf(r.agent_id);
    return {
      id: r.id,
      name: (r.name ?? '').slice(0, 500) || 'Untitled session',
      agentName: agent?.name ?? null,
      projectId: agent?.projectId ?? null,
    };
  });
}

/** Of `ids`, the sessions that are gone, archived, or not `userId`'s. */
export function endedChromeSessions(db: Db, userId: string, ids: string[]): string[] {
  const stmt = db.prepare(
    'SELECT owner_user_id, deleted_at, discarded_at FROM sessions WHERE id = ?',
  );
  return ids.filter((id) => {
    const row = stmt.get(id) as
      | { owner_user_id: string | null; deleted_at: string | null; discarded_at: string | null }
      | undefined;
    return !row || !!row.deleted_at || !!row.discarded_at || row.owner_user_id !== userId;
  });
}

/**
 * Archive and delete broadcast `session_deleted`: the owner's browsers close
 * its group, and its Chrome grant ends with it.
 */
export function observeBroadcastForChrome(
  data: Record<string, unknown>,
  deps: {
    registry: Pick<ChromeExtensionRegistry, 'closeSession'>;
    ownerOf(id: string): string | null;
  },
): void {
  if (data.type !== 'session_deleted' || typeof data.sessionId !== 'string') return;
  clearChromeSessionGrant(data.sessionId);
  abortChromeConnect(data.sessionId, 'the session was archived or deleted');
  deps.registry.closeSession(deps.ownerOf(data.sessionId), data.sessionId);
}

export function installChromeExtensionHub(
  server: Server,
  deps: {
    registry: ChromeExtensionRegistry;
    db: () => Db;
    verifyKey: (key: string) => { userId: string } | null;
    agentOf: (agentId: string) => { name: string | null; projectId: string | null } | null;
    relay: Omit<ChromeHubRelayDeps, 'chrome'>;
  },
) {
  const socket = attachChromeExtensionWebSocket(server, {
    registry: deps.registry,
    verifyKey: deps.verifyKey,
    endedSessions: (userId, ids) => endedChromeSessions(deps.db(), userId, ids),
  });
  const onList = ({
    userId,
    requestId,
    reply,
  }: {
    userId: string;
    requestId: string;
    reply: (f: {
      type: 'sessions';
      requestId: string;
      sessions: ChromeExtensionSessionInfo[];
    }) => boolean;
  }) => {
    let sessions: ChromeExtensionSessionInfo[] = [];
    try {
      sessions = listChromeSessions(deps.db(), userId, deps.agentOf);
    } catch (err) {
      console.warn(`[chrome-extension] session list failed: ${(err as Error).message}`);
    }
    reply({ type: 'sessions', requestId, sessions });
  };
  deps.registry.on('list-sessions', onList);
  const relay = createChromeHubRelay({ ...deps.relay, chrome: deps.registry });
  // A Connect your Chrome card resumes when its owner's extension dials in.
  const detachConnect = attachChromeConnectToRegistry(deps.registry);
  return {
    /** Recheck every socket's key now (after a revocation). */
    revalidate: () => socket.revalidate(),
    close() {
      socket.close();
      relay.dispose();
      detachConnect();
      deps.registry.off('list-sessions', onList);
    },
  };
}
