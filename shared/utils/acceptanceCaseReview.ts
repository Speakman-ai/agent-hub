/**
 * What the screens that review acceptance cases share: labels, which actions a
 * state offers, and the edits of a list. The server takes the whole list for
 * every edit, so each edit here returns one.
 */
import type {
  AcceptanceCase,
  AcceptanceCaseApproval,
  AcceptanceCaseList,
  AcceptanceCaseState,
} from './acceptanceCases.js';
import type { QaScreenSize } from './qaScreenSize.js';
import { isGuidedSetupSession } from './setupSessions.js';

/** `draftError` says why the last drafting failed; a Hub that does not draft leaves it out. */
export type ReviewedCaseList = Omit<AcceptanceCaseList, 'draftError'> &
  Partial<Pick<AcceptanceCaseList, 'draftError'>>;

/** Whose list a screen shows. A session linked to a card shares the card's. */
export type AcceptanceCaseSource = { projectId: string; cardId: string } | { sessionId: string };

export function acceptanceCasesPath(source: AcceptanceCaseSource): string {
  return 'sessionId' in source
    ? `/sessions/${encodeURIComponent(source.sessionId)}/acceptance-cases`
    : `/projects/${encodeURIComponent(source.projectId)}/board/cards/${encodeURIComponent(source.cardId)}/acceptance-cases`;
}

export interface AcceptanceCaseFields {
  title: string;
  steps: string;
  expected: string;
  screenSize: QaScreenSize;
  featureId: string | null;
}

/** A case as `PUT` takes it. `covers` is left out, which keeps what is stored. */
export type AcceptanceCaseEdit = AcceptanceCaseFields & { id?: string };

export const EMPTY_CASE_FIELDS: AcceptanceCaseFields = {
  title: '',
  steps: '',
  expected: '',
  screenSize: 'desktop',
  featureId: null,
};

export function acceptanceCaseFields(c: AcceptanceCase): AcceptanceCaseFields {
  const { title, steps, expected, screenSize, featureId } = c;
  return { title, steps, expected, screenSize, featureId };
}

const toEdit = (c: AcceptanceCase): AcceptanceCaseEdit => ({
  id: c.id,
  ...acceptanceCaseFields(c),
});

/** The list with `fields` as the case `id`, or as a new last case when it is null or gone. */
export function withSavedCase(
  cases: readonly AcceptanceCase[],
  id: string | null,
  fields: AcceptanceCaseFields,
): AcceptanceCaseEdit[] {
  const clean: AcceptanceCaseFields = {
    title: fields.title.trim(),
    steps: fields.steps.trim(),
    expected: fields.expected.trim(),
    screenSize: fields.screenSize,
    featureId: fields.featureId?.trim() || null,
  };
  if (!cases.some((c) => c.id === id)) return [...cases.map(toEdit), clean];
  return cases.map((c) => (c.id === id ? { id: c.id, ...clean } : toEdit(c)));
}

export function withoutCase(cases: readonly AcceptanceCase[], id: string): AcceptanceCaseEdit[] {
  return cases.filter((c) => c.id !== id).map(toEdit);
}

/** The list with the case one place up (-1) or down (1). */
export function withMovedCase(
  cases: readonly AcceptanceCase[],
  id: string,
  by: -1 | 1,
): AcceptanceCaseEdit[] {
  const edits = cases.map(toEdit);
  const from = cases.findIndex((c) => c.id === id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= edits.length) return edits;
  [edits[from], edits[to]] = [edits[to], edits[from]];
  return edits;
}

export function caseFieldsComplete(fields: AcceptanceCaseFields): boolean {
  return Boolean(fields.title.trim() && fields.steps.trim() && fields.expected.trim());
}

const STATE_LABELS: Record<AcceptanceCaseState, string> = {
  none: 'None yet',
  drafting: 'Drafting',
  draft: 'Waiting for approval',
  approved: 'Approved',
  stale: 'Needs a new approval',
  not_needed: 'Not needed',
};

export function acceptanceCaseStateLabel(
  list: Pick<AcceptanceCaseList, 'state' | 'decision'>,
): string {
  const auto = list.decision?.by === 'auto';
  if (list.state === 'approved' && auto) return 'Auto-approved';
  return STATE_LABELS[list.state];
}

/** Who decided, for `approved` and `not_needed`; null in every other state. */
export function acceptanceCaseDecisionText(
  list: Pick<AcceptanceCaseList, 'state' | 'decision'>,
): string | null {
  const { decision, state } = list;
  if (!decision) return null;
  const what = state === 'not_needed' ? 'Marked as not needed' : 'Approved';
  if (decision.by === 'auto') return `${what} automatically`;
  return decision.userName ? `${what} by ${decision.userName}` : what;
}

export function acceptanceCaseStaleText(
  list: Pick<AcceptanceCaseList, 'state' | 'staleReason'>,
): string | null {
  if (list.state !== 'stale') return null;
  return list.staleReason === 'description_changed'
    ? "The card's description changed after these cases were decided. Check them and approve again."
    : 'The cases were edited after they were approved. Approve them again.';
}

/**
 * The badge of a board card; null for the states that need none. `waiting`: its
 * session does not go on until a person decides about the list.
 */
export function acceptanceCaseBadge(
  state: unknown,
  waiting = false,
): { label: string; title: string; tone: 'draft' | 'approved' | 'stale' | 'waiting' } | null {
  if (waiting) {
    return {
      label: 'Waiting for you: cases',
      title: 'The session waits until a person approves the acceptance cases',
      tone: 'waiting',
    };
  }
  switch (state) {
    case 'draft':
      return { label: 'Cases: draft', title: 'Acceptance cases wait for approval', tone: 'draft' };
    case 'approved':
      return {
        label: 'Cases: approved',
        title: 'Acceptance cases are approved',
        tone: 'approved',
      };
    case 'stale':
      return {
        label: 'Cases: stale',
        title: 'Acceptance cases need a new approval',
        tone: 'stale',
      };
    default:
      return null;
  }
}

/** Copy of the project settings, next to Finalize QA on web and mobile. */
export const ACCEPTANCE_CASES_SETTING = {
  label: 'Acceptance cases before the build',
  hint: 'A session writes down how to check the change and has that approved before it writes code.',
};
export const ACCEPTANCE_CASES_APPROVAL_SETTING = {
  label: 'New sessions start with',
  hint: 'With Approve myself a session waits for its owner. With Auto approve it builds straight away. Sessions that exist keep their choice.',
};

export const CASE_APPROVAL_LABELS: Record<AcceptanceCaseApproval, string> = {
  person: 'Approve myself',
  auto: 'Auto approve',
};

const NO_CODE_AGENT_ROLES: ReadonlySet<string> = new Set(['qa', 'reviewer', 'docs', 'outreach']);

/** Anything unknown needs a person. */
export function caseApprovalOf(value: unknown): AcceptanceCaseApproval {
  return value === 'auto' ? 'auto' : 'person';
}

/**
 * Whether the session writes code and so has cases to approve. The toggle in the
 * clients and the gate on the server (`server/session-case-approval.ts`) both ask
 * this. `context` is what the session itself does not say.
 */
export function sessionHasCaseApproval(
  session:
    | {
        name?: string | null;
        session_mode?: string | null;
        ask_mode?: number | boolean | null;
        hidden?: number | boolean | null;
        sidebar_parent_id?: string | null;
      }
    | null
    | undefined,
  context: { agentRole?: string | null; workflowProject?: boolean } = {},
): boolean {
  if (!session || Number(session.ask_mode ?? 0) !== 0) return false;
  if (context.workflowProject || Number(session.hidden ?? 0) !== 0) return false;
  if (session.sidebar_parent_id || isGuidedSetupSession(session)) return false;
  const role = (context.agentRole ?? '').trim().toLowerCase();
  if (NO_CODE_AGENT_ROLES.has(role)) return false;
  const mode = session.session_mode ?? 'chat';
  return mode === 'chat' || mode === 'no-guardrails';
}
