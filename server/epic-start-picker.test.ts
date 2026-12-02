import { describe, expect, it } from 'vitest';
import { answerStartsEpic } from '../shared/utils/epicPlanning.js';
import { extractAskBlocks } from '../shared/utils/extractAskBlocks.js';
import { START_EPIC_PICKER_BLOCK, startEpicPickerToAppend } from './epic-start-picker.js';

interface World {
  session?: Record<string, unknown>;
  epic?: Record<string, unknown>;
  phases?: unknown[];
  cards?: unknown[];
  openSpecs?: number;
  messages?: Array<{ content: string }>;
}

function stmtsFor(w: World) {
  const one = (v: unknown) => ({ get: () => v });
  const all = (v: unknown[]) => ({ all: () => v });
  return {
    getSession: one(w.session),
    getKanbanEpic: one(w.epic),
    getKanbanPhasesByEpic: all(w.phases ?? []),
    getKanbanCardsByEpic: all(w.cards ?? []),
    countOpenKanbanSpecItemsByEpic: one({ n: w.openSpecs ?? 0 }),
    getMessages: all(w.messages ?? []),
  } as unknown as Parameters<typeof startEpicPickerToAppend>[0];
}

// The reported case: the agent created the epic, a phase and four tickets in
// one turn, then ended with a recap and no picker.
const ready: World = {
  session: { id: 's1', session_mode: 'scoping', epic_planning: null, linked_epic_id: 'e1' },
  epic: { id: 'e1', state: 'not_started', manager_session_id: null },
  phases: [{ id: 'p1' }],
  cards: [{ id: 'c1' }, { id: 'c2' }],
  openSpecs: 0,
  messages: [{ content: 'yes' }],
};

const recap = 'I wrote the spec and created the cards.';

describe('startEpicPickerToAppend', () => {
  it('asks to start a ready epic when the agent forgot to', () => {
    expect(startEpicPickerToAppend(stmtsFor(ready), 's1', recap)).toBe(START_EPIC_PICKER_BLOCK);
  });

  it('emits a picker whose first option the server treats as a start answer', () => {
    const { asks } = extractAskBlocks(START_EPIC_PICKER_BLOCK);
    expect(asks).toHaveLength(1);
    const label = asks[0]!.questions[0]!.options[0]!.label;
    const answer = `\`\`\`agenthub:ask:answer\n${JSON.stringify({
      askId: 'start-epic',
      answers: { 'Start the epic?': label },
    })}\n\`\`\``;
    expect(answerStartsEpic(answer)).toBe(true);
  });

  it('does not stack a second picker on a reply that already asks', () => {
    expect(startEpicPickerToAppend(stmtsFor(ready), 's1', START_EPIC_PICKER_BLOCK)).toBeNull();
  });

  it('asks only once per session', () => {
    const asked = { ...ready, messages: [{ content: START_EPIC_PICKER_BLOCK }] };
    expect(startEpicPickerToAppend(stmtsFor(asked), 's1', recap)).toBeNull();
    const answered = {
      ...ready,
      messages: [{ content: '```agenthub:ask:answer\n{"askId":"start-epic","answers":{}}\n```' }],
    };
    expect(startEpicPickerToAppend(stmtsFor(answered), 's1', recap)).toBeNull();
  });

  it.each([
    ['no phase', { phases: [] }],
    ['no ticket', { cards: [] }],
    ['an open spec decision', { openSpecs: 1 }],
    ['a manager already running it', { epic: { id: 'e1', manager_session_id: 'other' } }],
    ['planning off', { session: { ...ready.session, epic_planning: 0 } }],
    ['Build mode', { session: { ...ready.session, session_mode: 'build' } }],
    ['no linked epic', { session: { ...ready.session, linked_epic_id: null } }],
    ['a spike session', { session: { ...ready.session, spike_card_id: 'c9' } }],
  ])('stays quiet with %s', (_label, patch) => {
    expect(startEpicPickerToAppend(stmtsFor({ ...ready, ...patch }), 's1', recap)).toBeNull();
  });
});
