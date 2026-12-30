/**
 * Production signals: a problem the Hub noticed (a log error group, a bug
 * report, a firing infra alert) that becomes a card and, when the project allows
 * it, a session. The project setting `signals` and the shapes of
 * `/api/projects/:projectId/signals`, for the server and every client.
 */
import {
  FINALIZE_AUTOMATION_LABELS,
  isFinalizeAutomationLevel,
  type FinalizeAutomationLevel,
} from './sessionLabels.js';

export const SIGNAL_SOURCES = ['log_issue', 'bug_report', 'infra_alert'] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

export const SIGNAL_SOURCE_LABELS: Record<SignalSource, string> = {
  log_issue: 'Log issue',
  bug_report: 'Bug report',
  infra_alert: 'Infra alert',
};

/** The key of each source in the project setting. */
export const SIGNAL_SETTING_KEYS = {
  log_issue: 'logIssues',
  bug_report: 'bugReports',
  infra_alert: 'infraAlerts',
} as const satisfies Record<SignalSource, string>;
export type SignalSettingKey = (typeof SIGNAL_SETTING_KEYS)[SignalSource];

export interface SignalSourceSettings {
  /** The Hub files a card for each new problem. */
  fileCards: boolean;
  /** Filing a card also starts a session on it. Needs `fileCards` and a session owner. */
  autoCreateSessions: boolean;
  /** The Finalize automation level of those sessions. */
  buildLevel: FinalizeAutomationLevel;
}

export interface SignalSettings {
  sources: Record<SignalSettingKey, SignalSourceSettings>;
  /** The project user who owns the sessions the Hub starts. */
  sessionOwnerUserId: string | null;
  /** Most cards filed per UTC day, all sources together. */
  cardsPerDay: number;
  /** Most sessions started from signals that work at once, all sources together. */
  maxSessions: number;
  /** Filed cards are grouped in this epic. */
  epicId: string | null;
}

export const SIGNAL_LIMITS = {
  cardsPerDay: { min: 1, max: 200, default: 20 },
  maxSessions: { min: 1, max: 20, default: 2 },
} as const;

/** The session owner on a Hub without accounts, where there is nobody to name. */
export const SIGNAL_LOCAL_OWNER_ID = 'local';

/** Labels of `buildLevel`: Build, Build and Review, Build and Push, Auto Merge. */
export const SIGNAL_BUILD_LEVEL_LABELS = FINALIZE_AUTOMATION_LABELS;

const whole = (value: unknown, limit: { min: number; max: number; default: number }): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= limit.min && value <= limit.max
    ? value
    : limit.default;

const idOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

function sourceSettings(stored: Partial<SignalSourceSettings> | undefined): SignalSourceSettings {
  const fileCards = stored?.fileCards === true;
  return {
    fileCards,
    autoCreateSessions: fileCards && stored?.autoCreateSessions === true,
    buildLevel: isFinalizeAutomationLevel(stored?.buildLevel) ? stored.buildLevel : 'manual',
  };
}

/** The stored setting with defaults. Anything unknown reads as the default. */
export function signalSettings(
  project: { signals?: SignalSettings | null } | null | undefined,
): SignalSettings {
  const stored = project?.signals as Partial<SignalSettings> | null | undefined;
  return {
    sources: {
      logIssues: sourceSettings(stored?.sources?.logIssues),
      bugReports: sourceSettings(stored?.sources?.bugReports),
      infraAlerts: sourceSettings(stored?.sources?.infraAlerts),
    },
    sessionOwnerUserId: idOrNull(stored?.sessionOwnerUserId),
    cardsPerDay: whole(stored?.cardsPerDay, SIGNAL_LIMITS.cardsPerDay),
    maxSessions: whole(stored?.maxSessions, SIGNAL_LIMITS.maxSessions),
    epicId: idOrNull(stored?.epicId),
  };
}

/**
 * Why a signal has no card or its card no session.
 *
 * No card was filed: `daily_limit`, `card_cancelled` (a person cancelled or
 * deleted the last card less than a day ago).
 * The card is filed and its session waits: `missing_owner`, `session_limit`,
 * `project_paused`, `automatic_work` (another limit of a self-running project),
 * `start_failed`.
 */
export const SIGNAL_HELD_REASONS = [
  'daily_limit',
  'card_cancelled',
  'missing_owner',
  'session_limit',
  'project_paused',
  'automatic_work',
  'start_failed',
] as const;
export type SignalHeldReason = (typeof SIGNAL_HELD_REASONS)[number];

export const SIGNAL_HELD_LABELS: Record<SignalHeldReason, string> = {
  daily_limit: 'Not filed: the daily card limit is reached',
  card_cancelled: 'Not filed again: the last card was cancelled less than a day ago',
  missing_owner: 'No session: the session owner is not a member of this project',
  session_limit: 'Waiting for a running signal session to finish',
  project_paused: 'No session: automatic work is paused in this project',
  automatic_work: 'No session: a limit holds automatic work in this project',
  start_failed: 'The session could not be started',
};

/** Null: the signal has no card. `open` is every column that is not done or cancelled. */
export type SignalCardState = 'open' | 'done' | 'cancelled' | null;

/** One row of `GET /api/projects/:projectId/signals`. Times are ISO strings. */
export interface SignalListItem {
  id: string;
  source: SignalSource;
  sourceId: string;
  title: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** Set once the source said the problem is over; a recurrence clears it. */
  resolvedAt: string | null;
  cardId: string | null;
  cardTitle: string | null;
  cardShortId: number | null;
  cardColumn: string | null;
  cardState: SignalCardState;
  /** The card of the same signal before this one. */
  previousCardId: string | null;
  /** The session that works on the card, also one a person started. */
  sessionId: string | null;
  heldReason: SignalHeldReason | null;
  /** More about `heldReason`, such as the error of a failed start. */
  heldDetail: string | null;
}

export interface SignalList {
  signals: SignalListItem[];
  nextCursor: string | null;
  total: number;
}

/** `GET /api/projects/:projectId/signals/owners`. */
export interface SignalOwnerList {
  /** Who may own sessions started from signals. */
  owners: Array<{ userId: string; name: string }>;
  /** The stored owner; `available` is false once they can no longer open the project. */
  current: { userId: string; name: string | null; available: boolean } | null;
  /** Whether this caller may choose the owner. */
  canChange: boolean;
}

/** The source of a card the Hub filed from a signal; null for every other card. */
export function signalSourceOfCard(
  sourceType: string | null | undefined,
  meta: Record<string, unknown> | null,
): SignalSource | null {
  if (sourceType !== 'signal') return null;
  return SIGNAL_SOURCES.find((source) => source === meta?.source) ?? null;
}

/** The source named by a board card's `signal_source`; null when there is none. */
export const signalSourceOf = (value: unknown): SignalSource | null =>
  SIGNAL_SOURCES.find((source) => source === value) ?? null;
