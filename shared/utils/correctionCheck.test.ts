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
