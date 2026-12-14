/**
 * The assistant message a proactive check posts in the user's Everything
 * channel: one message per check, one item per offer. The message row's
 * `metadata` carries this shape so clients can render per-item actions
 * (Start / Not now / Don't message me about this again) that call
 * `POST /api/me/server-agent/offers/:id/act` with the item's `offerId`.
 */
import {
  PROACTIVE_OFFER_STATUSES,
  PROACTIVE_URGENCIES,
  type ProactiveOfferAction,
  type ProactiveOfferKind,
  type ProactiveOfferStatus,
  type ProactiveUrgency,
} from './serverAgentProactive.js';

/** `metadata.kind` of a proactive channel message. */
export const PROACTIVE_CHANNEL_MESSAGE_KIND = 'proactive_offers';

/**
 * Broadcast once per posted message (owner-only). Drives the single push
 * notification for the message; clients may ignore it, since the message
 * itself arrives as `message_added`.
 */
export const PROACTIVE_MESSAGE_EVENT = 'server_agent_proactive_message';

/** Button labels for an item in the channel message. */
export const PROACTIVE_MESSAGE_ITEM_ACTION_LABELS: Record<ProactiveOfferAction, string> = {
  accept: 'Start',
  snooze: 'Not now',
  never: "Don't message me about this again",
  never_kind: "Don't message me about anything like this",
  open: 'Open session',
};

export interface ProactiveMessageItem {
  offerId: string;
  kind: ProactiveOfferKind;
  title: string;
  reason: string;
  action: string;
  urgency: ProactiveUrgency;
  /** Live offer status; only `open` items show actions. */
  status: ProactiveOfferStatus;
  /** Offer revision this state was copied from (newer wins on the client). */
  revision: number;
  /** Background run the accepted work started (closes itself when done), once started. */
  actionSessionId: string | null;
  /** Session the item is about (from the offer target), linked from the item. */
  sessionId: string | null;
  /** Agent that owns `sessionId`, so clients can open it directly. */
  agentId: string | null;
}

export interface ProactiveMessageMetadata {
  kind: typeof PROACTIVE_CHANNEL_MESSAGE_KIND;
  /** The Everything channel id (not its session id). */
  channelId: string;
  items: ProactiveMessageItem[];
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Parse a message's `metadata` (JSON text or object); null when not a proactive message. */
export function parseProactiveMessageMetadata(raw: unknown): ProactiveMessageMetadata | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.kind !== PROACTIVE_CHANNEL_MESSAGE_KIND) return null;
  const channelId = str(obj.channelId);
  if (!channelId || !Array.isArray(obj.items)) return null;
  const items: ProactiveMessageItem[] = [];
  for (const it of obj.items) {
    if (!it || typeof it !== 'object') continue;
    const r = it as Record<string, unknown>;
    const offerId = str(r.offerId);
    const status = str(r.status);
    if (!offerId || !status || !(PROACTIVE_OFFER_STATUSES as readonly string[]).includes(status)) {
      continue;
    }
    const urgency = str(r.urgency);
    items.push({
      offerId,
      kind: (str(r.kind) ?? 'stale_card') as ProactiveOfferKind,
      title: str(r.title) ?? '',
      reason: str(r.reason) ?? '',
      action: str(r.action) ?? '',
      urgency:
        urgency && (PROACTIVE_URGENCIES as readonly string[]).includes(urgency)
          ? (urgency as ProactiveUrgency)
          : 'normal',
      status: status as ProactiveOfferStatus,
      revision: typeof r.revision === 'number' ? r.revision : 0,
      actionSessionId: str(r.actionSessionId),
      sessionId: str(r.sessionId),
      agentId: str(r.agentId),
    });
  }
  return { kind: PROACTIVE_CHANNEL_MESSAGE_KIND, channelId, items };
}
