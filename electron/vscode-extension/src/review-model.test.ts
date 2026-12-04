import type { ShipFinding } from '../../code-mode-editor-protocol.js';
import {
  askToFixPrompt,
  disputePrompt,
  findingSummary,
  mapLineThroughDiff,
  replyLabel,
  reviewedSpan,
  shiftSpan,
  shiftSpanByEdits,
  threadLabel,
} from './review-model.js';

const edit = (
  startLine: number,
  endLine: number,
  text: string,
  startCharacter = 0,
  endCharacter = 0,
) => ({
  startLine,
  startCharacter,
  endLine,
  endCharacter,
  text,
});

describe('shiftSpan', () => {
  const span = { start: 10, end: 12 };

  it('moves the span by lines added or removed above it', () => {
    expect(shiftSpan(span, edit(2, 2, 'a\nb\n'))).toEqual({ start: 12, end: 14 });
    expect(shiftSpan(span, edit(2, 5, ''))).toEqual({ start: 7, end: 9 });
    // Enter at the very start of the span's first line pushes it down.
    expect(shiftSpan(span, edit(10, 10, '\n'))).toEqual({ start: 11, end: 13 });
  });

  it('leaves the span for edits below it or within a line without newlines', () => {
    expect(shiftSpan(span, edit(20, 22, ''))).toEqual(span);
    expect(shiftSpan(span, edit(11, 11, 'x', 3, 3))).toEqual(span);
  });

  it('keeps an overlapping edit on the edited lines', () => {
    expect(shiftSpan(span, edit(9, 11, 'merged', 2, 4))).toEqual({ start: 9, end: 10 });
  });

  it('applies a batch from the bottom up', () => {
    expect(
      shiftSpanByEdits(span, [edit(1, 1, '\n'), edit(30, 30, '\n\n'), edit(5, 6, '')]),
    ).toEqual({ start: 10, end: 12 });
  });
});

describe('mapLineThroughDiff', () => {
  const old = ['a', 'b', 'target', 'c', 'd'].join('\n');

  it('moves a line by what was added above it', () => {
    expect(mapLineThroughDiff(old, ['x', 'y', 'a', 'b', 'target', 'c', 'd'].join('\n'), 2)).toBe(4);
  });

  it('follows the line through a change around it', () => {
    const now = ['a', 'new 1', 'b', 'new 2', 'target', 'c changed', 'd'].join('\n');
    expect(mapLineThroughDiff(old, now, 2)).toBe(4);
  });

  it('puts a rewritten line after its nearest unchanged neighbour above', () => {
    const now = ['a', 'b', 'inserted', 'target rewritten', 'c', 'd'].join('\n');
    expect(mapLineThroughDiff(old, now, 2)).toBe(2);
  });

  it('keeps lines in the unchanged head and clamps past the end', () => {
    expect(mapLineThroughDiff(old, ['a', 'b'].join('\n'), 0)).toBe(0);
    expect(mapLineThroughDiff(old, ['a'].join('\n'), 4)).toBe(0);
  });
});

const finding = (over: Partial<ShipFinding> = {}): ShipFinding => ({
  id: 'f1',
  severity: 7,
  body: '**[7/10]** Missing null check\n\nThe caller passes null.',
  status: 'open',
  round: 2,
  location: { path: 'src/a.ts', line: 12, endLine: 14 },
  replies: [],
  ...over,
});

describe('finding text', () => {
  it('labels, summarises and spans a finding', () => {
    expect(threadLabel(finding())).toBe('Review round 2 · severity 7/10 · open');
    expect(threadLabel(finding({ severity: null, round: null, status: 'settled' }))).toBe(
      'Review · unscored · settled',
    );
    expect(findingSummary(finding())).toBe('Missing null check');
    expect(reviewedSpan(finding(), 100)).toEqual({ start: 11, end: 13 });
    expect(reviewedSpan(finding(), 5)).toEqual({ start: 4, end: 4 });
    expect(reviewedSpan(finding({ location: { path: 'a.ts' } }), 5)).toBeNull();
  });

  it('builds the composer prompts', () => {
    expect(askToFixPrompt(finding(), 15)).toBe(
      'Fix this Finalize review finding (round 2, severity 7/10) in `src/a.ts` at line 15:\n\n' +
        '> **[7/10]** Missing null check\n>\n> The caller passes null.\n',
    );
  });

  it('builds the dispute relay prompt for Hubs that do not weigh disputes themselves', () => {
    const dispute = disputePrompt(
      finding({ location: undefined }),
      null,
      '  It is checked upstream ',
    );
    expect(dispute).toContain('I dispute this Finalize review finding (round 2, severity 7/10):');
    expect(dispute).toContain('Reason: It is checked upstream');
    expect(dispute).toContain('<agenthub:review-dispute>');
  });

  it('labels replies by kind and outcome, and copes with Hubs that send no outcome', () => {
    const base = { id: 'r', body: 'b', author: 'a', createdAt: '2026-12-04T10:00:00.000Z' };
    expect(replyLabel({ ...base, kind: 'dispute' })).toBe('Dispute');
    expect(replyLabel({ ...base, kind: 'reply' })).toBeUndefined();
    expect(replyLabel({ ...base, kind: 'dispute', outcome: 'pending' })).toBe(
      'Dispute · waiting for the next review pass',
    );
    expect(replyLabel({ ...base, kind: 'dispute', outcome: 'not_sent' })).toBe(
      'Dispute · not sent, the finding was settled',
    );
    expect(replyLabel({ ...base, kind: 'reply', outcome: 'sent' })).toBe(
      'Reply · shown to the reviewer',
    );
  });
});
