import { HUB_ASSISTANT_AGENT_ID } from '@shared/utils/hub';
import { isHubRelayWakeContent, type HubRelayStartAction } from '@shared/utils/hubRelay';
import {
  PROACTIVE_MESSAGE_ITEM_ACTION_LABELS,
  parseProactiveMessageMetadata,
  type ProactiveMessageItem,
  type ProactiveMessageMetadata,
} from '@shared/utils/proactiveChannelMessage';
import type { ProactiveOfferAction } from '@shared/utils/serverAgentProactive';

/** One of the caller's hub-assistant threads, as `GET /api/me/channels` returns it. */
export type HubChannel = {
  id: string;
  sessionId: string;
  name: string;
  focus: string | null;
  isMain: boolean;
  createdAt?: string;
  lastMessageAt?: string;
  unreadCount: number;
  needsInput?: boolean;
};

/**
 * ChatScreen mode for the Server Agent's transcript. Channels and the Full Hub
 * Server Agent screen both use it, so the assistant has the same Actions menu,
 * inline forward cards and composer in either place.
 */
export const SERVER_AGENT_CHAT_MODE = {
  embedded: true,
  simple: true,
  simpleServer: true,
  channels: true,
} as const;

/** Subtitle under Everything in the channel drawer. */
export const MAIN_CHANNEL_SUBTITLE = 'Your main channel';

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/** Keep rows that carry what the screen needs; the server's shape is otherwise trusted. */
export function parseHubChannels(body: unknown): HubChannel[] {
  const rows = (body as { channels?: unknown } | null)?.channels;
  if (!Array.isArray(rows)) return [];
  const out: HubChannel[] = [];
  for (const row of rows) {
    const r = row as Record<string, unknown> | null;
    const id = str(r?.id);
    const sessionId = str(r?.sessionId);
    if (!r || !id || !sessionId) continue;
    out.push({
      id,
      sessionId,
      name: str(r.name) ?? 'Channel',
      focus: str(r.focus),
      isMain: r.isMain === true,
      createdAt: str(r.createdAt) ?? undefined,
      lastMessageAt: str(r.lastMessageAt) ?? undefined,
      unreadCount: typeof r.unreadCount === 'number' && r.unreadCount > 0 ? r.unreadCount : 0,
      needsInput: r.needsInput === true,
    });
  }
  return orderChannels(out);
}

/** Everything first, then the most recently active. */
export function orderChannels(channels: readonly HubChannel[]): HubChannel[] {
  return [...channels].sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    const at = a.lastMessageAt ?? a.createdAt ?? '';
    const bt = b.lastMessageAt ?? b.createdAt ?? '';
    if (at === bt) return 0;
    return at < bt ? 1 : -1;
  });
}

export function channelSubtitle(channel: HubChannel): string {
  if (channel.isMain) return MAIN_CHANNEL_SUBTITLE;
  return channel.focus?.trim() || '';
}

/** The channel to show: the requested one while it exists, else Everything. */
export function resolveActiveChannel(
  channels: readonly HubChannel[],
  requestedId: string | null | undefined,
): HubChannel | null {
  if (requestedId) {
    const found = channels.find((c) => c.id === requestedId);
    if (found) return found;
  }
  return channels.find((c) => c.isMain) ?? channels[0] ?? null;
}

/** Unread in every channel but the one on screen (the hamburger badge). */
export function unreadElsewhere(
  channels: readonly HubChannel[],
  activeId: string | null | undefined,
): number {
  return channels.reduce((sum, c) => (c.id === activeId ? sum : sum + c.unreadCount), 0);
}

/** Zero the open channel locally so its badge clears before the server answers. */
export function markChannelRead(channels: readonly HubChannel[], id: string): HubChannel[] {
  return channels.map((c) => (c.id === id && c.unreadCount !== 0 ? { ...c, unreadCount: 0 } : c));
}

/** True when a WS event can change a channel's unread count or preview. */
export function eventTouchesChannels(event: unknown, channels: readonly HubChannel[]): boolean {
  const e = event as Record<string, unknown> | null;
  if (!e || typeof e.type !== 'string') return false;
  if (e.type === 'server_agent_proactive_message') return true;
  const sessionId =
    str(e.sessionId) ?? str((e.message as Record<string, unknown> | undefined)?.session_id);
  return !!sessionId && channels.some((c) => c.sessionId === sessionId);
}

/** A relay wake turn is the server talking to the assistant; the channel hides it. */
export function isHiddenChannelMessage(message: {
  role?: string | null;
  content?: unknown;
}): boolean {
  return message?.role === 'user' && isHubRelayWakeContent(message.content);
}

export function visibleChannelMessages<T extends { role?: string | null; content?: unknown }>(
  messages: readonly T[],
): T[] {
  return messages.some(isHiddenChannelMessage)
    ? messages.filter((m) => !isHiddenChannelMessage(m))
    : [...messages];
}

export function proactiveMetadataOf(message: {
  role?: string | null;
  metadata?: unknown;
}): ProactiveMessageMetadata | null {
  if (message?.role !== 'assistant' || message.metadata == null) return null;
  return parseProactiveMessageMetadata(message.metadata);
}

export type ProactiveItemButton = { action: ProactiveOfferAction; label: string };

const ITEM_ACTIONS: readonly ProactiveOfferAction[] = ['accept', 'snooze', 'never'];

/** Buttons for an open item; settled items show a status line instead. */
export function proactiveItemButtons(item: ProactiveMessageItem): ProactiveItemButton[] {
  if (item.status !== 'open') return [];
  return ITEM_ACTIONS.map((action) => ({
    action,
    label: PROACTIVE_MESSAGE_ITEM_ACTION_LABELS[action],
  }));
}

export function proactiveItemStatusText(item: ProactiveMessageItem): string | null {
  switch (item.status) {
    case 'open':
      return null;
    case 'accepted':
      return 'Started';
    case 'opened':
      return 'Opened';
    case 'dismissed':
      return 'Not now';
    case 'expired':
      return 'No longer needed';
    case 'suppressed':
      return "I won't message you about this again";
    default:
      return null;
  }
}

/**
 * Optimistic state after an action, so the buttons settle at once. The
 * server's `server_agent_proactive_message` update replaces it.
 */
export function proactiveItemAfterAction(
  item: ProactiveMessageItem,
  action: ProactiveOfferAction,
): ProactiveMessageItem {
  const status =
    action === 'accept'
      ? 'accepted'
      : action === 'snooze'
        ? 'dismissed'
        : action === 'open'
          ? 'opened'
          : 'suppressed';
  return { ...item, status };
}

/** The compact Start a hub channel's forward event carries, when it has one. */
export function hubRelayStartActionOf(forward: unknown): HubRelayStartAction | null {
  const action = (forward as { inlineAction?: unknown } | null)?.inlineAction as
    | Partial<HubRelayStartAction>
    | undefined;
  if (!action || action.kind !== 'hub_relay_start') return null;
  if (!action.forwardId || !action.projectId || !action.agentId) return null;
  return action as HubRelayStartAction;
}

/** Index of a message in the chat list, for scrolling a push tap to it. */
export function indexOfMessage(
  rows: readonly { type?: string; key?: string }[],
  messageId: string | null | undefined,
): number {
  if (!messageId) return -1;
  return rows.findIndex((row) => row.type === 'message' && row.key === messageId);
}

/**
 * Apply a `server_agent_proactive_message` event to the open chat. A new
 * message is appended; an update replaces a loaded copy and is dropped for
 * one outside the loaded page, so it never shows up below newer messages.
 */
export function applyProactiveMessage<T extends { id?: unknown }>(
  messages: readonly T[],
  message: T,
  action: 'created' | 'updated',
): T[] {
  const at = messages.findIndex((m) => m.id === message.id);
  if (at === -1) return action === 'created' ? [...messages, message] : [...messages];
  const next = [...messages];
  next[at] = message;
  return next;
}

/** WS event types that can change a channel's unread count. */
export const CHANNEL_ACTIVITY_EVENTS = new Set([
  'done',
  'error',
  'message_added',
  'session_state',
  'server_agent_proactive_message',
]);

/** Name shown for the hub assistant in Channels: the user's pick, else a neutral word. */
export function channelsAssistantName(settings: { name?: string | null } | null): string {
  return settings?.name?.trim() || 'Assistant';
}

/**
 * True when the chat moved off the open channel to another hub session while
 * the channel is still the bound hub session: a late sessions load selected
 * the session it was asked for before a channel switch. When the hub session
 * itself changed (Clear) the chat follows it, and a project session (a link
 * opened in Full Hub) is left alone.
 */
export function shouldRebindChannel(state: {
  channelSessionId: string;
  hubSessionId: string | null;
  activeSessionId: string | null;
  activeAgentId: string | null;
}): boolean {
  return (
    state.activeAgentId === HUB_ASSISTANT_AGENT_ID &&
    !!state.activeSessionId &&
    state.hubSessionId === state.channelSessionId &&
    state.activeSessionId !== state.channelSessionId
  );
}

/** A loaded channel list and the account (server, user, org) it came from. */
export type OwnedChannels = { key: string | null; list: HubChannel[]; loaded: boolean };

export const EMPTY_OWNED: OwnedChannels = { key: null, list: [], loaded: false };

const NO_CHANNELS: HubChannel[] = [];

/** The list only when it was loaded for the account the app serves now. */
export function channelsForAccount(
  owned: OwnedChannels,
  accountKey: string | null | undefined,
): HubChannel[] {
  return accountKey && owned.key === accountKey ? owned.list : NO_CHANNELS;
}

/**
 * The item to show: the local post-action state covers only the gap until the
 * server's copy of the revision it was made from settles. Any newer revision
 * wins, including an accepted offer the server reopened after its dispatch
 * failed, so the retry buttons come back.
 */
export function itemWithLocalOverride(
  server: ProactiveMessageItem,
  local: ProactiveMessageItem | undefined,
): ProactiveMessageItem {
  if (!local) return server;
  if (server.revision > local.revision) return server;
  return server.status === 'open' ? local : server;
}

/**
 * What the user asked Channels to show: a channel, and a message to scroll to
 * (a push tap, counted by `request` so the same tap twice scrolls twice). It
 * belongs to the account it was made under. One made before any account is
 * active (a cold-start push tap, before the socket connects) has no owner and
 * is adopted by the first account; one made under another account is dropped.
 */
export type ChannelsIntent = {
  account: string | null;
  channelId: string | null;
  messageId: string | null;
  request: number;
};

export function initialChannelsIntent(
  account: string | null,
  params: { channelId?: unknown; messageId?: unknown } | null | undefined,
): ChannelsIntent {
  return pushChannelsIntent({ account, channelId: null, messageId: null, request: 0 }, account, {
    channelId: params?.channelId,
    messageId: params?.messageId,
  });
}

/**
 * The intent as seen by `account`: kept, adopted when unowned, or reset to
 * Everything when another account made it. With no account active (signed
 * out, still connecting) it is kept as is until one is.
 */
export function channelsIntentFor(intent: ChannelsIntent, account: string | null): ChannelsIntent {
  if (account === null || intent.account === account) return intent;
  if (intent.account === null) return { ...intent, account };
  return { account, channelId: null, messageId: null, request: intent.request };
}

/** A push tap (or deep link). Null when the params name nothing. */
export function pushChannelsIntent(
  intent: ChannelsIntent,
  account: string | null,
  params: { channelId?: unknown; messageId?: unknown },
): ChannelsIntent {
  const channelId = str(params.channelId);
  const messageId = str(params.messageId);
  const base = channelsIntentFor(intent, account);
  if (!channelId && !messageId) return base;
  return {
    account,
    channelId: channelId ?? base.channelId,
    messageId,
    request: base.request + 1,
  };
}

/** The user picked a channel (drawer, create). Any push scroll target ends. */
export function selectChannelIntent(
  intent: ChannelsIntent,
  account: string | null,
  channelId: string | null,
): ChannelsIntent {
  const base = channelsIntentFor(intent, account);
  return { ...base, channelId, messageId: null };
}

/**
 * True for a real switch to another account: not the first activation, and
 * not a gap with no account in between (compare with the last account seen).
 */
export function isAccountSwitch(lastSeen: string | null, next: string | null): boolean {
  return lastSeen !== null && next !== null && lastSeen !== next;
}
