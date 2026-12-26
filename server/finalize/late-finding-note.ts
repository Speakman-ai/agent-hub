/**
 * The notes Finalize appends to a finding that does not block, and how to read
 * the reviewer's own text back out of a noted body.
 */
export const LATE_FINDING_NOTE_MARKER = 'Not blocking: raised late';
export const ACCEPTED_FINDING_NOTE_MARKER = 'Not blocking: accepted as follow-up work';

export function lateFindingNote(priorRound: number): string {
  return `\n\n_${LATE_FINDING_NOTE_MARKER}: this code is unchanged since review round ${priorRound}, so it does not block this round. Fix it here or in a follow-up._`;
}

/** For a finding a person chose to ship with (`convergence-choice.ts`). */
export function acceptedFindingNote(): string {
  return `\n\n_${ACCEPTED_FINDING_NOTE_MARKER}: a person chose to ship with this tracked on a follow-up card._`;
}

/**
 * The finding text without its note, or null when the body does not end with
 * one, i.e. the finding was not waived.
 */
export function waivedFindingText(body: string): string | null {
  for (const marker of [LATE_FINDING_NOTE_MARKER, ACCEPTED_FINDING_NOTE_MARKER]) {
    const at = body.lastIndexOf(`\n\n_${marker}: `);
    if (at >= 0 && /^[^\n]*_\s*$/.test(body.slice(at + 2))) return body.slice(0, at).trim();
  }
  return null;
}
