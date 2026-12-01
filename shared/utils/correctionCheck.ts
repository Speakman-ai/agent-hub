/** Window event a "Turn into a check" action fires once its session exists. */
export const CORRECTION_CHECK_STARTED_EVENT = 'agenthub:correction-check-started';

/** Window event that opens a session by id (example sessions on a check suggestion). */
export const OPEN_SESSION_EVENT = 'agenthub:open-session';

export type CorrectionCheckSourceType = 'message' | 'finding';

export interface CorrectionCheckStartedDetail {
  sessionId: string;
  agentId: string;
  projectId: string;
}

export const TURN_INTO_CHECK_LABEL = 'Turn into a check';

/** True when a chat message can be offered the action: a sent user message with text. */
export function canTurnMessageIntoCheck(message: {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  queued?: unknown;
  interrupted?: unknown;
}): boolean {
  if (message.role !== 'user' || message.queued || message.interrupted) return false;
  if (typeof message.id !== 'string' || !message.id || message.id.startsWith('temp-')) return false;
  return typeof message.content === 'string' && message.content.trim().length > 0;
}

/** Sessions a finding pattern must recur in before Finalize suggests a check. */
export const DEFAULT_FINDING_CHECK_THRESHOLD = 3;
export const MIN_FINDING_CHECK_THRESHOLD = 2;
export const MAX_FINDING_CHECK_THRESHOLD = 50;
/** Example sessions listed with a suggestion. */
export const MAX_FINDING_CHECK_EXAMPLES = 5;

export interface FindingCheckSuggestionExample {
  sessionId: string;
  /** Null when the caller cannot read that session. */
  name: string | null;
  agentId: string | null;
  lastRaisedAt: number;
}

export interface FindingCheckSuggestion {
  findingKey: string;
  filePath: string;
  category: string;
  sessionCount: number;
  lastRaisedAt: number;
  /**
   * Most recent finding with a reviewer thread, from a session the caller can
   * read: the "Turn into a check" source. Null when none is readable.
   */
  sourceFindingId: string | null;
  sourceBody: string | null;
  examples: FindingCheckSuggestionExample[];
  /** Run-scoped lists only: the latest round of that run that raised the pattern. */
  latestRoundInRun?: number | null;
}

/** Clamp a user-entered threshold to the allowed range; null when not a number. */
export function normalizeFindingCheckThreshold(raw: unknown): number | null {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.min(
    MAX_FINDING_CHECK_THRESHOLD,
    Math.max(MIN_FINDING_CHECK_THRESHOLD, Math.round(n)),
  );
}

/** "Raised in 4 sessions": the suggestion's headline. */
export function findingCheckSuggestionHeadline(
  s: Pick<FindingCheckSuggestion, 'sessionCount' | 'category'>,
): string {
  const kind = s.category && s.category !== 'uncategorized' ? `${s.category} finding` : 'finding';
  return `This ${kind} came up in ${s.sessionCount} sessions. A check would catch it before review.`;
}
