/**
 * Hub relay: the hub assistant passes work to project agents and reports the
 * answers back into the channel the request came from.
 *
 * Shared by the server (wake turns, forward-event decoration) and the web and
 * mobile Channels shells (compact Start button, collapsing wake turns).
 */

/** First line of every relay wake turn, so clients can tell it from a typed message. */
export const HUB_RELAY_WAKE_HEADING = '## Relay update';

/** True when a user-role message is a relay wake turn rather than something the user typed. */
export function isHubRelayWakeContent(content: unknown): boolean {
  return typeof content === 'string' && content.startsWith(HUB_RELAY_WAKE_HEADING);
}

/** Every build level a session can start at. */
export const HUB_RELAY_BUILD_MODES = ['manual', 'review', 'push', 'merge'] as const;
export type HubRelayBuildMode = (typeof HUB_RELAY_BUILD_MODES)[number];

/**
 * Build levels the relay starts with no tap: the work stays on the session's
 * branch. Push and Auto Merge leave the machine, so they keep the tap.
 */
export const HUB_RELAY_AUTO_BUILD_MODES = ['manual', 'review'] as const;

/**
 * Broadcast when a project session starts reporting to a hub channel. The
 * session is an ordinary project session; `session.relay_parent_session_id`
 * names the channel's session so the channel can show it while it works.
 */
export const HUB_RELAY_SESSION_EVENT = 'hub_relay_session';

export const HUB_RELAY_LIMITS = {
  /** Characters of a relayed session's reply quoted in the wake turn. */
  replyChars: 4_000,
  /** Characters of a follow-up message the assistant may send. */
  messageChars: 20_000,
} as const;

/**
 * Compact Start action carried on a hub channel's `session_forward` event
 * (`inlineAction`). Channels renders it as one Start button on the assistant
 * message; Full Hub ignores it and keeps the Session forward card. Tapping it
 * goes through the same dispatch path as the card
 * (`POST /api/projects/:projectId/sessions/dispatch` with the card's
 * idempotency key), so either surface starts the session once.
 */
export interface HubRelayStartAction {
  kind: 'hub_relay_start';
  /** The forward card this action starts (`forwardId` on the event). */
  forwardId: string;
  projectId: string;
  agentId: string;
  /** Short title of the session to start. */
  name: string;
  /** One line for the button's caption. */
  summary: string;
  mode: 'manual' | 'review' | 'push' | 'merge' | 'consult';
  /** Button label, e.g. "Start build". */
  label: string;
}

const MODE_LABELS: Record<HubRelayStartAction['mode'], string> = {
  manual: 'Start build',
  review: 'Start build and review',
  push: 'Start build and push',
  merge: 'Start auto merge',
  consult: 'Start consult',
};

/** The inline Start action for a forward card shown in a hub channel. */
export function hubRelayStartAction(forward: {
  forwardId: string;
  projectId: string;
  agentId: string;
  name: string;
  summary: string;
  mode: HubRelayStartAction['mode'];
}): HubRelayStartAction {
  return {
    kind: 'hub_relay_start',
    forwardId: forward.forwardId,
    projectId: forward.projectId,
    agentId: forward.agentId,
    name: forward.name,
    summary: forward.summary,
    mode: forward.mode,
    label: MODE_LABELS[forward.mode] ?? 'Start',
  };
}

/**
 * Shorten a relayed reply for the wake turn. Keeps the start (what was done)
 * and the end (where agents put their conclusion), cutting the middle.
 */
export function truncateRelayReply(
  text: string,
  max: number = HUB_RELAY_LIMITS.replyChars,
): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const marker = '\n\n[... middle of the reply cut ...]\n\n';
  const room = Math.max(0, max - marker.length);
  const head = Math.ceil(room * 0.6);
  const tail = room - head;
  return `${trimmed.slice(0, head).trimEnd()}${marker}${trimmed.slice(trimmed.length - tail).trimStart()}`;
}
