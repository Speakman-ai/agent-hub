/**
 * Proactive findings as messages: every check that creates offers posts ONE
 * assistant message in the user's Everything channel, a lead line plus one
 * bullet per offer. The message metadata (`ProactiveMessageMetadata`) lists
 * each offer id with its live state, so clients render per-item actions, and
 * every later offer change (accept, snooze, never, expiry, reopen) rewrites
 * that item's state and is broadcast to the owner.
 *
 * Offers stay the source of truth (`server_agent_offers`); the message is a
 * view of them, linked by `server_agent_offers.message_id`.
 */
import { randomUUID } from 'crypto';
import { getDb } from '../db.js';
import { ensureMainHubChannel } from '../hub-assistant.js';
import {
  PROACTIVE_CHANNEL_MESSAGE_KIND,
  PROACTIVE_MESSAGE_EVENT,
  parseProactiveMessageMetadata,
  type ProactiveMessageItem,
  type ProactiveMessageMetadata,
} from '../../shared/utils/proactiveChannelMessage.js';
import type { AppConfig, BroadcastFn, MessageRow, Stmts } from '../types.js';
import { linkOffersToMessage, offerMessageId, type StoredOffer } from './offers-store.js';

export interface ChannelDeliveryDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  config?: AppConfig;
  /** Swappable for tests. */
  ensureMainChannel?: typeof ensureMainHubChannel;
}

export interface ProactiveDelivery {
  channelId: string;
  sessionId: string;
  messageId: string;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function greeting(now: Date, timeZone: string): string {
  let hour = now.getUTCHours();
  try {
    hour = Number(
      new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now),
    );
  } catch {
    /* unknown zone: UTC */
  }
  if (hour >= 5 && hour < 12) return 'Good morning.';
  if (hour >= 12 && hour < 18) return 'Good afternoon.';
  return 'Good evening.';
}

/** Markdown body: a lead line, then title, why, and what starting it does. */
export function buildProactiveMessageContent(
  offers: readonly Pick<StoredOffer, 'title' | 'reason' | 'action'>[],
  now: Date,
  timeZone = 'UTC',
): string {
  const lead =
    offers.length === 1
      ? `${greeting(now, timeZone)} One thing came up that I can take care of:`
      : `${greeting(now, timeZone)} ${offers.length} things came up that I can take care of:`;
  const bullets = offers.map((o) => {
    const lines = [`- **${oneLine(o.title)}**`];
    const reason = oneLine(o.reason);
    const action = oneLine(o.action);
    if (reason) lines.push(`  Why: ${reason}`);
    if (action) lines.push(`  If you start it: ${action}`);
    return lines.join('\n');
  });
  return [lead, '', ...bullets].join('\n');
}

/** The agent that owns `sessionId`, so a client can open the session from the item. */
function sessionAgentId(sessionId: string | undefined): string | null {
  if (!sessionId) return null;
  try {
    const row = getDb().prepare('SELECT agent_id FROM sessions WHERE id = ?').get(sessionId) as
      | { agent_id: string | null }
      | undefined;
    return row?.agent_id ?? null;
  } catch {
    return null;
  }
}

function itemFor(offer: StoredOffer): ProactiveMessageItem {
  const sessionId = offer.target.sessionId ?? null;
  return {
    offerId: offer.id,
    kind: offer.kind,
    title: offer.title,
    reason: offer.reason,
    action: offer.action,
    urgency: offer.urgency,
    status: offer.status,
    revision: offer.revision,
    actionSessionId: offer.actionSessionId,
    sessionId,
    agentId: sessionId ? sessionAgentId(sessionId) : null,
  };
}

function safeBroadcast(broadcast: BroadcastFn, data: Record<string, unknown>): void {
  try {
    broadcast(data);
  } catch {
    /* best-effort live update */
  }
}

/**
 * Post one message listing `offers` in the owner's Everything channel, link
 * the offers to it and broadcast it. `push` asks the notification fanout for
 * one push for the whole message. Nothing is posted for an empty list.
 */
export function deliverProactiveOffers(
  userId: string,
  offers: readonly StoredOffer[],
  deps: ChannelDeliveryDeps,
  opts: { push: boolean; now: Date; timeZone?: string },
): ProactiveDelivery | null {
  if (offers.length === 0) return null;
  // Message and link commit together: a failure leaves no orphan message and
  // the offers still marked pending, so the next delivery retries them once.
  const { channel, session, metadata, messageId } = getDb().transaction(() => {
    // Resolved at post time: Everything may have been rebound to a new session.
    const main = (deps.ensureMainChannel ?? ensureMainHubChannel)({
      stmts: deps.stmts,
      userId,
      config: deps.config,
    });
    const meta: ProactiveMessageMetadata = {
      kind: PROACTIVE_CHANNEL_MESSAGE_KIND,
      channelId: main.channel.id,
      items: offers.map(itemFor),
    };
    const id = randomUUID();
    deps.stmts.addMessage.run(
      id,
      main.session.id,
      'assistant',
      buildProactiveMessageContent(offers, opts.now, opts.timeZone),
      null,
      null,
      null,
      JSON.stringify(meta),
      null,
      null,
      null,
    );
    linkOffersToMessage(
      userId,
      offers.map((o) => o.id),
      id,
    );
    return { channel: main.channel, session: main.session, metadata: meta, messageId: id };
  })();
  const message = deps.stmts.getMessageById.get(messageId) as MessageRow | undefined;
  // The message travels only on this owner-only event (broadcast-filter's
  // inbox rule). A generic `message_added` would fall back to project
  // visibility for the hub session and reach other users.
  safeBroadcast(deps.broadcast, {
    type: PROACTIVE_MESSAGE_EVENT,
    action: 'created',
    ownerUserId: userId,
    channelId: channel.id,
    sessionId: session.id,
    messageId,
    metadata,
    message: message ?? null,
    push: opts.push,
  });
  return { channelId: channel.id, sessionId: session.id, messageId };
}

/**
 * Copy an offer's current state into its item on the channel message and
 * broadcast the updated message to the owner. No-op for offers that were
 * never posted (raised before channel delivery, or the message is gone).
 */
export function syncOfferMessageItem(offer: StoredOffer, broadcast: BroadcastFn): boolean {
  const messageId = offerMessageId(offer.userId, offer.id);
  if (!messageId) return false;
  const db = getDb();
  const updated = db.transaction((): MessageRow | null => {
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as
      | MessageRow
      | undefined;
    const meta = row ? parseProactiveMessageMetadata(row.metadata) : null;
    if (!row || !meta) return null;
    const idx = meta.items.findIndex((it) => it.offerId === offer.id);
    if (idx < 0 || meta.items[idx].revision > offer.revision) return null;
    meta.items[idx] = itemFor(offer);
    const json = JSON.stringify(meta);
    db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(json, messageId);
    return { ...row, metadata: json };
  })();
  if (!updated) return false;
  const meta = parseProactiveMessageMetadata(updated.metadata)!;
  safeBroadcast(broadcast, {
    type: PROACTIVE_MESSAGE_EVENT,
    action: 'updated',
    ownerUserId: offer.userId,
    channelId: meta.channelId,
    sessionId: updated.session_id,
    messageId,
    offerId: offer.id,
    metadata: meta,
    message: updated,
    push: false,
  });
  return true;
}
