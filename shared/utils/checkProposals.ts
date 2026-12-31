/**
 * Proposed checks: the Hub saw the same kind of mistake come back and proposes a
 * check that would catch it. Shapes of `/api/projects/:projectId/check-proposals`
 * and of `/api/projects/:projectId/stats/check-proposals`.
 */

export const CHECK_PROPOSAL_TRIGGERS = [
  'qa_failure',
  'review_category',
  'chat_correction',
  'escaped_defect',
  'tool_error',
] as const;
export type CheckProposalTrigger = (typeof CHECK_PROPOSAL_TRIGGERS)[number];

export const PROPOSED_CHECK_KINDS = ['lint_rule', 'type', 'test', 'qa_case'] as const;
export type ProposedCheckKind = (typeof PROPOSED_CHECK_KINDS)[number];

/** `started`: approved, and its card is ordinary work. `shipped`: that work merged. */
export const CHECK_PROPOSAL_STATUSES = ['proposed', 'started', 'shipped', 'dismissed'] as const;
export type CheckProposalStatus = (typeof CHECK_PROPOSAL_STATUSES)[number];

/** One occurrence of the mistake. */
export interface CheckProposalEvidence {
  /** Identifies the occurrence, so that it counts once. */
  ref: string;
  /** Epoch milliseconds. */
  at: number;
  /** Redacted and cut. Can hold text of a stranger. */
  text: string;
  cardId: string | null;
  runId: string | null;
  /** Null when the caller may not read the session. */
  sessionId: string | null;
}

export interface CheckProposal {
  id: string;
  projectId: string;
  trigger: CheckProposalTrigger;
  status: CheckProposalStatus;
  checkKind: ProposedCheckKind;
  /**
   * What the model wrote. Null until the approval for someone who may not read every
   * session it comes from.
   */
  draft: { title: string; mistake: string; check: string } | null;
  /** Oldest first. */
  evidence: Array<
    Omit<CheckProposalEvidence, 'text'> & {
      /** Null when it comes from a session the caller may not read. */
      text: string | null;
      cardTitle: string | null;
      cardShortId: number | null;
      /** The agent of the session. */
      agentId: string | null;
    }
  >;
  /** The card to build it. Null when it was deleted. */
  card: { id: string; title: string; shortId: number | null } | null;
  decidedByName: string | null;
  createdAt: string;
  approvedAt: string | null;
  dismissedAt: string | null;
  shippedAt: string | null;
}

export interface CheckProposalCounts {
  made: number;
  approved: number;
  dismissed: number;
  shipped: number;
}

export interface CheckProposalStats extends CheckProposalCounts {
  byTrigger: Record<CheckProposalTrigger, CheckProposalCounts>;
}

export const CHECK_PROPOSAL_TRIGGER_LABELS: Record<CheckProposalTrigger, string> = {
  qa_failure: 'QA failed for the same thing in several runs',
  review_category: 'Review raised the same kind of finding on several cards',
  chat_correction: 'A person gave the same correction again, or asked for a rule',
  escaped_defect: 'A defect reached production',
  tool_error: 'Agents reported the same tool error in several sessions',
};

export const PROPOSED_CHECK_KIND_LABELS: Record<ProposedCheckKind, string> = {
  lint_rule: 'Lint rule',
  type: 'Type',
  test: 'Test',
  qa_case: 'QA case',
};

export function checkProposalsPath(projectId: string, id?: string, action?: string): string {
  const base = `/projects/${encodeURIComponent(projectId)}/check-proposals`;
  return id && action ? `${base}/${encodeURIComponent(id)}/${action}` : base;
}

/** What stands for the text of an occurrence the reader may not see. */
export const HIDDEN_EVIDENCE = 'From a session you cannot open.';

export const HIDDEN_PROPOSAL =
  'What it says comes from sessions you cannot open. You can read it once it is approved.';

/** "#12 Title", or null for an occurrence without a card. */
export function checkEvidenceCardName(
  evidence: Pick<CheckProposal['evidence'][number], 'cardId' | 'cardTitle' | 'cardShortId'>,
): string | null {
  if (!evidence.cardId) return null;
  if (evidence.cardTitle === null) return 'Deleted card';
  return evidence.cardShortId === null
    ? evidence.cardTitle
    : `#${evidence.cardShortId} ${evidence.cardTitle}`;
}
