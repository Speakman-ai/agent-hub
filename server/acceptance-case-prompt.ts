/**
 * The approved acceptance cases in a session's prompt, as its definition of done.
 *
 * Read again on every turn, so every way a session starts, and every fix turn,
 * gets the cases as they are now. A list that is not approved at the moment is
 * never quoted; the prompt says that it is being revised instead.
 *
 * The section sits between markers. Codex and Muse get the Hub prompt only on
 * their first turn, so a later turn carries the section again when it changed.
 */
import type { AcceptanceCase, AcceptanceCaseList } from '../shared/utils/acceptanceCases.js';
import { sessionHasCaseApproval } from '../shared/utils/acceptanceCaseReview.js';
import { qaCaseScreenLabel } from '../shared/utils/qaScreenSize.js';
import {
  acceptanceCaseTargetForSession,
  approvedAcceptanceCases,
  getAcceptanceCases,
} from './card-acceptance-cases.js';
import { dataBlock, fit } from './finalize/qa-plan-seed.js';
import type { SessionRow } from './types.js';

const START = '<!-- agent-hub:acceptance-cases -->';
const END = '<!-- /agent-hub:acceptance-cases -->';
const FIELD_CHARS = 1_000;
/** The prompt is one argv string on some engines. Cases beyond this are only named. */
const CASES_CHARS = 16_000;
const READ_ALL =
  '`ah-api.sh GET "/api/sessions/$AGENT_HUB_SESSION_ID/acceptance-cases"` prints every case in full.';

const clip = (text: string) => {
  const t = text.trim();
  return t.length > FIELD_CHARS ? `${t.slice(0, FIELD_CHARS)}... (cut)` : t;
};

function caseText(c: AcceptanceCase, number: number): string {
  const screen = qaCaseScreenLabel(c.screenSize);
  return [
    `Case ${number}: ${c.title.replace(/\s+/g, ' ').trim()}`,
    ...(c.featureId ? [`Feature: ${c.featureId}`] : []),
    ...(screen ? [`Screen: ${screen}`] : []),
    'Steps:',
    clip(c.steps),
    'Expected:',
    clip(c.expected),
  ].join('\n');
}

const section = (lines: string[]) =>
  // A case text must not end the section early.
  `${START}\n${lines.join('\n').replaceAll(START, '').replaceAll(END, '')}\n${END}`;

export function buildApprovedCasesSection(
  list: Pick<AcceptanceCaseList, 'cases' | 'decision'>,
): string {
  const texts = list.cases.map((c, i) => caseText(c, i + 1));
  const { kept } = fit(texts, CASES_CHARS);
  const rest = list.cases
    .slice(kept.length)
    .map((c, i) => `Case ${kept.length + i + 1}: ${c.title.replace(/\s+/g, ' ').trim()}`);
  const cut = rest.length > 0 || kept.some((t) => t.includes('... (cut)'));
  const by = list.decision?.by === 'auto' ? 'automatically by Agent Hub' : 'by a person';
  return section([
    '## Acceptance cases: the definition of done',
    '',
    `These cases were approved ${by} before the build. The work is done when every one of them holds in the running app. When Finalize QA is on, it runs exactly these first.`,
    '',
    '- Build what they describe, and check your change against each case before you finish.',
    "- They are not yours to change: do not edit, approve or mark them as not needed. Leave the card's description alone too, because changing it withdraws the approval.",
    '- If a case is wrong, or cannot be met, say so to the person and name the case. Do not quietly build something else.',
    '',
    dataBlock(kept.join('\n\n')),
    ...(rest.length > 0 ? ['', 'Also approved, by title:', '', dataBlock(rest.join('\n'))] : []),
    ...(cut ? ['', `Some text is left out here. ${READ_ALL}`] : []),
  ]);
}

export const CASES_BEING_REVISED = section([
  '## Acceptance cases: being revised',
  '',
  'The acceptance cases for this work are not approved at the moment, for example because one of them or the card changed. Do not treat an earlier version of them as the definition of done. Work from the card or the request and from what the person tells you. A person approves the cases, so do not edit, approve or mark them as not needed yourself.',
]);

/** '' when the session has no cases, needs none, or writes no code. */
export function acceptanceCasePrompt(
  session: SessionRow,
  context: { projectId: string; agentRole?: string | null; workflowProject?: boolean },
): string {
  if (!sessionHasCaseApproval(session, context)) return '';
  const approved = approvedAcceptanceCases(session.id, context.projectId);
  if (approved) return buildApprovedCasesSection(approved);
  const { state } = getAcceptanceCases(
    acceptanceCaseTargetForSession(session.id, context.projectId),
  );
  return state === 'none' || state === 'not_needed' ? '' : CASES_BEING_REVISED;
}

/** The section a prompt carries, or ''. */
export function extractAcceptanceCaseSection(prompt: string): string {
  const start = prompt.indexOf(START);
  const end = prompt.indexOf(END, start);
  return start < 0 || end < 0 ? '' : prompt.slice(start, end + END.length);
}

/** By session: the section its engine conversation received last, '' for none. */
const delivered = new Map<string, string>();
const DELIVERED_MAX = 2_000;

/** Call once the engine has taken the turn, so that a failed launch sends it again. */
export function noteAcceptanceCasesDelivered(sessionId: string, text: string): void {
  delivered.delete(sessionId);
  delivered.set(sessionId, text);
  if (delivered.size > DELIVERED_MAX) delivered.delete(delivered.keys().next().value!);
}

/** What a restart of the Hub does to the record. */
export function clearDeliveredAcceptanceCases(): void {
  delivered.clear();
}

/**
 * Text ahead of the user message of a resumed turn: '' when the conversation has
 * the section already. Without a record (a restart, or it was evicted) the engine may
 * still hold cases from before, so the section, or that there is none, is sent once.
 */
export function acceptanceCasesUpdateForResumedTurn(sessionId: string, text: string): string {
  if (delivered.get(sessionId) === text) return '';
  const what = text
    ? '[Agent Hub: this section replaces any acceptance cases given earlier in this conversation.]'
    : '[Agent Hub: no acceptance cases apply now. If any were given earlier in this conversation, they no longer do.]';
  return `${[what, text].filter(Boolean).join('\n\n')}\n\n---\n\n`;
}
