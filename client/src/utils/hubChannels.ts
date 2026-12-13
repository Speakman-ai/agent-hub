import { DEFAULT_SERVER_AGENT_NAME, MAIN_HUB_CHANNEL_NAME } from '@shared/utils/hub';

/** One of the signed-in user's hub-assistant threads (`GET /api/me/channels`). */
export type HubChannel = {
  id: string;
  sessionId: string;
  name: string;
  focus: string | null;
  isMain: boolean;
  createdAt: string;
  lastMessageAt: string;
  unreadCount: number;
  needsInput: boolean;
  needsInputKind?: string | null;
};

/** The channel Channels last showed, so a reload reopens it. */
export const ACTIVE_CHANNEL_KEY = 'agenthub.activeChannel';

export const MAIN_CHANNEL_SUBTITLE = 'Your main channel';

/** What Channels calls the assistant before the user names it. */
export const CHANNELS_ASSISTANT_FALLBACK_NAME = 'Assistant';

/** The assistant's configured name; Channels never shows the built-in default label. */
export function channelsAssistantName(name: string | null | undefined): string {
  const trimmed = name?.trim() ?? '';
  if (!trimmed || trimmed === DEFAULT_SERVER_AGENT_NAME) return CHANNELS_ASSISTANT_FALLBACK_NAME;
  return trimmed;
}

/** Everything first, then the most recently active. Archived rows never reach the client. */
export function orderHubChannels(channels: readonly HubChannel[]): HubChannel[] {
  return [...channels].sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    if (a.lastMessageAt === b.lastMessageAt) return a.name.localeCompare(b.name);
    return a.lastMessageAt < b.lastMessageAt ? 1 : -1;
  });
}

export function channelSubtitle(channel: Pick<HubChannel, 'isMain' | 'focus'>): string {
  if (channel.isMain) return MAIN_CHANNEL_SUBTITLE;
  return channel.focus?.trim() || '';
}

export function channelDisplayName(channel: Pick<HubChannel, 'isMain' | 'name'>): string {
  return channel.isMain ? MAIN_HUB_CHANNEL_NAME : channel.name;
}

/**
 * Unread shown on a row. The channel on screen reads as zero: its messages
 * are being read as they arrive, even before the server confirms it.
 */
export function channelUnread(channel: HubChannel, openChannelId: string | null): number {
  if (channel.id === openChannelId) return 0;
  return Math.max(0, channel.unreadCount || 0);
}

export function unreadBadgeText(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? '99+' : String(count);
}

/** The saved channel when it still exists, otherwise Everything, otherwise the first row. */
export function pickActiveChannel(
  channels: readonly HubChannel[],
  preferredId: string | null | undefined,
): HubChannel | null {
  if (channels.length === 0) return null;
  if (preferredId) {
    const kept = channels.find((c) => c.id === preferredId);
    if (kept) return kept;
  }
  return channels.find((c) => c.isMain) ?? channels[0];
}

export function mainChannel(channels: readonly HubChannel[]): HubChannel | null {
  return channels.find((c) => c.isMain) ?? null;
}

/** Replace one channel in the list (after create, rename or mark-read), keeping order rules. */
export function upsertHubChannel(
  channels: readonly HubChannel[],
  channel: HubChannel,
): HubChannel[] {
  const rest = channels.filter((c) => c.id !== channel.id);
  return orderHubChannels([...rest, channel]);
}

export function markChannelReadLocally(
  channels: readonly HubChannel[],
  channelId: string,
): HubChannel[] {
  let changed = false;
  const next = channels.map((c) => {
    if (c.id !== channelId || c.unreadCount === 0) return c;
    changed = true;
    return { ...c, unreadCount: 0 };
  });
  return changed ? next : (channels as HubChannel[]);
}

const ACTIVITY_EVENT_TYPES = new Set([
  'message',
  'message_added',
  'done',
  'error',
  'interrupted',
  'session_state',
  'session_needs_input',
  'server_agent_proactive_message',
  'session-updated',
]);

/**
 * True when a chat WS event can change a channel's unread count, last
 * activity or needs-input flag. There is no channel-list event, so the list
 * is refetched on these.
 */
export function isChannelActivityEvent(
  data: { type?: unknown; sessionId?: unknown; message?: { session_id?: unknown } | null } | null,
  channelSessionIds: ReadonlySet<string>,
): boolean {
  if (!data || typeof data.type !== 'string' || !ACTIVITY_EVENT_TYPES.has(data.type)) return false;
  const sessionId =
    typeof data.sessionId === 'string'
      ? data.sessionId
      : typeof data.message?.session_id === 'string'
        ? data.message.session_id
        : null;
  return !!sessionId && channelSessionIds.has(sessionId);
}

export function readActiveChannelId(
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): string | null {
  try {
    return storage?.getItem(ACTIVE_CHANNEL_KEY) || null;
  } catch {
    return null;
  }
}

export function writeActiveChannelId(
  id: string,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(ACTIVE_CHANNEL_KEY, id);
  } catch {
    // Best-effort; Everything opens next time.
  }
}

function defaultStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
