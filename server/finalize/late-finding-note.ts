/**
 * The note Finalize appends to a finding it waived as late, and how to read
 * the reviewer's own text back out of a noted body.
 */
export const LATE_FINDING_NOTE_MARKER = 'Not blocking: raised late';

export function lateFindingNote(priorRound: number): string {
  return `\n\n_${LATE_FINDING_NOTE_MARKER}: this code is unchanged since review round ${priorRound}, so it does not block this round. Fix it here or in a follow-up._`;
}

/**
 * The finding text without its {@link lateFindingNote}, or null when the body
 * does not end with one, i.e. the finding was not waived.
 */
export function waivedFindingText(body: string): string | null {
  const at = body.lastIndexOf(`\n\n_${LATE_FINDING_NOTE_MARKER}: `);
  if (at < 0 || !/^[^\n]*_\s*$/.test(body.slice(at + 2))) return null;
  return body.slice(0, at).trim();
}
