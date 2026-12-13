/**
 * Persistence for hub channels (`hub_channels`, schema in `db.ts`). Callers
 * own access checks; every lookup here is already scoped to one owner.
 */
import { randomUUID } from 'crypto';
import { getDb } from './db.js';
import type { HubChannelRow } from './types.js';

/**
 * A channel is live only while its backing session is: not archived, and the
 * session row exists and is not soft-deleted. Deleting the session through
 * the sessions API therefore hides the channel, restoring it brings it back,
 * and a purge removes non-main rows (trigger in db.ts). Everything is rebound
 * to a fresh session by ensureMainHubChannel instead.
 */
const LIVE_CHANNEL_FROM = `hub_channels c
  JOIN sessions s ON s.id = c.session_id AND s.deleted_at IS NULL`;

export function getMainHubChannel(ownerUserId: string): HubChannelRow | null {
  return (
    (getDb()
      .prepare('SELECT * FROM hub_channels WHERE owner_user_id = ? AND is_main = 1')
      .get(ownerUserId) as HubChannelRow | undefined) ?? null
  );
}

/** A live channel owned by `ownerUserId`, or null. */
export function getOwnedHubChannel(ownerUserId: string, id: string): HubChannelRow | null {
  return (
    (getDb()
      .prepare(
        `SELECT c.* FROM ${LIVE_CHANNEL_FROM}
          WHERE c.id = ? AND c.owner_user_id = ? AND c.archived_at IS NULL`,
      )
      .get(id, ownerUserId) as HubChannelRow | undefined) ?? null
  );
}

/** A live channel by id, whoever owns it, or null. */
export function getLiveHubChannel(id: string): HubChannelRow | null {
  return (
    (getDb()
      .prepare(`SELECT c.* FROM ${LIVE_CHANNEL_FROM} WHERE c.id = ? AND c.archived_at IS NULL`)
      .get(id) as HubChannelRow | undefined) ?? null
  );
}

/** The live channel a session backs, or null. */
export function getHubChannelBySession(sessionId: string): HubChannelRow | null {
  return (
    (getDb()
      .prepare(
        `SELECT c.* FROM ${LIVE_CHANNEL_FROM} WHERE c.session_id = ? AND c.archived_at IS NULL`,
      )
      .get(sessionId) as HubChannelRow | undefined) ?? null
  );
}

export function listLiveHubChannels(ownerUserId: string): HubChannelRow[] {
  return getDb()
    .prepare(
      `SELECT c.* FROM ${LIVE_CHANNEL_FROM} WHERE c.owner_user_id = ? AND c.archived_at IS NULL`,
    )
    .all(ownerUserId) as HubChannelRow[];
}

/** Session ids bound to any of the owner's channels, archived ones included. */
export function hubChannelSessionIds(ownerUserId: string): Set<string> {
  const rows = getDb()
    .prepare('SELECT session_id FROM hub_channels WHERE owner_user_id = ?')
    .all(ownerUserId) as { session_id: string }[];
  return new Set(rows.map((r) => r.session_id));
}

export function insertHubChannel(args: {
  ownerUserId: string;
  sessionId: string;
  name: string;
  focus?: string | null;
  isMain?: boolean;
}): HubChannelRow {
  const id = randomUUID();
  getDb()
    .prepare(
      `INSERT INTO hub_channels (id, owner_user_id, session_id, name, focus, is_main)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, args.ownerUserId, args.sessionId, args.name, args.focus ?? null, args.isMain ? 1 : 0);
  return getDb().prepare('SELECT * FROM hub_channels WHERE id = ?').get(id) as HubChannelRow;
}

/** Point a channel at a new session (clear, or a main whose session was deleted). */
export function rebindHubChannelSession(id: string, sessionId: string): void {
  getDb()
    .prepare(
      `UPDATE hub_channels SET session_id = ?, unread_count = 0,
         updated_at = datetime('now') WHERE id = ?`,
    )
    .run(sessionId, id);
}

export function updateHubChannel(
  id: string,
  patch: { name?: string; focus?: string | null },
): void {
  const sets: string[] = [];
  const values: (string | null)[] = [];
  if (patch.name !== undefined) {
    sets.push('name = ?');
    values.push(patch.name);
  }
  if (patch.focus !== undefined) {
    sets.push('focus = ?');
    values.push(patch.focus);
  }
  if (!sets.length) return;
  getDb()
    .prepare(
      `UPDATE hub_channels SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`,
    )
    .run(...values, id);
}

export function archiveHubChannel(id: string): void {
  getDb()
    .prepare(
      "UPDATE hub_channels SET archived_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND is_main = 0",
    )
    .run(id);
}

export function markHubChannelRead(id: string): void {
  getDb().prepare('UPDATE hub_channels SET unread_count = 0 WHERE id = ?').run(id);
}

/** Latest message time and assistant messages since the last read. */
export function hubChannelActivity(row: HubChannelRow): {
  lastMessageAt: string | null;
  unreadCount: number;
} {
  const last = getDb()
    .prepare('SELECT MAX(created_at) AS at FROM messages WHERE session_id = ?')
    .get(row.session_id) as { at: string | null } | undefined;
  return { lastMessageAt: last?.at ?? null, unreadCount: row.unread_count };
}
