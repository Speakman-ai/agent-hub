import { describe, expect, it } from 'vitest';
import { epicPaneColumns, orderEpicTodo } from './epicBoardColumns';

const columns = [
  { id: 'todo', name: 'To Do' },
  { id: 'progress', name: 'In Progress' },
  { id: 'review', name: 'Review' },
  { id: 'done', name: 'Done' },
  { id: 'cancelled', name: 'Cancelled' },
];

describe('orderEpicTodo', () => {
  it('walks organized phases in order, with blockers before the ticket they hold', () => {
    const ordered = orderEpicTodo({
      orchestrated: true,
      phases: [
        { id: 'store', epic_id: 'epic', position: 0 },
        { id: 'cli', epic_id: 'epic', position: 1 },
      ],
      cards: [
        {
          id: 'docs',
          title: 'Document note removal',
          column_id: 'todo',
          phase_id: 'cli',
          position: 1,
          priority: 'high',
          blockers: [{ id: 'cli', done: false }],
        },
        {
          id: 'cli',
          title: 'Remove a note from the command line',
          column_id: 'todo',
          phase_id: 'cli',
          position: 0,
          priority: 'low',
          blockers: [{ id: 'store', done: false }],
        },
        {
          id: 'store',
          title: 'Remove a note from the store',
          column_id: 'todo',
          phase_id: 'store',
          position: 0,
          priority: 'medium',
        },
      ],
    });
    expect(ordered.map((card) => card.id)).toEqual(['store', 'cli', 'docs']);
  });

  it('does not let a higher priority jump ahead of its blocker in the same phase', () => {
    const ordered = orderEpicTodo({
      orchestrated: true,
      phases: [{ id: 'p', position: 0 }],
      cards: [
        {
          id: 'later',
          title: 'Later',
          column_id: 'todo',
          phase_id: 'p',
          position: 0,
          priority: 'urgent',
          blockers: [{ id: 'first', done: false }],
        },
        {
          id: 'first',
          title: 'First',
          column_id: 'todo',
          phase_id: 'p',
          position: 1,
          priority: 'low',
        },
      ],
    });
    expect(ordered.map((card) => card.id)).toEqual(['first', 'later']);
  });

  it('keeps waiting dependencies in work order after runnable work', () => {
    const ordered = orderEpicTodo({
      orchestrated: true,
      phases: [
        { id: 'p', position: 0 },
        { id: 'next', position: 1 },
      ],
      cards: [
        {
          id: 'child',
          title: 'Child',
          column_id: 'todo',
          phase_id: 'p',
          priority: 'urgent',
          blockers: [{ id: 'blocked', done: false }],
        },
        {
          id: 'blocked',
          title: 'Blocked',
          column_id: 'todo',
          phase_id: 'p',
          priority: 'high',
          blockers: [{ id: 'external', done: false }],
        },
        { id: 'ready', title: 'Ready', column_id: 'todo', phase_id: 'p', priority: 'low' },
        {
          id: 'next-blocked',
          title: 'Next blocked',
          column_id: 'todo',
          phase_id: 'next',
          priority: 'urgent',
          blockers: [{ id: 'blocked', done: false }],
        },
        {
          id: 'next-ready',
          title: 'Next ready',
          column_id: 'todo',
          phase_id: 'next',
          priority: 'low',
        },
      ],
    });
    expect(ordered.map((card) => card.id)).toEqual([
      'ready',
      'blocked',
      'child',
      'next-ready',
      'next-blocked',
    ]);
  });

  it('sorts an unorganized epic by priority, then position', () => {
    const ordered = orderEpicTodo({
      orchestrated: false,
      phases: [
        { id: 'late', position: 1 },
        { id: 'early', position: 0 },
      ],
      cards: [
        { id: 'b', title: 'B', column_id: 'todo', phase_id: 'early', position: 0, priority: 'low' },
        {
          id: 'a',
          title: 'A',
          column_id: 'todo',
          phase_id: 'late',
          position: 5,
          priority: 'urgent',
        },
      ],
    });
    expect(ordered.map((card) => card.id)).toEqual(['a', 'b']);
  });
});

describe('epicPaneColumns', () => {
  it.each([
    ['progress', 'epic', false],
    ['review', 'epic', false],
    ['todo', 'other-epic', false],
    ['done', 'other-epic', true],
  ])('respects a %s blocker in %s (done: %s)', (column, blockerEpic, done) => {
    const result = epicPaneColumns({
      epicId: 'epic',
      orchestrated: true,
      columns,
      phases: [{ id: 'phase', epic_id: 'epic', position: 0 }],
      cards: [
        {
          id: 'blocked',
          title: 'Blocked',
          column_id: 'todo',
          epic_id: 'epic',
          phase_id: 'phase',
          priority: 'urgent',
          blockers: [{ id: 'blocker', done }],
        },
        {
          id: 'ready',
          title: 'Ready',
          column_id: 'todo',
          epic_id: 'epic',
          phase_id: 'phase',
          priority: 'low',
        },
        { id: 'blocker', title: 'Blocker', column_id: column, epic_id: blockerEpic },
      ],
    });
    expect(result.todo.map((card) => card.id)).toEqual(
      done ? ['blocked', 'ready'] : ['ready', 'blocked'],
    );
  });

  it('keeps unresolved blockers even when their cards are absent from the snapshot', () => {
    const result = orderEpicTodo({
      orchestrated: true,
      phases: [],
      cards: [
        {
          id: 'blocked',
          title: 'Blocked',
          column_id: 'todo',
          priority: 'urgent',
          blockers: [{ id: 'external', done: false }],
        },
        { id: 'ready', title: 'Ready', column_id: 'todo', priority: 'low' },
      ],
    });
    expect(result.map((card) => card.id)).toEqual(['ready', 'blocked']);
  });

  it('puts review with in progress, drops cancelled, and keeps done newest first', () => {
    const columnsForEpic = epicPaneColumns({
      epicId: 'epic',
      orchestrated: true,
      columns,
      phases: [],
      cards: [
        { id: 'old', title: 'Old', column_id: 'done', epic_id: 'epic', updated_at: '2026-01-01' },
        { id: 'new', title: 'New', column_id: 'done', epic_id: 'epic', updated_at: '2026-02-01' },
        { id: 'work', title: 'Work', column_id: 'progress', epic_id: 'epic', position: 1 },
        { id: 'rev', title: 'Rev', column_id: 'review', epic_id: 'epic', position: 0 },
        { id: 'drop', title: 'Drop', column_id: 'cancelled', epic_id: 'epic' },
        { id: 'other', title: 'Other', column_id: 'todo', epic_id: 'else' },
      ],
    });
    expect(columnsForEpic.progress.map((card) => card.id)).toEqual(['rev', 'work']);
    expect(columnsForEpic.done.map((card) => card.id)).toEqual(['new', 'old']);
    expect(columnsForEpic.todo).toEqual([]);
  });
});
