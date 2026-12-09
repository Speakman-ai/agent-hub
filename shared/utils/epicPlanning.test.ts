import { describe, expect, it } from 'vitest';
import {
  answerStartsEpic,
  canRunEpicFromSession,
  epicPlanningOn,
  isEpicModeSession,
  isStartEpicAsk,
  isStartEpicLabel,
  keepPlanningAnswerText,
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
    const otherQuestion = [
      '```agenthub:ask:answer',
      JSON.stringify({ askId: 'pick-library', answers: { 'Which library?': 'date-fns' } }),
      '```',
    ].join('\n');
    expect(answerStartsEpic(otherQuestion)).toBe(false);
  });

  // The general picker rules tell the agent to mark the first option
  // "(Recommended)". An exact label match missed that answer, so the turn ran
  // with planning still on and the agent said it could not start the epic.
  it('starts the epic when the agent re-emitted the picker with a Recommended label', () => {
    const answer = [
      '```agenthub:ask:answer',
      JSON.stringify({
        askId: 'ask-1xw35qm',
        answers: { 'Ready to start the epic?': 'Start the epic (Recommended)' },
      }),
      '```',
    ].join('\n');
    expect(answerStartsEpic(answer)).toBe(true);
  });
});

describe('start epic picker detection', () => {
  it('matches the label variants an agent writes', () => {
    expect(isStartEpicLabel('Start the epic')).toBe(true);
    expect(isStartEpicLabel('Start the epic (Recommended)')).toBe(true);
    expect(isStartEpicLabel('start the epic.')).toBe(true);
    expect(isStartEpicLabel('Keep planning')).toBe(false);
    expect(isStartEpicLabel(undefined)).toBe(false);
  });

  it('recognizes the picker by ask id or by its Start the epic option', () => {
    expect(isStartEpicAsk({ askId: 'start-epic', questions: [{ options: [] }] })).toBe(true);
    expect(
      isStartEpicAsk({
        askId: 'ask-abc',
        questions: [{ options: [{ label: 'Start the epic (Recommended)' }, { label: 'Wait' }] }],
      }),
    ).toBe(true);
    expect(
      isStartEpicAsk({ askId: 'ask-abc', questions: [{ options: [{ label: 'date-fns' }] }] }),
    ).toBe(false);
  });

  // The card answers only one question, so a picker that bundles the start
  // question with others stays the generic picker and loses no answers.
  it('leaves a picker with other questions to the generic picker', () => {
    const bundled = {
      askId: 'start-epic',
      questions: [
        { options: [{ label: 'main' }, { label: 'develop' }] },
        { options: [{ label: 'Start the epic' }, { label: 'Keep planning' }] },
      ],
    };
    expect(isStartEpicAsk(bundled)).toBe(false);
    expect(isStartEpicAsk({ ...bundled, askId: 'ask-abc' })).toBe(false);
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
    expect(showEpicPlanningToggle({ session_mode: 'scoping' })).toBe(true);
    expect(showEpicPlanningToggle({ session_mode: 'orchestrate' })).toBe(false);
    expect(showEpicPlanningToggle({ session_mode: 'chat' })).toBe(false);
  });
});

describe('keepPlanningAnswerText', () => {
  it('answers the picker with its keep option, which never starts the epic', () => {
    const text = keepPlanningAnswerText({
      askId: 'start-epic',
      questions: [
        {
          question: 'Start the epic?',
          options: [{ label: 'Start the epic' }, { label: 'Keep planning' }],
        },
      ],
    });
    expect(text).toContain('"Start the epic?": "Keep planning"');
    expect(text).toContain('"askId": "start-epic"');
    expect(answerStartsEpic(text)).toBe(false);
  });
});

describe('isEpicModeSession', () => {
  it('is true only for Epic mode sessions', () => {
    expect(isEpicModeSession({ session_mode: 'scoping' })).toBe(true);
    expect(isEpicModeSession({ session_mode: 'orchestrate' })).toBe(false);
    expect(isEpicModeSession({ session_mode: null })).toBe(false);
    expect(isEpicModeSession(null)).toBe(false);
  });
});
