/**
 * Spec coverage in epics.
 *
 * Every requirement in an epic's spec must be delivered by a card. A spec can
 * state a goal (a user flow step, an acceptance line) that no step of its work
 * breakdown delivers, and cards built from the breakdown alone silently drop
 * it. The same gap opens later when a worker ships less than the spec says and
 * records the difference in a wiki page or a code comment, where no one checks
 * it. These prompt sections close each point: scoping maps the spec to cards,
 * workers see the spec and file a card for any gap, and the manager audits the
 * spec against what shipped when the epic completes.
 */
import type { KanbanCardRow } from './types.js';

const MAX_WORKER_SPEC_CHARS = 8_000;

/** Scoping rule bullet. */
export const EPIC_SCOPING_SPEC_COVERAGE_RULE =
  "- Every requirement in the spec must be in some ticket's acceptance criteria: user flow steps, stated behavior, and anything the spec says works end to end, not only the steps of its work breakdown. A requirement no ticket delivers gets its own ticket, or an explicit **Out of scope** line in the epic description. A spec page or wiki note is not a ticket.";

/** Scoping step that runs before the "Start the epic?" picker. */
export const EPIC_SCOPING_SPEC_COVERAGE_STEP = [
  'Before asking, check spec coverage. Read the spec (the epic description and every spec page it links) and post a **Spec coverage** list in chat: one line per requirement, naming the ticket id whose acceptance criteria deliver it, or **Out of scope** with the reason. Create a ticket for any requirement with neither, and add the out-of-scope lines to the epic description. Ask to start the epic only when every line names a ticket or is out of scope.',
].join('\n');

/** Worker note for a session linked to an epic card. */
export const EPIC_WORKER_SPEC_GAP_NOTE = [
  '## Gaps against the card or the epic spec',
  '',
  'Your card is one slice of an epic. If your change ships less than the card or the epic spec says, or contradicts the spec (refuses, stubs, or defers a behavior it describes), create a follow-up card in the same epic before you commit, with the missing behavior as its acceptance criteria. Then comment on your card with the follow-up id, and name the gap and the card id in your closing message. A wiki note, a spec edit, or a code comment saying the work happens elsewhere does not count. Never write a comment or doc that claims another part of the system does something you have not checked exists.',
].join('\n');

/** Epic manager preamble section. */
export function buildEpicManagerSpecCoverageSection(): string[] {
  return [
    '### Spec coverage',
    '',
    '- Briefs must not narrow the spec. When you tell a worker to refuse, skip, or defer something, say whether the spec still requires it, and if it does, create the card that delivers it before you start the worker.',
    '- When a worker reports a gap against the card or the spec, check the follow-up card exists in this epic. Create it yourself if the worker did not.',
    '',
  ];
}

/**
 * Epic-complete wake: compare the spec to what shipped before the manual
 * testing steps, so a dropped requirement becomes a card instead of a note.
 */
export function buildEpicCompleteSpecAuditSection(
  doneCards: Array<Pick<KanbanCardRow, 'id' | 'title'>>,
): string[] {
  return [
    '### Epic complete: audit the spec first',
    '',
    `Before the testing steps, read the spec (the epic description and every spec page it links) and check each requirement against the ${doneCards.length} card(s) that shipped and their merged code. For each requirement no shipped card delivers, and that the epic description does not mark **Out of scope**, create a card in this epic with the requirement as its acceptance criteria. Do not start workers for them. List the gaps and their card ids at the top of your reply so the person can decide; say "Spec fully covered" when there are none.`,
  ];
}

/**
 * The epic's spec for a worker's context. Workers otherwise see only their
 * card, the manager's brief and locked decisions, none of which carry spec
 * requirements the breakdown missed.
 */
export function formatEpicSpecForWorker(
  epic: { name?: string | null; description?: string | null } | null | undefined,
): string | null {
  const description = (epic?.description ?? '').trim();
  if (!description) return null;
  const body =
    description.length > MAX_WORKER_SPEC_CHARS
      ? `${description.slice(0, MAX_WORKER_SPEC_CHARS)}\n\n_(Spec shortened; read the full epic description on the board.)_`
      : description;
  const name = (epic?.name ?? '').trim();
  return [
    name ? `## Epic spec: ${name}` : '## Epic spec',
    '',
    'Your card is part of this epic. Read the spec below and any spec page it links, and check your change against it.',
    '',
    body,
  ].join('\n');
}

/** Join the non-empty epic context blocks for a worker's system prompt. */
export function joinEpicWorkerContext(...blocks: Array<string | null | undefined>): string | null {
  const parts = blocks.map((b) => (b ?? '').trim()).filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}
