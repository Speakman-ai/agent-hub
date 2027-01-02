/**
 * The notes Finalize appends to a finding that does not block, and how to read
 * the reviewer's own text back out of a noted body.
 */
export const LATE_FINDING_NOTE_MARKER = 'Not blocking: raised late';
export const ACCEPTED_FINDING_NOTE_MARKER = 'Not blocking: accepted as follow-up work';
export const DEFERRED_FINDING_NOTE_MARKER = 'Not blocking: another card owns this';
export const REFUSED_DEFERRAL_NOTE_MARKER = 'Not deferred to another card';

const WAIVER_MARKERS = [
  LATE_FINDING_NOTE_MARKER,
  ACCEPTED_FINDING_NOTE_MARKER,
  DEFERRED_FINDING_NOTE_MARKER,
];

export function lateFindingNote(priorRound: number): string {
  return `\n\n_${LATE_FINDING_NOTE_MARKER}: this code is unchanged since review round ${priorRound}, so it does not block this round. Fix it here or in a follow-up._`;
}

/** For a finding a person chose to ship with (`convergence-choice.ts`). */
export function acceptedFindingNote(): string {
  return `\n\n_${ACCEPTED_FINDING_NOTE_MARKER}: a person chose to ship with this tracked on a follow-up card._`;
}

/** For missing work an open card of the same epic owns (`epic-scope.ts`). */
export function deferredFindingNote(card: { title: string; path: string | null }): string {
  const title = card.title.replace(/\s+/g, ' ').replace(/([\\[\]])/g, '\\$1');
  const link = card.path ? `[${title}](${card.path})` : title;
  return `\n\n_${DEFERRED_FINDING_NOTE_MARKER}: ${link} is open in this epic and owns this work. Leave it to that card._`;
}

/** For a deferral that did not hold: the finding stays a normal one. */
export function refusedDeferralNote(why: string): string {
  return `\n\n_${REFUSED_DEFERRAL_NOTE_MARKER}: ${why.replace(/\s+/g, ' ')}._`;
}

function textBeforeNote(body: string, markers: readonly string[]): string | null {
  for (const marker of markers) {
    const at = body.lastIndexOf(`\n\n_${marker}: `);
    if (at >= 0 && /^[^\n]*_\s*$/.test(body.slice(at + 2))) return body.slice(0, at).trim();
  }
  return null;
}

export function isDeferredFinding(body: string): boolean {
  return textBeforeNote(body, [DEFERRED_FINDING_NOTE_MARKER]) !== null;
}

/** A person shipped with it, and its follow-up card was filed then. */
export function isAcceptedFinding(body: string): boolean {
  return textBeforeNote(body, [ACCEPTED_FINDING_NOTE_MARKER]) !== null;
}

/** The reviewer's own words, whatever notes follow them. */
export function findingTextWithoutNotes(body: string): string {
  let text = body;
  for (;;) {
    const own = textBeforeNote(text, [...WAIVER_MARKERS, REFUSED_DEFERRAL_NOTE_MARKER]);
    if (own === null) return text;
    text = own;
  }
}

/**
 * The finding text without its note, or null when the body does not end with
 * one, i.e. the finding was not waived.
 */
export function waivedFindingText(body: string): string | null {
  return textBeforeNote(body, WAIVER_MARKERS);
}
