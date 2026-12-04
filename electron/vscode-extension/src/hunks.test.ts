import {
  applyLineEdit,
  computeHunks,
  diffLines,
  hunkAtLine,
  lineEdit,
  revertHunks,
  reviewHunks,
  reviewHunksWithoutEnd,
  splitLines,
  type Hunk,
} from './hunks.js';

const text = (...lines: string[]) => lines.join('\n');
const shape = (hunks: Hunk[]) =>
  hunks.map((h) => ({ base: [h.baseStart, h.baseLines], now: [h.start, h.lines] }));

/** Revert `hunks` in `current` through the same edit the editor gets. */
function revertByEdit(current: string, hunks: Hunk[]): string {
  const lines = splitLines(current);
  const edit = lineEdit(lines, revertHunks(lines, hunks));
  return edit ? applyLineEdit(lines, edit).join('\n') : current;
}

describe('computeHunks', () => {
  it('finds nothing in equal texts', () => {
    expect(computeHunks('a\nb\n', 'a\nb\n')).toEqual([]);
  });

  it('finds added, changed and deleted lines as separate hunks', () => {
    const base = text('a', 'b', 'c', 'd', 'e', 'f', 'g');
    const now = text('a', 'NEW', 'b', 'C', 'd', 'e', 'g');
    expect(shape(computeHunks(base, now))).toEqual([
      { base: [1, []], now: [1, ['NEW']] },
      { base: [2, ['c']], now: [3, ['C']] },
      { base: [5, ['f']], now: [6, []] },
    ]);
  });

  it('handles changes at the start and the end of the file', () => {
    const base = text('a', 'b', 'c');
    expect(shape(computeHunks(base, text('X', 'a', 'b', 'c')))).toEqual([
      { base: [0, []], now: [0, ['X']] },
    ]);
    expect(shape(computeHunks(base, text('b', 'c')))).toEqual([{ base: [0, ['a']], now: [0, []] }]);
    expect(shape(computeHunks(base, text('a', 'b', 'c', 'Z')))).toEqual([
      { base: [3, []], now: [3, ['Z']] },
    ]);
    expect(shape(computeHunks(base, text('a', 'b')))).toEqual([{ base: [2, ['c']], now: [2, []] }]);
  });

  it('makes one hunk of a file the turn added', () => {
    const hunks = computeHunks('', 'one\ntwo\n');
    expect(shape(hunks)).toEqual([{ base: [0, []], now: [0, ['one', 'two']] }]);
    expect(revertByEdit('one\ntwo\n', hunks)).toBe('');
  });

  it('treats CRLF and LF lines the same', () => {
    expect(computeHunks('a\r\nb\r\n', 'a\nb\n')).toEqual([]);
  });

  it('keeps a hunk key when lines move above it', () => {
    const base = text('a', 'b', 'c', 'd');
    const [before] = computeHunks(base, text('a', 'b', 'c', 'D'));
    const [, after] = computeHunks(base, text('typed', 'a', 'b', 'c', 'D'));
    expect(after.start).toBe(before.start + 1);
    expect(after.key).toBe(before.key);
  });

  it('falls back to one hunk when too many lines differ', () => {
    const base = text('x', ...Array.from({ length: 50 }, (_, i) => `a${i}`), 'y');
    const now = text('x', ...Array.from({ length: 50 }, (_, i) => `b${i}`), 'y');
    const hunks = computeHunks(base, now, 10);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].start).toBe(1);
    expect(hunks[0].lines).toHaveLength(50);
  });

  it('reproduces the turn-start text when every hunk is reverted', () => {
    const base = text('fn a() {', '  one', '}', '', 'fn b() {', '  two', '}');
    const now = text('fn a() {', '  ONE', '  extra', '}', '', 'fn b() {', '}', 'tail');
    expect(revertByEdit(now, computeHunks(base, now))).toBe(base);
  });
});

describe('rejecting one hunk among several', () => {
  const base = text('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
  const now = text('a', 'B1', 'B2', 'B3', 'c', 'd', 'E', 'f', 'g', 'h', 'I');

  it('restores only that hunk and leaves the others', () => {
    const hunks = computeHunks(base, now);
    expect(hunks).toHaveLength(3);
    const after = revertByEdit(now, [hunks[0]]);
    expect(after).toBe(text('a', 'b', 'c', 'd', 'E', 'f', 'g', 'h', 'I'));
  });

  it('shifts the later hunks by the lines it removed, keeping their keys', () => {
    const [first, second, third] = computeHunks(base, now);
    const next = computeHunks(base, revertByEdit(now, [first]));
    expect(next.map((h) => h.key)).toEqual([second.key, third.key]);
    // B1..B3 (3 lines) went back to b (1 line): everything after moves up by 2.
    expect(next.map((h) => h.start)).toEqual([second.start - 2, third.start - 2]);
  });

  it('rejecting a middle or last hunk leaves earlier ranges where they were', () => {
    const [first, second, third] = computeHunks(base, now);
    const next = computeHunks(base, revertByEdit(now, [third]));
    expect(next.map((h) => [h.key, h.start])).toEqual([
      [first.key, first.start],
      [second.key, second.start],
    ]);
  });

  it('keeps user edits outside the hunk', () => {
    const edited = now.replace('h', 'h (mine)');
    const hunks = computeHunks(base, edited);
    const agentHunk = hunkAtLine(hunks, 6, splitLines(edited).length)!;
    expect(agentHunk.lines).toEqual(['E']);
    expect(revertByEdit(edited, [agentHunk])).toContain('h (mine)');
    expect(revertByEdit(edited, [agentHunk])).toContain('\ne\n');
  });
});

describe('lineEdit', () => {
  const cases: Array<[string, string]> = [
    ['a\nb\nc', 'a\nc'],
    ['a\nb\nc', 'a\nb'],
    ['a\nb', 'a\nb\nc'],
    ['a', 'b'],
    ['a\nb\n', 'a\nB\n'],
    ['', 'x\ny'],
    ['x\ny', ''],
    ['a\nb\nc', 'b\nc'],
  ];
  it.each(cases)('turns %j into %j with one edit', (from, to) => {
    const edit = lineEdit(splitLines(from), splitLines(to));
    expect(edit).not.toBeNull();
    expect(applyLineEdit(splitLines(from), edit!).join('\n')).toBe(to);
  });

  it('touches only the lines that differ', () => {
    const edit = lineEdit(['a', 'b', 'c', 'd'], ['a', 'X', 'c', 'd'])!;
    expect(edit).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 2, character: 0 },
      text: 'X\n',
    });
  });

  it('writes the document line break', () => {
    expect(lineEdit(['a', 'b'], ['a', 'x', 'b'], '\r\n')!.text).toBe('x\r\n');
  });

  it('is null for equal lines', () => {
    expect(lineEdit(['a'], ['a'])).toBeNull();
  });
});

describe('hunkAtLine', () => {
  it('finds a deletion on the line after it, or the last line at the end', () => {
    const hunks = diffLines(['a', 'b', 'c'], ['a', 'c']);
    expect(hunkAtLine(hunks, 1, 2)).toBe(hunks[0]);
    const atEnd = diffLines(['a', 'b'], ['a']);
    expect(hunkAtLine(atEnd, 0, 1)).toBe(atEnd[0]);
  });
});

describe('reviewHunks', () => {
  const START = text('a', 'b', 'c', 'd', 'e', 'f', 'g');
  const END = text('a', 'B', 'c', 'd', 'e', 'g', 'H');
  /** Review hunks of a file the turn took from START to END, now holding `now`. */
  const review = (now: string, start = START, end = END) =>
    reviewHunks(diffLines(splitLines(start), splitLines(end)), splitLines(end), splitLines(now));
  const rejectAll = (now: string, start = START, end = END) =>
    revertByEdit(now, review(now, start, end));

  it('matches the turn diff when nothing changed after the turn', () => {
    expect(shape(review(END))).toEqual([
      { base: [1, ['b']], now: [1, ['B']] },
      { base: [5, ['f']], now: [5, []] },
      { base: [7, []], now: [6, ['H']] },
    ]);
    expect(rejectAll(END)).toBe(START);
  });

  it('keeps a line the user inserted right next to an agent edit', () => {
    const start = text('a', 'b', 'c', 'd');
    const end = text('a', 'B', 'c', 'd');
    const now = text('a', 'B', 'USER', 'c', 'd');
    const hunks = review(now, start, end);
    expect(hunks.map((h) => [h.start, h.lines])).toEqual([[1, ['B']]]);
    expect(revertByEdit(now, hunks)).toBe(text('a', 'b', 'USER', 'c', 'd'));
  });

  it('leaves out edits made after the turn and keeps them on reject', () => {
    const now = text('top', 'a', 'B', 'c', 'd', 'E mine', 'g', 'H');
    expect(review(now).map((h) => h.lines)).toEqual([['B'], [], ['H']]);
    expect(review(now).map((h) => h.start)).toEqual([2, 6, 7]);
    expect(rejectAll(now)).toBe(text('top', 'a', 'b', 'c', 'd', 'E mine', 'f', 'g'));
  });

  it('keeps an agent edit the user changed inside pending, but only acceptable', () => {
    const now = text('a', 'B edited', 'c', 'd', 'e', 'g', 'H');
    const hunks = review(now);
    expect(hunks[0].lines).toEqual(['B edited']);
    expect(hunks[0].keys).toEqual(review(END)[0].keys);
    expect(hunks.map((h) => h.rejectable)).toEqual([false, true, true]);
  });

  it('drops a region only when it is back to turn start', () => {
    const start = text('a', 'b', 'c');
    expect(review(start, start, text('a', 'B', 'c'))).toEqual([]);
    expect(review(start, start, text('a', 'X', 'b', 'c'))).toEqual([]);
    expect(review(start, start, text('a', 'c'))).toEqual([]);
  });

  it('keeps a region pending and accept-only when an undo and a user edit are indistinguishable from a rewrite', () => {
    const acceptOnly = (now: string, start: string, end: string) => {
      const hunks = review(now, start, end);
      expect(hunks).toHaveLength(1);
      expect(hunks[0].rejectable).toBe(false);
      // Reject leaves the text alone, whatever the user meant.
      expect(
        revertByEdit(
          now,
          hunks.filter((h) => h.rejectable),
        ),
      ).toBe(now);
    };
    // b put back and the line above changed, or B rewritten: the diff cannot tell.
    acceptOnly(text('A', 'b', 'c'), text('a', 'b', 'c'), text('a', 'B', 'c'));
    acceptOnly(text('a', 'b', 'C'), text('a', 'b', 'c'), text('a', 'B', 'c'));
    // Inserted X removed and a changed, or X rewritten to A and a removed.
    acceptOnly(text('A', 'b', 'c'), text('a', 'b', 'c'), text('a', 'X', 'b', 'c'));
    // Inserted X rewritten to Y next to a changed line.
    acceptOnly(text('A', 'Y', 'b'), text('a', 'b'), text('a', 'X', 'b'));
    // Deleted b put back as part of an edit of the line above.
    acceptOnly(text('A', 'b', 'c'), text('a', 'b', 'c'), text('a', 'c'));
  });

  it('keeps a rewritten agent insertion pending and accept-only', () => {
    // The user replaced the line the agent inserted: an edit inside the agent change.
    const hunks = review(text('a', 'Y', 'b'), text('a', 'b'), text('a', 'X', 'b'));
    expect(hunks.map((h) => [h.lines, h.rejectable])).toEqual([[['Y'], false]]);
    // Removing it outright leaves the region at turn start.
    expect(review(text('a', 'b'), text('a', 'b'), text('a', 'X', 'b'))).toEqual([]);
  });

  it('keeps a region pending while a line the agent inserted still stands', () => {
    // The user changed the line above and the first inserted line; Y is still the agent's.
    const hunks = review(text('A', 'mine', 'Y', 'b'), text('a', 'b'), text('a', 'X', 'Y', 'b'));
    expect(hunks).toHaveLength(1);
    expect(hunks[0].lines).toContain('Y');
    expect(hunks[0].rejectable).toBe(false);
  });

  it('groups a deletion restored by a later edit another agent edit already joined', () => {
    // The turn changed a to A and deleted c; the user rewrote A,b as X,c.
    const start = text('a', 'b', 'c', 'd');
    const end = text('A', 'b', 'd');
    const now = text('X', 'c', 'd');
    const hunks = review(now, start, end);
    expect(hunks.map((h) => [h.lines, h.rejectable])).toEqual([[['X', 'c'], false]]);
    // Reject and Reject all never add a second c.
    expect(
      revertByEdit(
        now,
        hunks.filter((h) => h.rejectable),
      ),
    ).toBe(now);
  });

  it('keeps a deletion rejectable next to a user edit that did not restore it', () => {
    const hunks = review(text('A', 'c'), text('a', 'b', 'c'), text('a', 'c'));
    expect(hunks.map((h) => [h.baseLines, h.rejectable])).toEqual([[['b'], true]]);
    expect(revertByEdit(text('A', 'c'), hunks)).toBe(text('A', 'b', 'c'));
  });

  it('keeps an agent edit while any line it wrote still stands, accept-only', () => {
    const start = text('a', 'b', 'c');
    const end = text('a', 'X', 'Y', 'b', 'c');
    // The user rewrote X; Y is still the agent's.
    const hunks = review(text('a', 'mine', 'Y', 'b', 'c'), start, end);
    expect(hunks.map((h) => [h.lines, h.rejectable])).toEqual([[['mine', 'Y'], false]]);
  });

  it('only allows Reject on hunks no later edit touches', () => {
    expect(review(END).every((h) => h.rejectable)).toBe(true);
    // An edit next to an agent edit stays out of it; the agent edit stays rejectable.
    const next = text('a', 'B', 'mine', 'c', 'd', 'e', 'g', 'H');
    expect(review(next).map((h) => [h.lines, h.rejectable])).toEqual([
      [['B'], true],
      [[], true],
      [['H'], true],
    ]);
    expect(rejectAll(next)).toBe(text('a', 'b', 'mine', 'c', 'd', 'e', 'f', 'g'));
  });

  it('keeps keys while lines move above, and drops a region back at turn start', () => {
    const keys = review(END).map((h) => h.key);
    expect(review(text('x', 'y', ...splitLines(END))).map((h) => h.key)).toEqual(keys);
    expect(review(text('a', 'b', 'c', 'd', 'e', 'g', 'H')).map((h) => h.key)).toEqual(
      keys.slice(1),
    );
  });

  it('restores a deletion, after which it has no hunk', () => {
    const now = revertByEdit(END, [review(END)[1]]);
    expect(now).toBe(text('a', 'B', 'c', 'd', 'e', 'f', 'g', 'H'));
    expect(review(now)).toHaveLength(2);
  });

  it('joins agent edits a later edit spans into one hunk', () => {
    const start = text('a', 'b', 'c', 'd');
    const end = text('A', 'b', 'C', 'd');
    // A later edit between two agent edits stays out of both.
    const between = text('A', 'mine', 'C', 'd');
    expect(revertByEdit(between, review(between, start, end))).toBe(text('a', 'mine', 'c', 'd'));
    const now = text('X', 'd');
    const hunks = review(now, start, end);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].keys).toHaveLength(2);
    expect(hunks[0].rejectable).toBe(false);
  });

  it('reverts several hunks after a reject shifted lines', () => {
    const start = text('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
    const end = text('a', 'B1', 'B2', 'B3', 'c', 'd', 'E', 'f', 'g', 'h', 'I');
    const [first] = review(end, start, end);
    const after = revertByEdit(end, [first]);
    const left = review(after, start, end);
    expect(left.map((h) => h.start)).toEqual([4, 8]);
    expect(revertByEdit(after, left)).toBe(start);
  });
});

describe('reviewHunks when the later diff is too large to attribute', () => {
  // Agent changes the middle line; the user then rewrites the lines around it.
  const start = text('top', 'a1', 'a2', 'a3', 'mid', 'b1', 'b2', 'b3', 'bottom', 'tail');
  const end = text('top', 'a1', 'a2', 'a3', 'MID', 'b1', 'b2', 'b3', 'bottom', 'TAIL');
  const now = text('top', 'x1', 'x2', 'x3', 'MID', 'y1', 'y2', 'y3', 'bottom', 'TAIL');
  const agent = diffLines(splitLines(start), splitLines(end));

  it('marks the agent edit inside the approximate region, and only that one', () => {
    const hunks = reviewHunks(agent, splitLines(end), splitLines(now), 4);
    expect(hunks.map((h) => [h.lines, !h.rejectable])).toEqual([
      [['x1', 'x2', 'x3', 'MID', 'y1', 'y2', 'y3'], true],
      [['TAIL'], false],
    ]);
  });

  it('attributes exactly when the later diff fits', () => {
    const hunks = reviewHunks(agent, splitLines(end), splitLines(now));
    expect(hunks.map((h) => [h.lines, !h.rejectable])).toEqual([
      [['MID'], false],
      [['TAIL'], false],
    ]);
    expect(revertByEdit(now, hunks)).toBe(
      text('top', 'x1', 'x2', 'x3', 'mid', 'y1', 'y2', 'y3', 'bottom', 'tail'),
    );
  });
});

describe('reviewHunks when the agent diff was approximate', () => {
  // The turn rewrote the lines around an unchanged middle line.
  const start = text('top', 'a1', 'a2', 'a3', 'mid', 'b1', 'b2', 'b3', 'bottom');
  const end = text('top', 'x1', 'x2', 'x3', 'mid', 'y1', 'y2', 'y3', 'bottom');
  const agent = diffLines(splitLines(start), splitLines(end), 4);

  it('refuses Reject when the user later edited inside the approximate region', () => {
    expect(agent.map((a) => !!a.approximate)).toEqual([true]);
    const now = text('top', 'x1', 'x2', 'x3', 'MINE', 'y1', 'y2', 'y3', 'bottom');
    const hunks = reviewHunks(agent, splitLines(end), splitLines(now));
    expect(hunks.map((h) => !h.rejectable)).toEqual([true]);
  });

  it('keeps Reject exact when nothing changed in the region after the turn', () => {
    const now = text('above', ...splitLines(end));
    const hunks = reviewHunks(agent, splitLines(end), splitLines(now));
    expect(hunks.map((h) => !h.rejectable)).toEqual([false]);
    expect(revertByEdit(now, hunks)).toBe(text('above', ...splitLines(start)));
  });
});

describe('reviewHunksWithoutEnd', () => {
  it('shows every difference from turn start but allows none to be rejected', () => {
    // The agent changed a2; the user later changed tail. Without the turn end
    // neither can be attributed, so Reject must not touch either.
    const start = text('top', 'a1', 'a2', 'a3', 'mid', 'tail');
    const now = text('top', 'a1', 'A2', 'a3', 'mid', 'TAIL mine');
    const hunks = reviewHunksWithoutEnd(splitLines(start), splitLines(now));
    expect(hunks.map((h) => [h.lines, h.rejectable])).toEqual([
      [['A2'], false],
      [['TAIL mine'], false],
    ]);
  });
});

describe('very long files', () => {
  const big = 300_000;
  const prefix = Array.from({ length: big }, (_, i) => `l${i}`);

  it('reverts a hunk after a long unchanged prefix', () => {
    const start = [...prefix, 'old'];
    const now = [...prefix, 'new'];
    const hunks = diffLines(start, now);
    expect(revertHunks(now, hunks).at(-1)).toBe('old');
    expect(lineEdit(now, revertHunks(now, hunks))!.start.line).toBe(big);
  });

  it('reviews and reverts a very large deletion', () => {
    const start = ['top', ...prefix, 'bottom'];
    const end = ['top', 'bottom'];
    const agent = diffLines(start, end);
    const hunks = reviewHunks(agent, end, end);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].baseLines).toHaveLength(big);
    expect(revertHunks(end, hunks)).toHaveLength(big + 2);
  });
});
