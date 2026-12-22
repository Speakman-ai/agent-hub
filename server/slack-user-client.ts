/**
 * Slack Web API calls for the Slack inbox, made with a user's own token
 * (`xoxp-`) from an internal app in that workspace. Shapes Slack's responses
 * for the clients: names resolved, markup turned into plain text.
 */
import type {
  SlackConversationWire,
  SlackMessageView,
  SlackMessageWire,
} from '../shared/utils/slackInbox.js';
import type { SlackConnection } from './slack-inbox-store.js';

const CALL_TIMEOUT_MS = 20_000;

export class SlackApiError extends Error {
  constructor(
    /** Slack's error code, or `unreachable` when no usable answer came back. */
    readonly slackError: string,
    /** Whether the call may have taken effect anyway. */
    readonly outcomeUnknown: boolean,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Slack: ${slackError}`);
  }
}

// Slack documents these as possibly applied in part.
const UNKNOWN_OUTCOME = new Set([
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
]);

export async function slackCall<T = Record<string, any>>(
  token: string,
  method: string,
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<{ data: T; scopes: string[] | null }> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) body.set(k, String(v));
  let res: Response;
  let data: any;
  try {
    res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (res.status === 429) {
      throw new SlackApiError('ratelimited', false, Number(res.headers.get('retry-after')) || 30);
    }
    data = await res.json();
  } catch (err: unknown) {
    if (err instanceof SlackApiError) throw err;
    throw new SlackApiError('unreachable', true);
  }
  if (!data?.ok) {
    const code = typeof data?.error === 'string' ? data.error : 'unreachable';
    throw new SlackApiError(code, code === 'unreachable' || UNKNOWN_OUTCOME.has(code));
  }
  const scopes = res.headers.get('x-oauth-scopes');
  return { data: data as T, scopes: scopes ? scopes.split(',').map((s) => s.trim()) : null };
}

export interface SlackIdentity {
  teamId: string;
  teamName: string;
  teamUrl: string;
  slackUserId: string;
  slackUserName: string;
  scopes: string[] | null;
}

export async function identifySlackToken(token: string): Promise<SlackIdentity> {
  const { data, scopes } = await slackCall<any>(token, 'auth.test');
  const url = String(data.url ?? '');
  if (!/^https:\/\/([a-z0-9-]+\.)+slack\.com\/$/i.test(url) || !data.team_id || !data.user_id) {
    throw new SlackApiError('unreachable', false);
  }
  return {
    teamId: data.team_id,
    teamName: data.team || data.team_id,
    teamUrl: url,
    slackUserId: data.user_id,
    slackUserName: data.user || data.user_id,
    scopes,
  };
}

/** One value per key, shared by concurrent callers and dropped after `ttlMs` or on failure. */
class TtlCache<T> {
  private entries = new Map<string, { at: number; value: Promise<T> }>();
  constructor(private ttlMs: number) {}
  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = load();
    const entry = { at: Date.now(), value };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }
  drop(prefix: string): void {
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key);
  }
}

const directoryCache = new TtlCache<Map<string, string>>(60 * 60_000);
const userCache = new TtlCache<string>(60 * 60_000);
const conversationCache = new TtlCache<{ rows: any[]; truncated: boolean }>(60_000);
const lastMessageCache = new TtlCache<any | null>(3 * 60_000);

export function forgetSlackConnection(connectionId: string): void {
  for (const cache of [directoryCache, userCache, conversationCache, lastMessageCache]) {
    cache.drop(`${connectionId}:`);
  }
}

function displayName(user: any): string {
  return (
    user?.profile?.display_name?.trim() ||
    user?.profile?.real_name?.trim() ||
    user?.real_name?.trim() ||
    user?.name ||
    user?.id ||
    'Unknown'
  );
}

const MAX_PAGES = 5;

/** Up to 1000 members in one or two calls, so a long DM list is not one lookup each. */
function directory(conn: SlackConnection): Promise<Map<string, string>> {
  return directoryCache.get(`${conn.id}:`, async () => {
    const names = new Map<string, string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data } = await slackCall<any>(conn.token, 'users.list', { limit: 200, cursor });
      for (const user of data.members ?? []) names.set(user.id, displayName(user));
      cursor = data.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return names;
  });
}

/** Names for these users. One that cannot be read shows as its id. */
async function resolveNames(
  conn: SlackConnection,
  ids: Iterable<string>,
): Promise<Map<string, string>> {
  const known = await directory(conn).catch(() => new Map<string, string>());
  const out = new Map<string, string>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const name = known.get(id);
    if (name) out.set(id, name);
    else missing.push(id);
  }
  await Promise.all(
    missing.map(async (id, i) => {
      if (i >= 30) return void out.set(id, id);
      const name = await userCache
        .get(`${conn.id}:${id}`, async () => {
          const { data } = await slackCall<any>(conn.token, 'users.info', { user: id });
          return displayName(data.user);
        })
        .catch(() => id);
      out.set(id, name);
    }),
  );
  return out;
}

const unescapeSlack = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export const escapeSlack = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Slack markup to plain text: `<@U1>` to `@Ana`, `<url|label>` to `label (url)`. */
export function slackTextToPlain(text: string, names: Map<string, string>): string {
  const plain = text.replace(/<([^<>]+)>/g, (_all, inner: string) => {
    const bar = inner.indexOf('|');
    const target = bar < 0 ? inner : inner.slice(0, bar);
    const label = bar < 0 ? '' : inner.slice(bar + 1);
    if (target.startsWith('@'))
      return `@${names.get(target.slice(1)) ?? (label || target.slice(1))}`;
    if (target.startsWith('#')) return `#${label || target.slice(1)}`;
    if (target.startsWith('!')) return label || `@${target.slice(1).split('^')[0]}`;
    if (!label || label === target) return target.replace(/^mailto:/, '');
    return target === `mailto:${label}` ? label : `${label} (${target})`;
  });
  return unescapeSlack(plain);
}

function rawText(message: any): string {
  if (message.text) return message.text;
  return (message.attachments ?? [])
    .map((a: any) => a?.text || a?.fallback || a?.title || '')
    .filter(Boolean)
    .join('\n');
}

const mentionedIds = (text: string) =>
  [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]);

function permalink(conn: SlackConnection, channel: string, ts: string, threadTs: string | null) {
  const base = `${conn.teamUrl}archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}

async function shapeMessages(
  conn: SlackConnection,
  channelId: string,
  raw: any[],
): Promise<SlackMessageWire[]> {
  const names = await resolveNames(
    conn,
    raw.flatMap((m) => [...(m.user ? [m.user] : []), ...mentionedIds(rawText(m))]),
  );
  return raw
    .map((m): SlackMessageWire => {
      const threadTs = m.thread_ts ?? null;
      return {
        ts: m.ts,
        threadTs,
        channelId,
        channelName: null,
        userName: (m.user && names.get(m.user)) || m.bot_profile?.name || m.username || 'Unknown',
        isSelf: m.user === conn.slackUserId,
        text: slackTextToPlain(rawText(m), names),
        replyCount: m.reply_count ?? 0,
        fileCount: m.files?.length ?? 0,
        permalink: permalink(conn, channelId, m.ts, threadTs),
      };
    })
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
}

function listRawConversations(conn: SlackConnection) {
  return conversationCache.get(`${conn.id}:`, async () => {
    const rows: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data } = await slackCall<any>(conn.token, 'users.conversations', {
        types: 'public_channel,private_channel,mpim,im',
        exclude_archived: true,
        limit: 200,
        cursor,
      });
      rows.push(...(data.channels ?? []));
      cursor = data.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return { rows, truncated: !!cursor };
  });
}

/** `mpdm-ana--bo--me-1` to `ana, bo`. */
function groupDmName(raw: string, self: string): string {
  const people = raw
    .replace(/^mpdm-/, '')
    .replace(/-\d+$/, '')
    .split('--');
  return people.filter((p) => p && p !== self).join(', ') || raw;
}

/**
 * Slack's list has no last activity, and reading it costs one history call per
 * conversation out of about 50 a minute. So previews cover the DMs Slack ranks
 * highest and the followed channels, up to this many.
 */
const PREVIEW_LIMIT = 15;

export async function listSlackConversations(
  conn: SlackConnection,
  followed: Set<string>,
): Promise<{ conversations: SlackConversationWire[]; truncated: boolean }> {
  const { rows, truncated } = await listRawConversations(conn);
  const live = rows.filter((c) => !c.is_user_deleted);
  const names = await resolveNames(
    conn,
    live.filter((c) => c.is_im).map((c) => c.user),
  );
  const previewed = [
    ...live.filter((c) => followed.has(c.id)),
    ...live
      .filter((c) => c.is_im || c.is_mpim)
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)),
  ].slice(0, PREVIEW_LIMIT);
  const last = new Map<string, any>();
  await Promise.all(
    previewed.map(async (c) => {
      const message = await lastMessageCache
        .get(`${conn.id}:${c.id}`, async () => {
          const { data } = await slackCall<any>(conn.token, 'conversations.history', {
            channel: c.id,
            limit: 1,
          });
          return data.messages?.[0] ?? null;
        })
        .catch(() => null);
      if (message) last.set(c.id, message);
    }),
  );
  const mentioned = await resolveNames(
    conn,
    [...last.values()].flatMap((m) => mentionedIds(rawText(m))),
  );
  const conversations = live.map((c): SlackConversationWire => {
    const kind = c.is_im ? 'dm' : c.is_mpim ? 'group_dm' : 'channel';
    const message = last.get(c.id);
    return {
      id: c.id,
      kind,
      name:
        kind === 'dm'
          ? (names.get(c.user) ?? c.user)
          : kind === 'group_dm'
            ? groupDmName(c.name ?? c.id, conn.slackUserName)
            : (c.name ?? c.id),
      isPrivate: !!c.is_private,
      inInbox: kind !== 'channel' || followed.has(c.id),
      lastMessage: message
        ? { ts: message.ts, text: slackTextToPlain(rawText(message), mentioned).slice(0, 200) }
        : null,
    };
  });
  conversations.sort((a, b) => {
    const at = a.lastMessage?.ts ?? '';
    const bt = b.lastMessage?.ts ?? '';
    return at === bt ? a.name.localeCompare(b.name) : at < bt ? 1 : -1;
  });
  return { conversations, truncated };
}

export async function slackConversationName(
  conn: SlackConnection,
  channelId: string,
): Promise<string | null> {
  const { rows } = await listRawConversations(conn);
  const c = rows.find((row) => row.id === channelId);
  if (!c) return null;
  if (c.is_im) return (await resolveNames(conn, [c.user])).get(c.user) ?? null;
  return c.is_mpim ? groupDmName(c.name ?? c.id, conn.slackUserName) : `#${c.name}`;
}

export async function readSlackMessages(
  conn: SlackConnection,
  channelId: string,
  opts: { threadTs?: string; before?: string },
): Promise<SlackMessageView> {
  if (!opts.threadTs) {
    const { data } = await slackCall<any>(conn.token, 'conversations.history', {
      channel: channelId,
      limit: 50,
      // Exclusive: Slack leaves out the message at `latest` itself.
      latest: opts.before,
    });
    return {
      messages: await shapeMessages(conn, channelId, data.messages ?? []),
      hasOlder: !!data.has_more,
    };
  }
  // Replies page oldest first, so stopping early would hide the newest ones.
  // Always read to the end, in the largest pages Slack allows.
  const raw: any[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  do {
    if (cursor) read.add(cursor);
    const { data } = await slackCall<any>(conn.token, 'conversations.replies', {
      channel: channelId,
      ts: opts.threadTs,
      limit: 1000,
      cursor,
    });
    raw.push(...(data.messages ?? []));
    cursor = data.response_metadata?.next_cursor || undefined;
  } while (cursor && !read.has(cursor));
  const unique = [...new Map(raw.map((m) => [m.ts, m])).values()];
  return { messages: await shapeMessages(conn, channelId, unique), hasOlder: false };
}

export async function searchSlackMentions(conn: SlackConnection): Promise<SlackMessageWire[]> {
  const tag = `<@${conn.slackUserId}>`;
  const { data } = await slackCall<any>(conn.token, 'search.messages', {
    query: tag,
    sort: 'timestamp',
    sort_dir: 'desc',
    count: 50,
  });
  // Search is loose about punctuation, so keep only real mentions.
  const matches = (data.messages?.matches ?? []).filter(
    (m: any) => m.channel?.id && mentionedIds(m.text ?? '').includes(conn.slackUserId),
  );
  const names = await resolveNames(
    conn,
    matches.flatMap((m: any) => [
      ...(m.user ? [m.user] : []),
      ...mentionedIds(m.text),
      ...(m.type === 'im' && m.channel.name ? [m.channel.name] : []),
    ]),
  );
  return matches.map((m: any): SlackMessageWire => {
    // Matches carry no thread_ts; a reply's permalink does.
    const threadTs = /[?&]thread_ts=(\d+\.\d+)/.exec(m.permalink ?? '')?.[1] ?? null;
    return {
      ts: m.ts,
      threadTs,
      channelId: m.channel.id,
      channelName:
        m.type === 'im'
          ? (names.get(m.channel.name) ?? m.channel.name)
          : m.channel.is_mpim
            ? groupDmName(m.channel.name, conn.slackUserName)
            : `#${m.channel.name}`,
      userName: names.get(m.user) || m.username || 'Unknown',
      isSelf: m.user === conn.slackUserId,
      text: slackTextToPlain(m.text ?? '', names),
      replyCount: 0,
      fileCount: 0,
      permalink: permalink(conn, m.channel.id, m.ts, threadTs),
    };
  });
}

export async function postSlackMessage(
  conn: SlackConnection,
  channelId: string,
  text: string,
  threadTs: string | null,
): Promise<{ ts: string }> {
  const { data } = await slackCall<any>(conn.token, 'chat.postMessage', {
    channel: channelId,
    text: escapeSlack(text),
    thread_ts: threadTs ?? undefined,
  });
  lastMessageCache.drop(`${conn.id}:${channelId}`);
  return { ts: data.ts };
}
