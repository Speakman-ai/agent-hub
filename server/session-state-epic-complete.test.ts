import { describe, expect, it } from 'vitest';
import { getStmts } from './db.js';
import { computeSessionState, recomputeSessionState } from './session-state.js';

function seedEpic(prefix: string, cardCount: number) {
  const stmts = getStmts();
  const board = `${prefix}-board`;
  stmts.createKanbanBoard.run(board, `${prefix}-proj`, 'Board', prefix.toUpperCase());
  const cols = { todo: `${prefix}-todo`, done: `${prefix}-done`, cancelled: `${prefix}-cancel` };
  stmts.createKanbanColumn.run(cols.todo, board, 'To Do', 0, '#888');
  stmts.createKanbanColumn.run(cols.done, board, 'Done', 1, '#888');
  stmts.createKanbanColumn.run(cols.cancelled, board, 'Cancelled', 2, '#888');
  const epic = `${prefix}-epic`;
  stmts.createKanbanEpic.run(epic, board, 'Epic', null, '#888', 0, null);
  const manager = `${prefix}-manager`;
  stmts.createSession.run(manager, `${prefix}-agent`, 'Manager', 'claude-code', 'm', 1, 0, 1);
  stmts.setEpicManagerSession.run(manager, epic);
  const cards: string[] = [];
  for (let i = 0; i < cardCount; i++) {
    const card = `${prefix}-card-${i}`;
    const worker = `${prefix}-worker-${i}`;
    stmts.createSession.run(worker, `${prefix}-agent`, `W${i}`, 'claude-code', 'm', 1, 0, 1);
    stmts.createKanbanCard.run(
      card,
      cols.todo,
      board,
      `Card ${i}`,
      null,
      'medium',
      null,
      null,
      worker,
      null,
      null,
      null,
      i,
    );
    stmts.updateKanbanCardEpic.run(epic, card);
    cards.push(card);
  }
  return { stmts, cols, manager, cards };
}

describe('epic manager session reads epic_complete once every ticket is Done', () => {
  it('stays unfinished until the last card lands in Done', () => {
    const { stmts, cols, manager, cards } = seedEpic('ec1', 2);
    expect(computeSessionState(stmts, manager)).toBe('waiting_for_user_input');
    stmts.moveKanbanCard.run(cols.done, 0, cards[0]);
    expect(computeSessionState(stmts, manager)).toBe('waiting_for_user_input');
    stmts.moveKanbanCard.run(cols.done, 1, cards[1]);
    expect(computeSessionState(stmts, manager)).toBe('epic_complete');
  });

  it('ignores cancelled cards but needs at least one Done card', () => {
    const { stmts, cols, manager, cards } = seedEpic('ec2', 2);
    stmts.moveKanbanCard.run(cols.cancelled, 0, cards[0]);
    expect(computeSessionState(stmts, manager)).toBe('waiting_for_user_input');
    stmts.moveKanbanCard.run(cols.done, 1, cards[1]);
    expect(computeSessionState(stmts, manager)).toBe('epic_complete');
  });

  it('a live turn on the manager still reads as working', () => {
    const { stmts, cols, manager, cards } = seedEpic('ec3', 1);
    stmts.moveKanbanCard.run(cols.done, 0, cards[0]);
    stmts.insertActiveTask.run(manager, 'msg', 'agent', null, 'go', 'claude-code', 'm');
    expect(computeSessionState(stmts, manager)).toBe('working');
  });

  it('a worker card landing in Done pushes the manager state live', () => {
    const { stmts, cols, manager, cards } = seedEpic('ec4', 1);
    const events: any[] = [];
    stmts.moveKanbanCard.run(cols.done, 0, cards[0]);
    recomputeSessionState(stmts, 'ec4-worker-0', { broadcast: (m) => events.push(m) });
    expect(events.map((e) => [e.sessionId, e.state])).toEqual([
      ['ec4-worker-0', 'merged'],
      [manager, 'epic_complete'],
    ]);
    expect((stmts.getSession.get(manager) as any).state).toBe('epic_complete');
  });
});
