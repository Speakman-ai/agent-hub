/**
 * Escaped defects: a production problem, a rollback or a revert, linked to the
 * merged card that probably caused it. Shapes of
 * `/api/projects/:projectId/escaped-defects` and of the card routes under
 * `/board/cards/:cardId/escaped-defects`.
 */

export const ESCAPED_DEFECT_KINDS = ['signal_card', 'rollback', 'revert'] as const;
export type EscapedDefectKind = (typeof ESCAPED_DEFECT_KINDS)[number];

/** Best first. */
export const ESCAPED_DEFECT_CONFIDENCES = ['certain', 'high', 'medium', 'low'] as const;
export type EscapedDefectConfidence = (typeof ESCAPED_DEFECT_CONFIDENCES)[number];

export const ESCAPED_DEFECT_MATCHES = [
  'revert',
  'rollback',
  'release_path',
  'release_feature',
  'release',
  'path',
  'feature',
  'person',
] as const;
export type EscapedDefectMatch = (typeof ESCAPED_DEFECT_MATCHES)[number];

export const ESCAPED_DEFECT_STATES = ['unconfirmed', 'confirmed', 'removed'] as const;
export type EscapedDefectState = (typeof ESCAPED_DEFECT_STATES)[number];

export interface EscapedDefectLink {
  id: string;
  projectId: string;
  defect: {
    kind: EscapedDefectKind;
    /** The signal, the rollback deployment, or the revert commit. */
    id: string;
    /** Can hold text of a stranger. */
    title: string;
    firstSeenAt: string;
    /** The card that stands for the defect. A rollback a person started has none. */
    cardId: string | null;
    cardTitle: string | null;
    cardShortId: number | null;
  };
  cause: {
    cardId: string;
    /** Null when the card was deleted. */
    cardTitle: string | null;
    cardShortId: number | null;
    prUrl: string | null;
    finalizeRunId: string | null;
    /** Who built the card. */
    sessionId: string | null;
    agentId: string | null;
    /** Null when a person named a card whose merge the Hub did not see. */
    mergedAt: string | null;
  };
  matchedBy: EscapedDefectMatch;
  confidence: EscapedDefectConfidence;
  state: EscapedDefectState;
  decidedByName: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface EscapedDefectPage {
  links: EscapedDefectLink[];
  nextCursor: string | null;
}

/** The links of one card, removed ones included. */
export interface CardEscapedDefects {
  /** The card stands for a defect; these cards may have caused it. */
  suspectedCauses: EscapedDefectLink[];
  /** The card was merged and these defects were traced to it. */
  escapedDefects: EscapedDefectLink[];
  /**
   * The acceptance case proposed for the defect of this card, while it waits for a
   * person because the card's list was already decided.
   */
  proposedCase: ProposedDefectCase | null;
}

export interface ProposedDefectCase {
  /** The link it was made for. */
  linkId: string;
  title: string;
  steps: string;
  expected: string;
}

/** Whether a link counts at `min`. One a person confirmed always does. */
export function meetsConfidence(
  link: Pick<EscapedDefectLink, 'confidence' | 'state'>,
  min: EscapedDefectConfidence,
): boolean {
  if (link.state === 'confirmed') return true;
  const rank = ESCAPED_DEFECT_CONFIDENCES;
  return rank.indexOf(link.confidence) <= rank.indexOf(min);
}

export const ESCAPED_DEFECT_CONFIDENCE_LABELS: Record<EscapedDefectConfidence, string> = {
  certain: 'Certain',
  high: 'High confidence',
  medium: 'Medium confidence',
  low: 'Low confidence',
};

export const ESCAPED_DEFECT_MATCH_LABELS: Record<EscapedDefectMatch, string> = {
  revert: 'its pull request was reverted',
  rollback: 'the release it was in was rolled back',
  release_path: 'it was in the release and changed the same file',
  release_feature: 'it was in the release and changed the same feature',
  release: 'it was in the release that had the problem',
  path: 'it changed the same file',
  feature: 'it changed the same feature',
  person: 'chosen by a person',
};

export const ESCAPED_DEFECT_KIND_LABELS: Record<EscapedDefectKind, string> = {
  signal_card: 'Production signal',
  rollback: 'Rollback',
  revert: 'Revert',
};

export const PROPOSED_CASE_NOTE =
  'The cases of this card were already decided. Once added, the list needs your approval again.';

export function escapedDefectsPath(projectId: string, cardId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/board/cards/${encodeURIComponent(cardId)}/escaped-defects`;
}

/** "#12 Title", or what is left when the card is gone. */
export function escapedDefectCardName(card: {
  cardTitle: string | null;
  cardShortId: number | null;
}): string {
  if (card.cardTitle === null) return 'Deleted card';
  return card.cardShortId === null ? card.cardTitle : `#${card.cardShortId} ${card.cardTitle}`;
}

/** The line under a link: how sure, how matched, and what a person decided. */
export function escapedDefectReason(link: EscapedDefectLink): string {
  const by = link.decidedByName ? ` by ${link.decidedByName}` : '';
  const why = `${ESCAPED_DEFECT_CONFIDENCE_LABELS[link.confidence]}: ${ESCAPED_DEFECT_MATCH_LABELS[link.matchedBy]}`;
  if (link.state === 'confirmed') return `${why}. Confirmed${by}.`;
  return link.state === 'removed' ? `${why}. Removed${by}.` : `${why}.`;
}
