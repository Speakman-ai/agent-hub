/**
 * Which automated sender a queued turn came from, kept on the queue row
 * (`message_queue.turn_kind`) so the turn is still recognised as automated
 * when the queue drains. Without it a drained epic manager message looks like
 * a typed user turn and may rename an auto-titled session.
 */
import { queuedDesktopTurnSource } from './desktop-runner/turn-policy.js';
import { parseDesktopSentFrom } from './desktop-runner/queued-messages.js';

export const QUEUED_TURN_KINDS = [
  'epic_manager_wake',
  'epic_manager_ruling',
  'epic_manager_message',
  'hub_relay_wake',
] as const;
export type QueuedTurnKind = (typeof QUEUED_TURN_KINDS)[number];

interface TurnKindFlags {
  _epicManagerWake?: boolean;
  _epicManagerRuling?: boolean;
  _epicManagerMessage?: boolean;
  _hubRelayWake?: boolean;
}

/** The kind to store for a turn being queued, or null for a typed turn. */
export function queuedTurnKindOf(msg: TurnKindFlags): QueuedTurnKind | null {
  if (msg._epicManagerMessage) return 'epic_manager_message';
  if (msg._epicManagerRuling) return 'epic_manager_ruling';
  if (msg._epicManagerWake) return 'epic_manager_wake';
  if (msg._hubRelayWake) return 'hub_relay_wake';
  return null;
}

/** The chat flags to restore for a stored kind; empty for unknown values. */
export function queuedTurnKindFlags(raw: string | null | undefined): TurnKindFlags {
  switch (raw) {
    case 'epic_manager_message':
      return { _epicManagerMessage: true };
    case 'epic_manager_ruling':
      return { _epicManagerRuling: true };
    case 'epic_manager_wake':
      return { _epicManagerWake: true };
    case 'hub_relay_wake':
      return { _hubRelayWake: true };
    default:
      return {};
  }
}

/** A `message_queue` row as the drain reads it. */
export interface DrainedQueueRow {
  id: string;
  agent_id: string;
  session_id: string;
  content: string;
  attachments: string | null;
  desktop_turn_source?: string | null;
  desktop_sent_from?: string | null;
  turn_kind?: string | null;
  sent_by_person?: number | null;
}

/** The chat message the queue drain sends for a row. */
export function drainedQueueChatMessage(row: DrainedQueueRow): Record<string, unknown> {
  const sentFrom = parseDesktopSentFrom(row.desktop_sent_from);
  return {
    type: 'chat',
    agentId: row.agent_id,
    sessionId: row.session_id,
    content: row.content,
    images: row.attachments ? JSON.parse(row.attachments) : undefined,
    _fromQueue: true,
    _existingMsgId: row.id,
    ...queuedDesktopTurnSource(row.desktop_turn_source),
    ...queuedTurnKindFlags(row.turn_kind),
    ...(row.sent_by_person === 1 ? { _sentByPerson: true } : {}),
    ...(sentFrom ? { _desktopSentFrom: sentFrom } : {}),
  };
}
