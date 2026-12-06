import { describe, it, expect } from 'vitest';
import { pinEpicWorkersToPreviousBase } from './epic-base-pin.js';

function fixture() {
  const sessions: Record<
    string,
    { id: string; pr_base_branch: string | null; deleted_at?: string | null }
  > = {
    running: { id: 'running', pr_base_branch: null },
    ownTarget: { id: 'ownTarget', pr_base_branch: 'feature/mine' },
    finished: { id: 'finished', pr_base_branch: null },
    cardOverride: { id: 'cardOverride', pr_base_branch: null },
  };
  const cards = [
    { id: 'c1', session_id: 'running', column_id: 'prog', pr_base_branch: null },
    { id: 'c2', session_id: 'ownTarget', column_id: 'prog', pr_base_branch: null },
    { id: 'c3', session_id: 'finished', column_id: 'done', pr_base_branch: null },
    { id: 'c4', session_id: 'cardOverride', column_id: 'prog', pr_base_branch: 'release' },
    { id: 'c5', session_id: null, column_id: 'todo', pr_base_branch: null },
  ];
  const stmts = {
    getKanbanColumns: {
      all: () => [
        { id: 'todo', name: 'To Do' },
        { id: 'prog', name: 'In Progress' },
        { id: 'done', name: 'Done' },
      ],
    },
    getKanbanCardsByEpic: { all: () => cards },
    getSession: { get: (id: string) => sessions[id] },
    pinSessionPrBaseBranch: {
      run: (base: string, id: string) => {
        const s = sessions[id]!;
        if (s.pr_base_branch) return { changes: 0 };
        s.pr_base_branch = base;
        return { changes: 1 };
      },
    },
  } as never;
  return { stmts, sessions };
}

const epic = { id: 'e1', board_id: 'b1' };

describe('pinEpicWorkersToPreviousBase', () => {
  it('pins the old base only on running workers that follow the epic', () => {
    const { stmts, sessions } = fixture();
    expect(pinEpicWorkersToPreviousBase(stmts, epic, 'main')).toEqual(['running']);
    expect(sessions.running!.pr_base_branch).toBe('main');
    expect(sessions.ownTarget!.pr_base_branch).toBe('feature/mine');
    expect(sessions.finished!.pr_base_branch).toBeNull();
    expect(sessions.cardOverride!.pr_base_branch).toBeNull();
  });

  it('pins nothing when the old base is unknown', () => {
    const { stmts, sessions } = fixture();
    expect(pinEpicWorkersToPreviousBase(stmts, epic, null)).toEqual([]);
    expect(sessions.running!.pr_base_branch).toBeNull();
  });
});
