import { describe, expect, it } from 'vitest';
import { findingReplyBadge, normalizeFindingReplies } from './findingReplies';

describe('findingReplies', () => {
  it('keeps valid replies oldest first and drops malformed ones', () => {
    const out = normalizeFindingReplies([
      { id: 'b', kind: 'reply', body: 'later', author: 'ana', createdAt: 20, outcome: 'sent' },
      { id: 'a', kind: 'dispute', body: 'first', author: '', createdAt: 10, outcome: 'nope' },
      { id: 'c', kind: 'shout', body: 'x', createdAt: 1 },
      null,
    ]);
    expect(out.map((r) => [r.id, r.author, r.outcome])).toEqual([
      ['a', 'Someone', null],
      ['b', 'ana', 'sent'],
    ]);
    expect(normalizeFindingReplies(undefined)).toEqual([]);
  });

  it('labels a dispute by what the reviewer did with it', () => {
    expect(findingReplyBadge({ kind: 'dispute', outcome: 'upheld' })).toEqual({
      kind: 'Dispute',
      outcome: 'Reviewer upheld the finding',
      tone: 'bad',
    });
    expect(findingReplyBadge({ kind: 'dispute', outcome: 'withdrawn' }).tone).toBe('good');
    expect(findingReplyBadge({ kind: 'dispute', outcome: 'pending' }).outcome).toBe(
      'Waiting for the next review pass',
    );
    expect(findingReplyBadge({ kind: 'reply', outcome: null })).toEqual({
      kind: 'Reply',
      outcome: null,
      tone: 'neutral',
    });
  });
});
