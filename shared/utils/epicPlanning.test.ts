import { describe, expect, it } from 'vitest';
import {
  answerStartsEpic,
  canRunEpicFromSession,
  epicPlanningOn,
  showEpicPlanningToggle,
} from './epicPlanning';

describe('answerStartsEpic', () => {
  it('is true only when the picker answer is Start the epic', () => {
    const start = [
      'Here are my answers:',
      '',
      '```agenthub:ask:answer',
      JSON.stringify({ askId: 'start-epic', answers: { 'Start the epic?': 'Start the epic' } }),
      '```',
    ].join('\n');
    expect(answerStartsEpic(start)).toBe(true);
    const keep = start.replace('Start the epic"', 'Keep planning"');
    expect(answerStartsEpic(keep)).toBe(false);
    expect(answerStartsEpic('just chatting')).toBe(false);
    const otherAsk = start.replace('"askId":"start-epic"', '"askId":"pick-library"');
    expect(answerStartsEpic(otherAsk)).toBe(false);
  });

  it('stays on in Epic mode until planning is turned off', () => {
    expect(epicPlanningOn({ epic_planning: 1 })).toBe(true);
    expect(epicPlanningOn({ epic_planning: null })).toBe(true);
    expect(epicPlanningOn({})).toBe(true);
    expect(epicPlanningOn({ epic_planning: 0 })).toBe(false);
  });

  it('only lets Epic mode or an Orchestrate manager run the epic', () => {
    expect(canRunEpicFromSession({ session_mode: 'scoping' })).toBe(true);
    expect(canRunEpicFromSession({ session_mode: 'orchestrate' })).toBe(true);
    // A stale planning flag after leaving Epic mode does not count.
    expect(canRunEpicFromSession({ session_mode: 'chat' })).toBe(false);
    expect(canRunEpicFromSession({ session_mode: 'scoping', spike_card_id: 'c' })).toBe(false);
    expect(canRunEpicFromSession({ session_mode: 'scoping', deleted_at: 'x' })).toBe(false);
    expect(showEpicPlanningToggle({ session_mode: 'scoping' }, true)).toBe(true);
    expect(showEpicPlanningToggle({ session_mode: 'scoping' }, false)).toBe(false);
    expect(showEpicPlanningToggle({ session_mode: 'orchestrate' }, true)).toBe(false);
    expect(showEpicPlanningToggle({ session_mode: 'chat' }, true)).toBe(false);
  });
});
