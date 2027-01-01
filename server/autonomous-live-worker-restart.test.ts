/**
 * The live-worker check in autonomous dispatch has to hold across a Hub
 * restart. A person unassigns a card whose worker is running (the unassign
 * route clears the card's assignee and session link but leaves the worker) and
 * drags it back to To Do. Before the restart the module remembered the worker;
 * after it, only durable state can say the resumed worker is still on the card.
 *
 * A restart here is `vi.resetModules()` plus a fresh import of `db.js` and
 * `autonomous.js`: new module state over the same SQLite file.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { AppConfig, ChatMessage, Project } from './types.js';

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
  schedule: vi.fn(() => ({ stop: vi.fn() })),
}));
vi.mock('./session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./session-ownership.js')>();
  return {
    ...real,
    setSessionOwner: vi.fn(),
    resolveAutonomousOwnerUserId: vi.fn(() => 'restart-operator'),
  };
});
vi.mock('./replays/replay-context-loader.js', () => ({
  loadCardReplayContext: vi.fn(async () => null),
}));
vi.mock('./card-attachments.js', () => ({
  loadCardUploadAttachments: vi.fn(async () => []),
}));

type AutonomousModule = typeof import('./autonomous.js');
type DbModule = typeof import('./db.js');
type EpicManagerPort = import('./autonomous.js').EpicManagerPort;

interface Hub {
  db: DbModule;
  autonomous: AutonomousModule;
  /** Stands in for `activeProcesses`: sessions with a CLI turn in flight. */
  active: Map<string, unknown>;
  /** Cards the tick offered to the manager. */
  offered: string[];
}

interface Board {
  project: Project;
  epicId: string;
  cardId: string;
  todoColId: string;
  inProgressColId: string;
}

function makeManager(offered: string[]): EpicManagerPort {
  return {
    async offerReady({ ready }) {
      for (const offer of ready) offered.push(offer.card.id);
    },
    hasLiveManager: () => true,
    liveOffers: () => [],
    withdrawOffer: () => {},
    isOffered: () => false,
    isHeld: () => false,
    isAwaitingDecision: () => false,
    isAtRetryCap: () => false,
    noteWorkerStarted: () => {},
    handOver: () => false,
    noteWorkerEvent: () => {},
    kickoff: () => null,
    pause: () => {},
    noteRetryCapRefusal: () => {},
    noteOffersHeld: () => {},
    observeCards: () => {},
  };
}

/** Boots a Hub over the shared database. `active` carries over resumed sessions. */
async function bootHub(board: Board | null, active: Map<string, unknown>): Promise<Hub> {
  vi.resetModules();
  const db = await import('./db.js');
  const autonomous = await import('./autonomous.js');
  const offered: string[] = [];
  autonomous.initAutonomous({
    stmts: db.getStmts(),
    broadcast: () => {},
    findProject: (id: string) => (board && board.project.id === id ? board.project : undefined),
    findAgent: () => null,
    handleChat: (_ws: unknown, msg: ChatMessage) => {
      // The worker's turn runs until the test ends it.
      if (msg.sessionId) active.set(msg.sessionId, {});
      return new Promise<void>(() => {});
    },
    prepareSessionEnv: async () => {},
    handleCancel: () => {},
    getActiveProcesses: () => active,
    getProjects: () => (board ? [board.project] : []),
    getConfig: () => ({ engineValidModels: {}, engineDefaultModels: {} }) as unknown as AppConfig,
    getGhAuthenticatedUser: () => null,
    getDb: () => db.getDb(),
    epicManager: makeManager(offered),
  });
  return { db, autonomous, active, offered };
}

function buildBoard(hub: Hub): Board {
  const stmts = hub.db.getStmts();
  const sql = hub.db.getDb();
  const projectId = `restart-${uuidv4().slice(0, 8)}`;
  const project = {
    id: projectId,
    name: 'Restart',
    cwd: '/tmp',
    ahw: '',
    agents: [
      { id: 'restart-lead', name: 'Lead', role: 'lead', engine: 'claude-code' },
      { id: 'restart-dev', name: 'Dev', role: 'dev', engine: 'claude-code' },
    ],
  } as unknown as Project;
  const boardId = uuidv4();
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'RS');
  const cols: Record<string, string> = {};
  ['To Do', 'In Progress', 'Review', 'Done'].forEach((name, i) => {
    const id = uuidv4();
    stmts.createKanbanColumn.run(id, boardId, name, i, '#888888');
    cols[name] = id;
  });
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, boardId, 'Restart epic', '', '#888888', 0, null);
  sql
    .prepare(
      'UPDATE kanban_epics SET autonomous = 1, autonomous_max_concurrent = 2, autonomous_enabled_by = ? WHERE id = ?',
    )
    .run('restart-operator', epicId);
  const cardId = uuidv4();
  stmts.createKanbanCard.run(
    cardId,
    cols['To Do'],
    boardId,
    'Build the thing',
    '',
    'medium',
    null,
    '',
    null,
    null,
    null,
    null,
    0,
  );
  sql
    .prepare("UPDATE kanban_cards SET epic_id = ?, card_kind = 'task' WHERE id = ?")
    .run(epicId, cardId);
  return {
    project,
    epicId,
    cardId,
    todoColId: cols['To Do'],
    inProgressColId: cols['In Progress'],
  };
}

/** What the unassign route does, followed by the person dragging the card to To Do. */
function unassignToTodo(hub: Hub, board: Board): void {
  hub.db
    .getDb()
    .prepare('UPDATE kanban_cards SET assignee = NULL, session_id = NULL WHERE id = ?')
    .run(board.cardId);
  hub.db.getStmts().moveKanbanCard.run(board.todoColId, 0, board.cardId);
}

function forward(hub: Hub, board: Board) {
  return hub.autonomous.spawnEpicWorkerForCard({
    projectId: board.project.id,
    cardId: board.cardId,
    ownerUserId: 'restart-operator',
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Starts a worker, then restarts the Hub. `resumed` decides whether the worker comes back. */
async function startThenRestart(
  resumed: boolean,
): Promise<{ hub: Hub; board: Board; sessionId: string }> {
  const before = await bootHub(null, new Map());
  const board = buildBoard(before);
  const beforeActive = new Map<string, unknown>();
  const first = await bootHub(board, beforeActive);
  const started = forward(first, board);
  expect(started.status).toBe('started');
  if (started.status !== 'started') throw new Error('first worker did not start');
  await flush();
  expect(beforeActive.has(started.sessionId)).toBe(true);

  // After the restart boot recovery resumes the interrupted turn, so the same
  // session has a CLI turn again; a worker that had finished has none.
  const after = new Map<string, unknown>();
  if (resumed) after.set(started.sessionId, {});
  const hub = await bootHub(board, after);
  return { hub, board, sessionId: started.sessionId };
}

/**
 * The worker's turn was in flight when the Hub went down: its `active_tasks`
 * row survives the restart. Boot recovery then deletes the row and resumes the
 * turn after a delay, during which nothing in memory says the session is busy.
 */
async function restartMidTurn(): Promise<{ hub: Hub; board: Board; sessionId: string }> {
  const { hub, board, sessionId } = await startThenRestart(false);
  hub.db
    .getStmts()
    .insertActiveTask.run(
      sessionId,
      uuidv4(),
      'restart-dev',
      null,
      'Build it',
      'claude-code',
      null,
    );
  return { hub, board, sessionId };
}

async function recoverOrphans(
  hub: Hub,
  handleChat: (ws: unknown, msg: ChatMessage) => Promise<void>,
): Promise<string[]> {
  const orphaned = await import('./orphaned-tasks.js');
  const toResume = orphaned.reconcileOrphanedTasks({
    stmts: hub.db.getStmts(),
    saveErrorMessage: () => 'error',
    listKilledShells: () => [],
  });
  orphaned.scheduleOrphanResumes(toResume, {
    stmts: hub.db.getStmts(),
    handleChat,
    broadcast: () => {},
    isTurnRunning: (sessionId) => hub.active.has(sessionId),
    drainQueue: () => {},
    autoStartFinalize: async () => {},
    restartFinalizeRun: async () => {},
    noteFinalizeNotRestarted: () => {},
  });
  return toResume.map((r) => r.sessionId);
}

describe('autonomous live-worker check across a Hub restart', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('refuses a second worker on an unassigned card whose resumed worker still runs', async () => {
    const { hub, board } = await startThenRestart(true);
    unassignToTodo(hub, board);

    await hub.autonomous.runAutonomousLoopForEpic(board.project.id, board.epicId);
    expect(hub.offered).not.toContain(board.cardId);

    const second = forward(hub, board);
    expect(second.status).toBe('refused');
    if (second.status === 'refused') expect(second.error).toMatch(/still running/);
    const workers = hub.db
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE worker_card_id = ?')
      .get(board.cardId) as { n: number };
    expect(workers.n).toBe(1);
  });

  it('counts a worker whose first turn waits for its acceptance cases as live', async () => {
    const { hub, board, sessionId } = await startThenRestart(false);
    const holds = await import('./session-case-holds.js');
    holds.holdSessionForCases(sessionId, 'm1', {});
    unassignToTodo(hub, board);
    const second = forward(hub, board);
    expect(second.status).toBe('refused');
    if (second.status === 'refused') expect(second.error).toMatch(/still running/);
  });

  it("starts a worker with the project's approval of acceptance cases", async () => {
    const hub = await bootHub(null, new Map());
    const board = buildBoard(hub);
    const booted = await bootHub(board, new Map());
    const { setCaseApprovalDefaultLookup } = await import('./case-approval-default.js');
    setCaseApprovalDefaultLookup(() => ({ acceptanceCasesApproval: 'auto' }));
    const started = forward(booted, board);
    if (started.status !== 'started') throw new Error('the worker did not start');
    const row = booted.db.getStmts().getSession.get(started.sessionId) as Record<string, unknown>;
    expect(row.acceptance_case_approval).toBe('auto');
  });

  it('starts a worker again once the old worker ended, so the card is not stranded', async () => {
    const { hub, board } = await startThenRestart(false);
    unassignToTodo(hub, board);

    await hub.autonomous.runAutonomousLoopForEpic(board.project.id, board.epicId);
    expect(hub.offered).toContain(board.cardId);

    const second = forward(hub, board);
    expect(second.status).toBe('started');
  });

  describe('during the boot resume delay', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('refuses a second worker while the interrupted worker waits to resume', async () => {
      const { hub, board, sessionId } = await restartMidTurn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const resumed: string[] = [];
      const ids = await recoverOrphans(hub, (_ws, msg) => {
        if (msg.sessionId) {
          resumed.push(msg.sessionId);
          hub.active.set(msg.sessionId, {});
        }
        return new Promise<void>(() => {});
      });
      expect(ids).toEqual([sessionId]);
      unassignToTodo(hub, board);

      await hub.autonomous.runAutonomousLoopForEpic(board.project.id, board.epicId);
      expect(hub.offered).not.toContain(board.cardId);
      const second = forward(hub, board);
      expect(second.status).toBe('refused');
      if (second.status === 'refused') expect(second.error).toMatch(/still running/);

      await vi.advanceTimersByTimeAsync(5000);
      expect(resumed).toEqual([sessionId]);
      expect(forward(hub, board).status).toBe('refused');
    });

    it('frees the card when the resume fails', async () => {
      const { hub, board } = await restartMidTurn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await recoverOrphans(hub, async () => {
        throw new Error('worktree is gone');
      });
      unassignToTodo(hub, board);
      expect(forward(hub, board).status).toBe('refused');

      await vi.advanceTimersByTimeAsync(5000);
      expect(forward(hub, board).status).toBe('started');
    });

    it('frees the card when the resume returns without starting a turn', async () => {
      const { hub, board } = await restartMidTurn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await recoverOrphans(hub, async () => {});
      unassignToTodo(hub, board);

      await vi.advanceTimersByTimeAsync(5000);
      expect(forward(hub, board).status).toBe('started');
    });

    it('does not hold a card whose session boot recovery gave up on', async () => {
      const { hub, board, sessionId } = await restartMidTurn();
      hub.db
        .getDb()
        .prepare('UPDATE sessions SET resume_attempts = 99 WHERE id = ?')
        .run(sessionId);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const ids = await recoverOrphans(hub, async () => {});
      expect(ids).toEqual([]);
      unassignToTodo(hub, board);

      expect(forward(hub, board).status).toBe('started');
    });

    it('still dispatches when no turn was interrupted', async () => {
      const { hub, board } = await startThenRestart(false);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const ids = await recoverOrphans(hub, async () => {});
      expect(ids).toEqual([]);
      unassignToTodo(hub, board);

      await hub.autonomous.runAutonomousLoopForEpic(board.project.id, board.epicId);
      expect(hub.offered).toContain(board.cardId);
      expect(forward(hub, board).status).toBe('started');
    });
  });
});
