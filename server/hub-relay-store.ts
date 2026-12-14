/**
 * Hub relay records: which project sessions report back to which hub
 * channel, and the forward-card decoration for channels. Kept free of the
 * relay's runtime (dispatch, chat, project model) so the chat pipeline and the
 * dispatch route can import it without pulling those in.
 */
import { getDb } from './db.js';
import { getHubChannelBySession, getLiveHubChannel } from './hub-channels-store.js';
import { HUB_RELAY_SESSION_EVENT, hubRelayStartAction } from '../shared/utils/hubRelay.js';

/**
 * Relay mode of a Server Agent background run: a session a channel starts to
 * do one task out of sight. It acts for its channel on the relay, and closes
 * itself once its result is queued for that channel.
 */
export const HUB_RELAY_BACKGROUND_MODE = 'background';

export interface HubRelaySessionRow {
  session_id: string;
  channel_id: string;
  owner_user_id: string;
  mode: string;
  last_reported_message_id: string | null;
  last_needs_input: string | null;
  /** Error of a turn that ended since the last settle. */
  pending_error: string | null;
  created_at: string;
}

export function getHubRelaySession(sessionId: string): HubRelaySessionRow | null {
  return (
    (getDb().prepare('SELECT * FROM hub_relay_sessions WHERE session_id = ?').get(sessionId) as
      | HubRelaySessionRow
      | undefined) ?? null
  );
}

/**
 * Record the channel a relayed session reports back to. The origin is fixed
 * once recorded: every turn of the session reports there, so nothing can
 * redirect an answer another channel is still waiting for.
 */
export function recordHubRelaySession(args: {
  sessionId: string;
  channelId: string;
  ownerUserId: string;
  mode: string;
}): void {
  getDb()
    .prepare(
      `INSERT INTO hub_relay_sessions (session_id, channel_id, owner_user_id, mode)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO NOTHING`,
    )
    .run(args.sessionId, args.channelId, args.ownerUserId, args.mode);
}

/** The live hub channel a session backs, when `ownerUserId` owns it. */
export function ownedChannelOfSession(sessionId: string | null | undefined, ownerUserId: string) {
  if (!sessionId) return null;
  const channel = getHubChannelBySession(sessionId);
  return channel && channel.owner_user_id === ownerUserId ? channel : null;
}

/**
 * The live channel a session acts for on the relay: the channel it backs, or
 * for a background run the channel that started it.
 */
export function relayChannelOfSession(sessionId: string | null | undefined, ownerUserId: string) {
  if (!sessionId) return null;
  const own = ownedChannelOfSession(sessionId, ownerUserId);
  if (own) return own;
  const relay = getHubRelaySession(sessionId);
  if (!relay || relay.mode !== HUB_RELAY_BACKGROUND_MODE || relay.owner_user_id !== ownerUserId)
    return null;
  const channel = getLiveHubChannel(relay.channel_id);
  return channel && channel.owner_user_id === ownerUserId ? channel : null;
}

/** Live project sessions reporting to a channel, newest first. Background runs are not project sessions. */
export function listChannelRelaySessionIds(channelId: string): string[] {
  const rows = getDb()
    .prepare(
      `SELECT r.session_id FROM hub_relay_sessions r
         JOIN sessions s ON s.id = r.session_id AND s.deleted_at IS NULL
        WHERE r.channel_id = ? AND r.mode != ?
        ORDER BY s.created_at DESC`,
    )
    .all(channelId, HUB_RELAY_BACKGROUND_MODE) as Array<{ session_id: string }>;
  return rows.map((row) => row.session_id);
}

/** The event that tells the channel's open views a session now reports to it. */
export function hubRelaySessionEvent(
  session: { id: string } & Record<string, unknown>,
  channelSessionId: string,
): Record<string, unknown> {
  return {
    type: HUB_RELAY_SESSION_EVENT,
    sessionId: session.id,
    session: { ...session, relay_parent_session_id: channelSessionId },
  };
}

/**
 * A forward card tapped in a hub channel started `startedSessionId`: report
 * its turns back to that channel. No-op for any other calling session.
 */
export function recordHubRelayFromCallingSession(args: {
  callingSessionId: string | null | undefined;
  startedSessionId: string;
  ownerUserId: string;
  mode: string;
}): { channelSessionId: string } | null {
  try {
    const channel = ownedChannelOfSession(args.callingSessionId, args.ownerUserId);
    if (!channel) return null;
    recordHubRelaySession({
      sessionId: args.startedSessionId,
      channelId: channel.id,
      ownerUserId: args.ownerUserId,
      mode: args.mode,
    });
    return { channelSessionId: channel.session_id };
  } catch (err) {
    console.error('[hub-relay] could not record the relayed session:', (err as Error).message);
    return null;
  }
}

/**
 * Add the compact inline Start action to a forward card a hub channel's
 * assistant emitted. Channels renders the action; Full Hub keeps the card.
 */
export function decorateHubForwardEvent<
  T extends {
    type: string;
    forwardId?: string;
    projectId?: string;
    agentId?: string;
    name?: string;
    summary?: string;
    mode?: string;
  },
>(sessionId: string, event: T): T {
  if (event.type !== 'session_forward') return event;
  try {
    if (!getHubChannelBySession(sessionId)) return event;
  } catch {
    return event;
  }
  const mode = event.mode as Parameters<typeof hubRelayStartAction>[0]['mode'];
  return {
    ...event,
    inlineAction: hubRelayStartAction({
      forwardId: event.forwardId ?? '',
      projectId: event.projectId ?? '',
      agentId: event.agentId ?? '',
      name: event.name ?? '',
      summary: event.summary ?? '',
      mode,
    }),
  };
}
