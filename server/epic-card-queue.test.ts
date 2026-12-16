import { describe, expect, it, vi } from 'vitest';
import { planQueueAhead, queueEpicCardNext } from './epic-card-queue.js';
import type { KanbanCardRow } from './types.js';

const card = (id: string, priority: string, position: number, extra: object = {}) =>
  ({
    id,
    priority,
    position,
    column_id: 'todo',
    phase_id: 'p11',
    epic_id: 'e1',
    assignee: null,
    ...extra,
  }) as unknown as KanbanCardRow;

describe('planQueueAhead', () => {
  it('takes the best waiting priority and the lowest position', () => {
    const me = card('me', 'medium', 5);
    const others = [card('a', 'high', 1), card('b', 'medium', 2)];
    expect(planQueueAhead(me, [me, ...others], [me, ...others, card('z', 'low', 0)])).toEqual({
      priority: 'high',
      position: -1,
    });
  });

  it('keeps a higher priority than the queue has', () => {
    const me = card('me', 'urgent', 5);
    const others = [card('a', 'high', 1)];
    expect(planQueueAhead(me, [me, ...others], [me, ...others])).toEqual({
      priority: 'urgent',
      position: 0,
    });
  });

  it('changes nothing when the card is already first or alone', () => {
    const me = card('me', 'high', 0);
    expect(planQueueAhead(me, [me, card('a', 'high', 3)], [me, card('a', 'high', 3)])).toBeNull();
    expect(planQueueAhead(me, [me], [me])).toBeNull();
  });
});

describe('queueEpicCardNext', () => {
  it('writes the new priority and position for a To Do card', () => {
    const me = card('me', 'low', 4);
    const ahead = card('a', 'high', 1);
    const stmts = {
      getKanbanCard: { get: vi.fn(() => me) },
      getKanbanCardsByPhase: { all: vi.fn(() => [ahead, me]) },
      getKanbanCardsByEpic: { all: vi.fn(() => []) },
      getKanbanCardsByColumn: { all: vi.fn(() => [ahead, me]) },
      updateKanbanCard: { run: vi.fn() },
      moveKanbanCard: { run: vi.fn() },
    };
    expect(queueEpicCardNext(stmts as never, 'me', 'todo')).toBe(true);
    expect(stmts.updateKanbanCard.run.mock.calls[0][2]).toBe('high');
    expect(stmts.moveKanbanCard.run).toHaveBeenCalledWith('todo', 0, 'me');
  });

  it('leaves a card outside To Do alone', () => {
    const stmts = {
      getKanbanCard: { get: vi.fn(() => card('me', 'low', 4, { column_id: 'doing' })) },
      moveKanbanCard: { run: vi.fn() },
    };
    expect(queueEpicCardNext(stmts as never, 'me', 'todo')).toBe(false);
    expect(stmts.moveKanbanCard.run).not.toHaveBeenCalled();
  });
});
