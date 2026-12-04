/**
 * Pure line-diff helpers for reviewing an agent turn hunk by hunk: the hunks
 * between a file's turn-start text and its current text, the text with some
 * hunks put back to turn start, and the smallest line-range edit that turns
 * one text into another.
 *
 * Lines follow the editor's model: text split on line breaks, so a trailing
 * newline leaves an empty last line and an empty text is one empty line.
 */

/** Above this many changed lines in the middle region, one hunk covers it all. */
export const MAX_EDIT_LINES = 2000;

export interface Hunk {
  /**
   * Set when the texts were too different to diff line by line and this hunk
   * covers the whole changed region instead: which lines inside actually
   * changed is not known.
   */
  approximate?: boolean;
  /**
   * Stable across edits elsewhere in the file: built from where the hunk sits
   * in the turn-start text and what it holds on both sides.
   */
  key: string;
  /** First turn-start line the hunk replaces (0-based). */
  baseStart: number;
  /** The turn-start lines; empty when the turn only added lines. */
  baseLines: string[];
  /** First line of the hunk in the current text (0-based); for a pure deletion, the line after it. */
  start: number;
  /** The current lines; empty when the turn only deleted lines. */
  lines: string[];
}

/**
 * Append `from[start..end)` to `to`. A loop, not `push(...lines)`: spreading
 * passes one argument per line, and a file with a few hundred thousand
 * lines overflows the call stack.
 */
export function append(to: string[], from: string[], start = 0, end = from.length): void {
  for (let i = start; i < end; i++) to.push(from[i]);
}

export function splitLines(text: string): string[] {
  return text.split(/\r\n|\n/);
}

/** FNV-1a, enough to tell hunk contents apart in a key. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export function hunkKey(baseStart: number, baseLines: string[], lines: string[]): string {
  return [
    baseStart,
    baseLines.length,
    hash(baseLines.join('\n')),
    lines.length,
    hash(lines.join('\n')),
  ].join(':');
}

function makeHunk(a: string[], b: string[], i0: number, i1: number, j0: number, j1: number): Hunk {
  const baseLines = a.slice(i0, i1);
  const lines = b.slice(j0, j1);
  return { key: hunkKey(i0, baseLines, lines), baseStart: i0, baseLines, start: j0, lines };
}

/**
 * Matched line pairs of `a[lo..)` and `b[lo..)` up to the given ends, by
 * Myers' O(ND) algorithm; null when more than `maxD` lines differ.
 */
function myersPairs(
  a: string[],
  b: string[],
  aLo: number,
  aHi: number,
  bLo: number,
  bHi: number,
  maxD: number,
): Array<[number, number]> | null {
  const n = aHi - aLo;
  const m = bHi - bLo;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // v as it was before each step d, for k in [-d-1, d+1].
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
          ? v[offset + k + 1]
          : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;

  const pairs: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const saved = trace[d];
    const at = (k: number) => saved[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      pairs.push([aLo + x, bLo + y]);
    }
    x = prevX;
    y = prevY;
  }
  return pairs.reverse();
}

/** The hunks that turn `a` (turn start) into `b` (now), in order. */
export function diffLines(a: string[], b: string[], maxD = MAX_EDIT_LINES): Hunk[] {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let aHi = a.length;
  let bHi = b.length;
  while (aHi > lo && bHi > lo && a[aHi - 1] === b[bHi - 1]) {
    aHi--;
    bHi--;
  }
  if (lo === aHi && lo === bHi) return [];
  if (lo === aHi || lo === bHi) return [makeHunk(a, b, lo, aHi, lo, bHi)];
  const pairs = myersPairs(a, b, lo, aHi, lo, bHi, maxD);
  // Too different to diff line by line: one hunk for the whole changed region.
  if (!pairs) return [{ ...makeHunk(a, b, lo, aHi, lo, bHi), approximate: true }];
  const hunks: Hunk[] = [];
  let i = lo;
  let j = lo;
  for (const [pi, pj] of [...pairs, [aHi, bHi] as [number, number]]) {
    if (pi > i || pj > j) hunks.push(makeHunk(a, b, i, pi, j, pj));
    i = pi + 1;
    j = pj + 1;
  }
  return hunks;
}

export function computeHunks(base: string, current: string, maxD = MAX_EDIT_LINES): Hunk[] {
  return diffLines(splitLines(base), splitLines(current), maxD);
}

/** `current` with each of `hunks` (computed against it) put back to its turn-start lines. */
export function revertHunks(current: string[], hunks: Hunk[]): string[] {
  const out: string[] = [];
  let at = 0;
  for (const h of [...hunks].sort((x, y) => x.start - y.start)) {
    append(out, current, at, h.start);
    append(out, h.baseLines);
    at = h.start + h.lines.length;
  }
  append(out, current, at);
  return out;
}

export interface LinePosition {
  line: number;
  character: number;
}

export interface LineEdit {
  start: LinePosition;
  end: LinePosition;
  text: string;
}

/**
 * One replace that turns `before` into `after`, touching only the lines that
 * differ, so the editor keeps cursors, folds and undo history elsewhere.
 * Null when they are equal.
 */
export function lineEdit(before: string[], after: string[], eol = '\n'): LineEdit | null {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let q = 0;
  while (
    q < before.length - p &&
    q < after.length - p &&
    before[before.length - 1 - q] === after[after.length - 1 - q]
  ) {
    q++;
  }
  const oldEnd = before.length - q;
  const mid = after.slice(p, after.length - q);
  if (p === oldEnd && mid.length === 0) return null;
  if (q > 0) {
    return {
      start: { line: p, character: 0 },
      end: { line: oldEnd, character: 0 },
      text: mid.map((l) => l + eol).join(''),
    };
  }
  // The change runs to the end of the text, where the last line has no line break.
  const last = before.length - 1;
  const endOfText = { line: last, character: before[last].length };
  if (p === before.length) return { start: endOfText, end: endOfText, text: eol + mid.join(eol) };
  if (mid.length === 0) {
    return {
      start: { line: p - 1, character: before[p - 1].length },
      end: endOfText,
      text: '',
    };
  }
  return { start: { line: p, character: 0 }, end: endOfText, text: mid.join(eol) };
}

/** Apply a `lineEdit` to text lines; what the editor does with the same edit. */
export function applyLineEdit(lines: string[], edit: LineEdit, eol = '\n'): string[] {
  const text = lines.join(eol);
  const offset = (pos: LinePosition) => {
    let o = 0;
    for (let l = 0; l < pos.line; l++) o += lines[l].length + eol.length;
    return o + pos.character;
  };
  const next = text.slice(0, offset(edit.start)) + edit.text + text.slice(offset(edit.end));
  return next.split(eol);
}

/** The hunk whose lines hold `line`, or whose deletion sits right at it. */
export function hunkAtLine<T extends Hunk>(
  hunks: T[],
  line: number,
  lineCount: number,
): T | undefined {
  return hunks.find((h) =>
    h.lines.length
      ? line >= h.start && line < h.start + h.lines.length
      : line === deletionLine(h, lineCount),
  );
}

/** Where a pure deletion shows: the line after it, or the line before at the end of the file. */
export function deletionLine(h: Hunk, lineCount: number): number {
  return Math.min(h.start, Math.max(0, lineCount - 1));
}

/**
 * A hunk to review: one or more agent edits as they sit in the current text.
 * `baseLines` is what Reject puts back in place of `lines`.
 */
export interface ReviewHunk extends Hunk {
  /** Keys of the agent edits (turn start to turn end) this covers; stable while the file changes. */
  keys: string[];
  /**
   * Whether every line Reject would replace is known to be the agent's.
   * False when authorship cannot be established; such a hunk can only be
   * accepted, so Reject never overwrites an edit of the user's.
   */
  rejectable: boolean;
}

type Span = [start: number, end: number];

/**
 * Whether two line spans share a line. An empty span (an insertion point)
 * meets a span it falls strictly inside, or another empty span at the same
 * point; an edit right next to another stays separate.
 */
function meets([s1, e1]: Span, [s2, e2]: Span): boolean {
  if (s1 === e1 && s2 === e2) return s1 === s2;
  if (s1 === e1) return s2 < s1 && s1 < e2;
  if (s2 === e2) return s1 < s2 && s2 < e1;
  return Math.max(s1, s2) < Math.min(e1, e2);
}

/** Whether `needle` appears in `hay` as consecutive lines. */
function containsRun(hay: string[], needle: string[]): boolean {
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((line, k) => hay[i + k] === line)) return true;
  }
  return false;
}

const sameLines = (a: string[], b: string[]) =>
  a.length === b.length && a.every((line, i) => line === b[i]);

/**
 * The agent's edits, placed in the current text: a three-way view of turn
 * start, turn end and now.
 *
 * `agent` holds the edits from turn start to turn end (from `diffLines(start,
 * end)`, so `start`/`lines` are turn-end positions).
 *
 * - Edits made after the turn (`end` to `current`) are not hunks. One that
 *   overlaps an agent edit joins its hunk.
 * - A hunk is dropped only when its whole region is back to turn start (by
 *   a reject or by hand): the one restore a diff can prove. When a user
 *   edit sits in or beside an agent edit, a line diff cannot tell an undo
 *   plus a neighbouring edit from a rewrite of the agent's lines (`a X b`
 *   to `A b` versus `A Y b`), so such a region stays pending and
 *   accept-only rather than being guessed away.
 * - Only a hunk no later edit touches is rejectable: its lines are exactly
 *   what the turn left, so Reject puts back turn-start text over the agent's
 *   lines alone. A diff cannot say who wrote each line of a region both
 *   edited, so such a hunk can only be accepted.
 */
export function reviewHunks(
  turnEdits: Hunk[],
  end: string[],
  current: string[],
  maxD = MAX_EDIT_LINES,
): ReviewHunk[] {
  const later = diffLines(end, current, maxD);
  const laterSpan = (u: Hunk): Span => [u.baseStart, u.baseStart + u.baseLines.length];
  const agentSpan = (a: Hunk): Span => [a.start, a.start + a.lines.length];
  const agent = turnEdits;
  /**
   * Whether a later edit touches an agent edit: their spans overlap, or the
   * later edit sits at or beside the point of an agent deletion and its new
   * lines hold the deleted ones, since the diff may have put them back as
   * part of that edit. Without the deleted lines it cannot be a restore, and
   * the deletion is still exactly the agent's.
   */
  const touches = (a: Hunk, u: Hunk): boolean => {
    const span = laterSpan(u);
    if (meets(agentSpan(a), span)) return true;
    return (
      !a.lines.length &&
      span[0] <= a.start &&
      a.start <= span[1] &&
      containsRun(u.lines, a.baseLines)
    );
  };
  const out: ReviewHunk[] = [];
  /** Later edits already part of a hunk. */
  const taken = new Set<Hunk>();
  let i = 0;
  while (i < agent.length) {
    const members = [agent[i++]];
    const joined = new Set<Hunk>();
    let region = agentSpan(members[0]);
    // One relation decides grouping in both directions: a later edit joins
    // the region if it overlaps it or touches a member; an agent edit joins
    // if it overlaps the region or a joined later edit touches it.
    const laterJoins = (u: Hunk) =>
      meets(region, laterSpan(u)) || members.some((a) => touches(a, u));
    const agentJoins = (a: Hunk) =>
      meets(region, agentSpan(a)) || [...joined].some((u) => touches(a, u));
    for (let grew = true; grew; ) {
      grew = false;
      for (const u of later) {
        if (taken.has(u) || !laterJoins(u)) continue;
        taken.add(u);
        joined.add(u);
        region = [Math.min(region[0], u.baseStart), Math.max(region[1], laterSpan(u)[1])];
        grew = true;
      }
      while (i < agent.length && agentJoins(agent[i])) {
        const a = agent[i++];
        members.push(a);
        region = [Math.min(region[0], a.start), Math.max(region[1], agentSpan(a)[1])];
        grew = true;
      }
    }
    // Where the region starts now: after the last later edit before it.
    const before = later.filter((u) => !joined.has(u) && laterSpan(u)[1] <= region[0]).at(-1);
    const start = before
      ? before.start + before.lines.length + (region[0] - laterSpan(before)[1])
      : region[0];
    let length = region[1] - region[0];
    for (const u of joined) length += u.lines.length - u.baseLines.length;
    const lines = current.slice(start, start + length);
    const baseLines: string[] = [];
    let at = region[0];
    for (const a of members) {
      append(baseLines, end, at, a.start);
      append(baseLines, a.baseLines);
      at = a.start + a.lines.length;
    }
    append(baseLines, end, at, region[1]);
    if (sameLines(lines, baseLines)) continue;
    const keys = members.map((a) => a.key);
    // Checked against every later edit, not only those grouped here, so no
    // grouping order can leave a touched agent edit rejectable.
    const rejectable = joined.size === 0 && !members.some((m) => later.some((u) => touches(m, u)));
    out.push({
      key: keys.join('+'),
      keys,
      baseStart: members[0].baseStart,
      baseLines,
      start,
      lines,
      rejectable,
    });
  }
  return out;
}

/**
 * Review hunks when the turn end could not be read: every difference from
 * turn start is shown, but none can be rejected, since without the turn end
 * no diff can tell the agent's lines from edits the user made afterwards.
 */
export function reviewHunksWithoutEnd(
  start: string[],
  current: string[],
  maxD = MAX_EDIT_LINES,
): ReviewHunk[] {
  const agent = diffLines(start, current, maxD);
  return reviewHunks(agent, current, current, maxD).map((h) => ({
    ...h,
    rejectable: false,
  }));
}
