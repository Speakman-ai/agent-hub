/** Read the acceptance criteria out of a card description. Pure. */

/** A single acceptance-criterion line lifted out of a card description. */
const CRITERION_LINE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\]/;

/** A markdown heading, which ends the criterion block it follows. */
const SECTION_HEADING_LINE = /^ {0,3}#{1,6}[ \t]/;

/** One acceptance criterion: its checkbox line plus everything under it. */
export interface CriterionBlock {
  /** Checkbox line and its continuation, trailing blank lines removed. */
  text: string;
  /** Character offset of the checkbox line in the description. */
  start: number;
}

/**
 * The acceptance criteria in a description as whole blocks, in document order.
 *
 * A criterion is rarely one line. Indented continuations, nested bullets,
 * examples and explanatory paragraphs under a checkbox are part of what the
 * change must satisfy, so keeping only the checkbox line quietly discards half
 * the requirement — and, worse, lets the caller report that every criterion was
 * shown in full. A block therefore runs from its checkbox to the next checkbox
 * or the next markdown heading, whichever comes first.
 *
 * Trailing prose after the last criterion with no heading to separate it is
 * absorbed into that last block. That over-captures, which is the safe
 * direction: over-captured text either fits (costing budget) or is counted as
 * withheld and blocks the review. Under-capturing loses requirements silently.
 *
 * Exported for tests.
 */
export function extractCriteriaBlocks(description: string): CriterionBlock[] {
  const lines = description.split('\n');
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  const blocks: CriterionBlock[] = [];
  let openAt: number | null = null;
  const close = (endLine: number): void => {
    if (openAt === null) return;
    const text = lines.slice(openAt, endLine).join('\n').replace(/\s+$/, '');
    blocks.push({ text, start: lineStarts[openAt]! });
    openAt = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (CRITERION_LINE.test(line)) {
      close(i);
      openAt = i;
    } else if (openAt !== null && SECTION_HEADING_LINE.test(line)) {
      close(i);
    }
  }
  close(lines.length);
  return blocks;
}
