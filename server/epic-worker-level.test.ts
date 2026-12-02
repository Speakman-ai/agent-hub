import { describe, expect, it } from 'vitest';
import type { KanbanCardRow, KanbanEpicRow, KanbanPhaseRow, Project } from './types.js';
import {
  epicDispatchScope,
  epicWorkerFinalizeLevel,
  epicWorkerLevelsForManager,
} from './epic-worker-level.js';

const epic = {
  id: 'epic-1',
  board_id: 'board-1',
  autonomous: 1,
  autonomous_send_it: 0,
  autonomous_max_concurrent: 3,
  autonomous_model: null,
} as unknown as KanbanEpicRow;

function phase(id: string, sendIt: number, running = 1): KanbanPhaseRow {
  return {
    id,
    epic_id: epic.id,
    autonomous_send_it: sendIt,
    autonomous_running: running,
    autonomous_max_concurrent: 2,
    autonomous_model: null,
  } as unknown as KanbanPhaseRow;
}

function card(id: string, extra: Partial<KanbanCardRow> = {}): KanbanCardRow {
  return { id, title: `Card ${id}`, epic_id: epic.id, phase_id: null, ...extra } as KanbanCardRow;
}

function stmtsFor(opts: {
  managed?: KanbanEpicRow | null;
  cards: KanbanCardRow[];
  phases: KanbanPhaseRow[];
}) {
  return {
    getEpicByManagerSession: { get: () => opts.managed ?? undefined },
    getKanbanBoardById: { get: () => ({ id: 'board-1', project_id: 'shop' }) },
    getKanbanCardsByEpic: { all: () => opts.cards },
    getKanbanPhase: { get: (id: string) => opts.phases.find((p) => p.id === id) },
  } as never;
}

const findProject = (autoMerge: boolean) => (id: string) =>
  ({ id, githubWorkflow: { autoMerge } }) as unknown as Project;

describe('epic worker level', () => {
  it("takes the running phase's Auto Merge, else the epic's", () => {
    expect(epicDispatchScope(epic, phase('ph', 1)).dispatchEpic.autonomous_send_it).toBe(1);
    expect(epicDispatchScope(epic, phase('ph', 1, 0)).dispatchEpic.autonomous_send_it).toBe(0);
  });

  it('runs at Build and Push unless Auto Merge or project auto-merge is on', () => {
    expect(epicWorkerFinalizeLevel({ autonomous_send_it: 1 }, null)).toBe('merge');
    expect(epicWorkerFinalizeLevel({ autonomous_send_it: 0 }, { autoMerge: true })).toBe('merge');
    expect(epicWorkerFinalizeLevel({ autonomous_send_it: 0 }, { autoMerge: false })).toBe('push');
  });

  it("lists each card's level for the epic's manager chat", () => {
    const stmts = stmtsFor({
      managed: epic,
      phases: [phase('ship', 1), phase('slow', 0)],
      cards: [
        card('a', { phase_id: 'ship' }),
        card('b', { phase_id: 'slow' }),
        card('c', { phase_id: 'ship', card_kind: 'spike' }),
      ],
    });
    expect(epicWorkerLevelsForManager(stmts, 'mgr', findProject(false))).toEqual({
      a: 'merge',
      b: 'push',
      c: 'manual',
    });
  });

  it('is null for a chat that manages no epic', () => {
    const stmts = stmtsFor({ managed: null, cards: [], phases: [] });
    expect(epicWorkerLevelsForManager(stmts, 'chat', findProject(true))).toBeNull();
  });
});
