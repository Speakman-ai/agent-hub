/**
 * The acceptance cases of a card, or of a session without a card: what the
 * change must do, agreed before it is built. Shapes of
 * `/api/projects/:projectId/board/cards/:cardId/acceptance-cases` and
 * `/api/sessions/:sessionId/acceptance-cases`.
 */
import type { QaScreenSize } from './qaScreenSize.js';

/**
 * `none`: there is no list. `drafting`: a session is writing it. `draft`: it
 * waits for approval. `stale`: it was approved, and then a case or the card's
 * description changed. `not_needed`: someone decided there is nothing to test.
 */
export const ACCEPTANCE_CASE_STATES = [
  'none',
  'drafting',
  'draft',
  'approved',
  'stale',
  'not_needed',
] as const;
export type AcceptanceCaseState = (typeof ACCEPTANCE_CASE_STATES)[number];

/** Who approved a list or decided it is not needed: a person, or the Hub by itself. */
export const ACCEPTANCE_CASE_DECIDERS = ['user', 'auto'] as const;
export type AcceptanceCaseDecider = (typeof ACCEPTANCE_CASE_DECIDERS)[number];

/**
 * Who approves the list of a session (`acceptance_case_approval`): its owner, or
 * the Hub by itself.
 */
export const ACCEPTANCE_CASE_APPROVALS = ['person', 'auto'] as const;
export type AcceptanceCaseApproval = (typeof ACCEPTANCE_CASE_APPROVALS)[number];

/** Project setting `acceptanceCases`: whether sessions draft cases before they write code. */
export const ACCEPTANCE_CASES_MODES = ['off', 'on'] as const;
export type AcceptanceCasesMode = (typeof ACCEPTANCE_CASES_MODES)[number];

/** Stored project settings; both optional, as in projects.json. */
export interface AcceptanceCaseProjectSettings {
  acceptanceCases?: AcceptanceCasesMode | null;
  /** What new sessions start with. Existing sessions keep their own. */
  acceptanceCasesApproval?: AcceptanceCaseApproval | null;
}

/** The settings with defaults. Anything unknown reads as the default. */
export function acceptanceCaseSettings(project: AcceptanceCaseProjectSettings | null | undefined): {
  on: boolean;
  approval: AcceptanceCaseApproval;
} {
  return {
    on: project?.acceptanceCases === 'on',
    approval: project?.acceptanceCasesApproval === 'auto' ? 'auto' : 'person',
  };
}

export const ACCEPTANCE_CASE_STALE_REASONS = ['cases_edited', 'description_changed'] as const;
export type AcceptanceCaseStaleReason = (typeof ACCEPTANCE_CASE_STALE_REASONS)[number];

export const ACCEPTANCE_CASE_LIMITS = {
  cases: 50,
  title: 200,
  steps: 4000,
  expected: 4000,
  covers: 500,
  featureId: 100,
  reason: 4000,
} as const;

export interface AcceptanceCase {
  id: string;
  title: string;
  steps: string;
  expected: string;
  screenSize: QaScreenSize;
  /** Feature-map entry the case is about. */
  featureId: string | null;
  /** The acceptance criterion it proves. */
  covers: string | null;
}

export interface AcceptanceCaseDecision {
  by: AcceptanceCaseDecider;
  /** Null for `auto`, and on a Hub without accounts. */
  userId: string | null;
  userName: string | null;
  at: string;
}

export interface AcceptanceCaseList {
  state: AcceptanceCaseState;
  /** Null when the state is `none`. */
  planId: string | null;
  projectId: string;
  cardId: string | null;
  /** The session that drafted it, or whose own list it is; null when a person wrote a card's. */
  sessionId: string | null;
  /** Goes up with every change. Send it back as `expectedRevision`. 0 for `none`. */
  revision: number;
  cases: AcceptanceCase[];
  /**
   * Set only for `approved` and `not_needed`, and while a new draft of such a
   * list is written: the decision holds until that draft is there.
   */
  decision: AcceptanceCaseDecision | null;
  /** Why nothing needs testing: proposed by a `draft` without cases, decided by `not_needed`. */
  noCasesReason: string | null;
  staleReason: AcceptanceCaseStaleReason | null;
  staleAt: string | null;
  /** Why the last drafting failed, for a person to read. The next draft or edit clears it. */
  draftError: string | null;
  updatedAt: string | null;
}

/** What card and session payloads carry of a list. */
export interface AcceptanceCaseSummary {
  acceptance_case_state: AcceptanceCaseState;
  /** As `AcceptanceCaseList.decision`. */
  acceptance_case_decided_by: AcceptanceCaseDecider | null;
}

/** What a card payload adds: its session waits until a person decides about the list. */
export interface CardAcceptanceCaseSummary extends AcceptanceCaseSummary {
  acceptance_case_waiting: boolean;
}

export function acceptanceCaseSummary(
  plan:
    | { case_state: AcceptanceCaseState | null; decided_by: AcceptanceCaseDecider | null }
    | null
    | undefined,
): AcceptanceCaseSummary {
  return {
    acceptance_case_state: plan?.case_state ?? 'none',
    acceptance_case_decided_by: plan?.decided_by ?? null,
  };
}
