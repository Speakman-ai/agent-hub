import { describe, expect, it } from 'vitest';
import { canTurnMessageIntoCheck } from './correctionCheck';

describe('canTurnMessageIntoCheck', () => {
  const sent = { id: 'm1', role: 'user', content: 'Stop doing X.' };

  it('offers the action on a sent user message with text', () => {
    expect(canTurnMessageIntoCheck(sent)).toBe(true);
  });

  it.each([
    ['assistant reply', { ...sent, role: 'assistant' }],
    ['queued message', { ...sent, queued: true }],
    ['interrupted message', { ...sent, interrupted: true }],
    ['blank text', { ...sent, content: '   ' }],
    ['unsaved id', { ...sent, id: 'temp-1' }],
    ['numeric id', { ...sent, id: 4 }],
  ])('hides it on a %s', (_label, message) => {
    expect(canTurnMessageIntoCheck(message)).toBe(false);
  });
});

describe('finding check suggestion helpers', () => {
  it('clamps and parses the threshold', async () => {
    const { normalizeFindingCheckThreshold } = await import('./correctionCheck');
    expect(normalizeFindingCheckThreshold('4')).toBe(4);
    expect(normalizeFindingCheckThreshold(1)).toBe(2);
    expect(normalizeFindingCheckThreshold(999)).toBe(50);
    expect(normalizeFindingCheckThreshold('')).toBeNull();
    expect(normalizeFindingCheckThreshold('abc')).toBeNull();
  });

  it('names the category in the headline when it has one', async () => {
    const { findingCheckSuggestionHeadline } = await import('./correctionCheck');
    expect(findingCheckSuggestionHeadline({ sessionCount: 3, category: 'security' })).toMatch(
      /^This security finding came up in 3 sessions\./,
    );
    expect(findingCheckSuggestionHeadline({ sessionCount: 3, category: 'uncategorized' })).toMatch(
      /^This finding came up/,
    );
  });
});
