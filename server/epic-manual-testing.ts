/**
 * Manual testing in epics.
 *
 * An epic must never wait on a person to test or verify its work. Nobody
 * files tickets for manual testing, QA passes, or "verify in a real build";
 * every ticket ships code. What only a person can check is collected along
 * the way and handed over once, as manual testing steps, when the epic
 * completes. Spikes are the one ticket kind that ships no code: they answer a
 * question and lock a spec decision.
 */
import type { KanbanCardRow } from './types.js';

/** Scoping: tickets are build work only. */
export const EPIC_SCOPING_NO_VERIFICATION_TICKETS =
  '- Do not create tickets, phases, or blockers for manual testing, QA passes, sign-off, or "verify in a real build". Every ticket must ship code, except a spike (see Spikes). Put what a person should check by hand in the acceptance criteria of the ticket that builds it; the epic manager turns those into manual testing steps when the epic completes.';

/** Epic manager preamble section. */
export function buildEpicManagerManualTestingSection(): string[] {
  return [
    '### Manual testing',
    '',
    '- Never hold the epic for testing or verification. Do not create cards for manual testing, QA, sign-off, or checks that need a real build or device, and do not hold or block a card waiting on one. A worker that merged its change is done.',
    '- Keep track of what only a person can check (workers list it under **Manual testing** in their closing message). When the server tells you the epic is complete, post the manual testing steps in this chat.',
    '',
  ];
}

/** Worker lead for a session linked to an epic card. */
export const EPIC_WORKER_MANUAL_TESTING_NOTE = [
  '## Manual testing in this epic',
  '',
  'This card belongs to an epic, and the epic does not wait on manual testing. Do not create follow-up cards for manual testing, QA, or verifying in a real build or device, and do not leave the card open for one. When something can only be checked by a person, finish and commit your change, then list those checks under a **Manual testing** heading in your closing message. The epic manager collects them into the testing steps it posts when the epic completes.',
].join('\n');

function cardRef(card: Pick<KanbanCardRow, 'id' | 'title' | 'pr_url'>): string {
  const pr = card.pr_url ? ` (${card.pr_url})` : '';
  return `- \`${card.id}\` ${card.title}${pr}`;
}

/**
 * The epic-complete wake section: ask the manager for one message of manual
 * testing steps that covers the cards that shipped.
 */
export function buildEpicCompleteManualTestingSection(
  doneCards: Array<Pick<KanbanCardRow, 'id' | 'title' | 'pr_url'>>,
): string[] {
  const out = [
    '### Epic complete: post manual testing steps',
    '',
    'Every card is Done or Cancelled. Do not start workers, and create no cards beyond the spec gaps above. In the same reply, add a section for the person headed **How to test this epic**:',
    '- Numbered steps a person can follow to try what the epic shipped: where to go in the app, what to do, and what they should see. Group them by feature, not by card.',
    '- Include the checks workers listed under **Manual testing**, and call out anything that needs a specific build, device, OS, or account.',
    '- Skip work with nothing visible to try, and say so in one line.',
  ];
  if (doneCards.length) out.push('', 'Cards that shipped:', ...doneCards.map(cardRef));
  return out;
}
