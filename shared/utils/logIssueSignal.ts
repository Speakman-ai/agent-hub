/** The production signal of a log issue, as the Logs page shows it. */
import { SIGNAL_HELD_LABELS, type SignalListItem } from './signals.js';

/**
 * An issue spikes when it has at least `threshold` errors in the last
 * `LOG_SPIKE_WINDOW_MINUTES` minutes and `LOG_SPIKE_FACTOR` times as many as it
 * usually has in that time. The threshold is a project setting.
 */
export const LOG_SPIKE_THRESHOLD = { min: 1, max: 100_000, default: 20 } as const;
export const LOG_SPIKE_WINDOW_MINUTES = 10;
export const LOG_SPIKE_FACTOR = 5;

export type LogIssueSignalCard = Pick<
  SignalListItem,
  | 'cardId'
  | 'cardTitle'
  | 'cardShortId'
  | 'cardColumn'
  | 'cardState'
  | 'sessionId'
  | 'heldReason'
  | 'heldDetail'
>;

/** Most ids in the `ids` filter of the issue list, which keeps its URL under 4 KB. */
export const MAX_ISSUE_IDS_QUERY = 100;

/** How `POST .../logs/issues/:issueId/fix` answered. */
export const LOG_ISSUE_FIX_OUTCOMES = [
  'created',
  'reopened',
  'signal_card_session_opened',
  'signal_card_session_started',
] as const;
export type LogIssueFixOutcome = (typeof LOG_ISSUE_FIX_OUTCOMES)[number];

export const LOG_ISSUE_FIX_MESSAGES: Record<LogIssueFixOutcome, string> = {
  created: 'Fix started',
  reopened: 'Fix workflow reopened',
  signal_card_session_opened: "Opened the session of this issue's card",
  signal_card_session_started: "Fix started on this issue's card",
};

export interface WithSignalCard {
  signalCard?: LogIssueSignalCard | null;
  fixSessionId?: string | null;
}

/** The card by its number and column, or null when the issue has no card. */
export function signalCardLabel(issue: WithSignalCard): string | null {
  const card = issue.signalCard;
  if (!card?.cardId) return null;
  const name = card.cardShortId === null ? card.cardId.slice(0, 8) : `#${card.cardShortId}`;
  return `Card ${name}${card.cardColumn ? ` · ${card.cardColumn}` : ''}`;
}

/** Why the issue has no card, or its card no session. */
export function signalHeldText(issue: WithSignalCard): string | null {
  const reason = issue.signalCard?.heldReason;
  return reason ? SIGNAL_HELD_LABELS[reason] : null;
}

/** The session Fix opens: that of the open signal card, else of the last Fix. */
export function fixSessionOf(issue: WithSignalCard): string | null {
  const card = issue.signalCard;
  return (card?.cardState === 'open' ? card.sessionId : null) ?? issue.fixSessionId ?? null;
}

/** The issues with the signal cards of a newer page of the same list. */
export function withSignalCards<T extends WithSignalCard & { id: string }>(
  issues: T[],
  fresh: ReadonlyArray<WithSignalCard & { id: string }>,
): T[] {
  const cards = new Map(fresh.map((issue) => [issue.id, issue.signalCard ?? null]));
  return issues.map((issue) =>
    cards.has(issue.id) ? { ...issue, signalCard: cards.get(issue.id) ?? null } : issue,
  );
}

/** The threshold a person typed, or null when it is not a whole number in range. */
export function parseSpikeThreshold(text: string): number | null {
  const value = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return value >= LOG_SPIKE_THRESHOLD.min && value <= LOG_SPIKE_THRESHOLD.max ? value : null;
}
