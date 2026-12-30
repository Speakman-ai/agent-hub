import { describe, expect, it } from 'vitest';
import {
  fixSessionOf,
  parseSpikeThreshold,
  signalCardLabel,
  signalHeldText,
  withSignalCards,
  type LogIssueSignalCard,
} from './logIssueSignal';

const card: LogIssueSignalCard = {
  cardId: 'card-123456',
  cardTitle: 'Log issue: boom',
  cardShortId: 12,
  cardColumn: 'In Progress',
  cardState: 'open',
  sessionId: 's-card',
  heldReason: null,
  heldDetail: null,
};

describe('the signal card of a log issue', () => {
  it('is named by number and column, and says why there is none', () => {
    expect(signalCardLabel({ signalCard: card })).toBe('Card #12 · In Progress');
    expect(signalCardLabel({ signalCard: { ...card, cardShortId: null, cardColumn: null } })).toBe(
      'Card card-123',
    );
    const held = { signalCard: { ...card, cardId: null, heldReason: 'daily_limit' as const } };
    expect(signalCardLabel(held)).toBeNull();
    expect(signalHeldText(held)).toContain('daily card limit');
    expect(signalCardLabel({ signalCard: null })).toBeNull();
    expect(signalHeldText({ signalCard: card })).toBeNull();
  });

  it('gives Fix its session while it is open', () => {
    expect(fixSessionOf({ signalCard: card, fixSessionId: 's-fix' })).toBe('s-card');
    const done = { ...card, cardState: 'done' as const };
    expect(fixSessionOf({ signalCard: done, fixSessionId: 's-fix' })).toBe('s-fix');
    expect(fixSessionOf({ signalCard: done })).toBeNull();
  });

  it('is taken from a newer page, and issues that page lacks keep theirs', () => {
    const issues = [
      { id: 'a', signalCard: null, title: 'A' },
      { id: 'b', signalCard: card, title: 'B' },
    ];
    expect(withSignalCards(issues, [{ id: 'a', signalCard: card }])).toEqual([
      { id: 'a', signalCard: card, title: 'A' },
      issues[1],
    ]);
  });
});

it('reads a threshold only when it is a whole number in range', () => {
  expect(parseSpikeThreshold(' 25 ')).toBe(25);
  for (const text of ['', '0', '-1', '2.5', 'ten', '100001']) {
    expect(parseSpikeThreshold(text)).toBeNull();
  }
});
