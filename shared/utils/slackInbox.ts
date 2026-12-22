/**
 * Slack inbox types and pure helpers shared by the server, web and mobile:
 * the app manifest, message merging, and turning a message into a session
 * seed, ticket or todo.
 */
import type { CaptureCardDraft } from './captureCard.js';
import { clampTitle, safeCaptureDeepLink, type CaptureTodoDraft } from './captureTodo.js';

export interface SlackConnectionWire {
  id: string;
  teamId: string;
  teamName: string;
  teamUrl: string;
  slackUserId: string;
  slackUserName: string;
}

export interface SlackConversationWire {
  id: string;
  kind: 'dm' | 'group_dm' | 'channel';
  name: string;
  isPrivate: boolean;
  /** DMs always are; channels only once the user adds them. */
  inInbox: boolean;
  lastMessage: { ts: string; text: string } | null;
}

export interface SlackMessageWire {
  ts: string;
  /** Set on a thread's parent and its replies. */
  threadTs: string | null;
  channelId: string;
  /** Only on mentions, which span conversations. */
  channelName: string | null;
  userName: string;
  isSelf: boolean;
  text: string;
  replyCount: number;
  fileCount: number;
  permalink: string;
}

export interface SlackDraftWire {
  id: string;
  connectionId: string;
  sessionId: string;
  channelId: string;
  channelName: string | null;
  teamName: string;
  threadTs: string | null;
  text: string;
  revision: number;
  status: 'pending' | 'sending' | 'unconfirmed' | 'sent' | 'discarded';
  error: string | null;
  createdAt: string;
}

export const SLACK_USER_SCOPES = [
  'channels:read',
  'groups:read',
  'im:read',
  'mpim:read',
  'channels:history',
  'groups:history',
  'im:history',
  'mpim:history',
  'users:read',
  'search:read',
  'chat:write',
] as const;

/** Opens Slack's "create app" dialog with everything filled in. */
export function slackAppCreateUrl(): string {
  const manifest = {
    display_information: { name: 'Agent Hub Inbox' },
    oauth_config: { scopes: { user: SLACK_USER_SCOPES } },
    settings: {
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(
    JSON.stringify(manifest),
  )}`;
}

export function slackTsToIso(ts: string): string | null {
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

/** Messages oldest first. Also what the server returns for one read. */
export interface SlackMessageView {
  messages: SlackMessageWire[];
  /** Slack has messages older than the first one here. */
  hasOlder: boolean;
}

/**
 * Where the next older page starts: the oldest loaded message itself. Slack's
 * own cursors expire, so nothing that outlives a request may hold one.
 */
export function slackOlderBoundary(view: SlackMessageView | null): string | null {
  return (view?.hasOlder && view.messages[0]?.ts) || null;
}

/**
 * Apply a fresh read of the newest page. The page is the truth for the range
 * it covers, so a message deleted in Slack disappears; with nothing older it
 * covers everything. Older loaded messages stay unless there may be unread
 * ones in between (more than a page arrived since the last read), in which
 * case the view restarts from the page.
 */
export function applyNewestSlackPage(
  view: SlackMessageView | null,
  page: SlackMessageView,
): SlackMessageView {
  const oldest = page.messages[0]?.ts;
  const newestLoaded = view?.messages.at(-1)?.ts;
  if (!view || !page.hasOlder || !oldest || !newestLoaded || newestLoaded < oldest) return page;
  const older = view.messages.filter((m) => m.ts < oldest);
  return older.length ? { messages: [...older, ...page.messages], hasOlder: view.hasOlder } : page;
}

/** Prepend the page read before `boundary`, unless the view no longer starts there. */
export function applyOlderSlackPage(
  view: SlackMessageView | null,
  page: SlackMessageView,
  boundary: string,
): SlackMessageView | null {
  if (!view || view.messages[0]?.ts !== boundary) return view;
  const older = page.messages.filter((m) => m.ts < boundary);
  return {
    messages: [...older, ...view.messages],
    // Nothing older to start the next page from means there is no next page.
    hasOlder: page.hasOlder && older.length > 0,
  };
}

export function slackConversationLabel(c: Pick<SlackConversationWire, 'kind' | 'name'>): string {
  return c.kind === 'channel' ? `#${c.name}` : c.name;
}

const MAX_BODY = 8_000;
const clamp = (text: string) =>
  text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 1).trimEnd()}…` : text;

export interface SlackMessageContext {
  connection: Pick<SlackConnectionWire, 'id' | 'teamId' | 'teamName'>;
  /** Display label, e.g. "#support" or "Ana". */
  conversation: string;
  message: SlackMessageWire;
}

export function buildSlackSessionSeed(
  { connection, conversation, message }: SlackMessageContext,
  earlier: SlackMessageWire[] = [],
): { label: string; name: string; seed: string } {
  const firstLine = message.text.split('\n')[0].trim();
  // In a channel, answering means a thread on the message. A DM reply only
  // goes in a thread when the message is already in one.
  const threadTs = message.threadTs ?? (conversation.startsWith('#') ? message.ts : null);
  const lines = [
    "Here's a Slack message I'd like you to work on.",
    '',
    `**Workspace:** ${connection.teamName}`,
    `**Conversation:** ${conversation}`,
    `**From:** ${message.userName}`,
    `**Link:** ${message.permalink}`,
  ];
  const context = earlier.filter((m) => m.ts < message.ts && m.text).slice(-10);
  if (context.length) {
    lines.push('', 'Earlier in the conversation:');
    for (const m of context) {
      lines.push(`> ${m.userName}: ${m.text.split('\n')[0].slice(0, 300)}`);
    }
  }
  lines.push(
    '',
    clamp(message.text) || '(no text)',
    '',
    `When you are done, reply with the slack skill: \`slack.sh send ${connection.id} ${message.channelId}${
      threadTs ? ` --thread ${threadTs}` : ''
    } --text "..."\`. It goes out under my name, so it is saved as a draft for me to approve or discard in Agent Hub. Tell me when it is waiting, and do not resend it.`,
  );
  return {
    label: `Slack: ${clampTitle(firstLine, conversation)}`,
    name: firstLine || `Slack message from ${message.userName}`,
    seed: lines.join('\n'),
  };
}

export function buildSlackTodoDraft({
  connection,
  conversation,
  message,
}: SlackMessageContext): CaptureTodoDraft {
  const deepLink = safeCaptureDeepLink(message.permalink);
  const body = clamp(message.text);
  return {
    title: clampTitle(message.text.split('\n')[0], `Slack message in ${conversation}`),
    notes: [`From ${message.userName} in ${conversation} (${connection.teamName})`, body]
      .filter(Boolean)
      .join('\n\n'),
    sourceType: 'chat',
    sourceId: `slack:${connection.teamId}/${message.channelId}/${message.ts}`,
    sourceMeta: {
      kind: 'slack',
      teamName: connection.teamName,
      channelId: message.channelId,
      from: message.userName,
      ...(deepLink ? { deepLink } : {}),
    },
  };
}

export function buildSlackCardDraft(input: SlackMessageContext): CaptureCardDraft {
  const { title, notes, ...source } = buildSlackTodoDraft(input);
  const link = source.sourceMeta.deepLink;
  return {
    title,
    description: [notes, link && `Source: ${link}`].filter(Boolean).join('\n\n'),
    source,
  };
}
