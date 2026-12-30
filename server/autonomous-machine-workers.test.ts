/**
 * Epic workers on the epic starter's machine: dispatch creates desktop-run
 * workers there, waits (never falls back to the cloud) while the machine
 * cannot take one, honors a per-machine cap across epics, and marks a worker
 * done at Build level as waiting for Finalize.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type {
  AppConfig,
  ChatMessage,
  KanbanCardRow,
  KanbanEpicRow,
  Project,
  SessionRow,
} from './types.js';
import type { EpicManagerPort, EpicWorkerEvent } from './autonomous.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from './desktop-runner/registry.js';

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
  schedule: vi.fn(() => ({ stop: vi.fn() })),
}));
// The real resolver also checks the user exists; these users live only here.
vi.mock('./session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./session-ownership.js')>();
  return {
    ...real,
    resolveAutonomousOwnerUserId: vi.fn(
      (_card: unknown, epic: { autonomous_enabled_by?: string | null } | null) =>
        epic?.autonomous_enabled_by ?? null,
    ),
  };
});
const creds = vi.hoisted(() => ({ missing: false }));
vi.mock('./per-user-cli-spawn.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./per-user-cli-spawn.js')>();
  return {
    ...real,
    assertEngineCredsOrThrow: (engine: string, userId: string | null) => {
      if (creds.missing) throw new real.EngineAuthRequiredError(engine as never, userId);
    },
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

let db: DbModule;
let autonomous: AutonomousModule;
const registry = new DesktopRunnerRegistry();
let registration: RunnerRegistration | null = null;
let chats: ChatMessage[] = [];
let prepared: string[] = [];
let offered: string[] = [];
let events: EpicWorkerEvent[] = [];
let members = new Set<string>();
let projects: Project[] = [];

const manager: EpicManagerPort = {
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
  noteWorkerEvent: (_epicId, event) => {
    events.push(event);
  },
  kickoff: () => null,
  pause: () => {},
  noteRetryCapRefusal: () => {},
  noteOffersHeld: () => {},
  observeCards: () => {},
};

beforeAll(async () => {
  db = await import('./db.js');
  autonomous = await import('./autonomous.js');
  autonomous.initAutonomous({
    stmts: db.getStmts(),
    broadcast: () => {},
    findProject: (id: string) => projects.find((p) => p.id === id),
    findAgent: () => null,
    handleChat: async (_ws: unknown, msg: ChatMessage) => {
      chats.push(msg);
    },
    prepareSessionEnv: async (sessionId: string) => {
      prepared.push(sessionId);
    },
    handleCancel: () => {},
    getActiveProcesses: () => new Map(),
    getProjects: () => projects,
    getConfig: () =>
      ({
        engineValidModels: {},
        engineDefaultModels: {},
        desktopWorkerSessionCap: 2,
      }) as unknown as AppConfig,
    getGhAuthenticatedUser: () => null,
    getDb: () => db.getDb(),
    epicManager: manager,
    desktopRunnerRegistry: registry,
    isUserMember: (userId: string) => members.has(userId),
  });
});

beforeEach(() => {
  creds.missing = false;
  chats = [];
  prepared = [];
  offered = [];
  events = [];
  members = new Set(['alice', 'bob']);
});

afterEach(() => {
  registration?.unregister();
  registration = null;
});

interface Board {
  project: Project;
  boardId: string;
  cols: Record<string, string>;
}

function buildBoard(): Board {
  const stmts = db.getStmts();
  const projectId = `mw-${uuidv4().slice(0, 8)}`;
  const project = {
    id: projectId,
    name: 'Machine workers',
    cwd: '/tmp',
    ahw: '',
    agents: [
      { id: `${projectId}-lead`, name: 'Lead', role: 'lead', engine: 'claude-code' },
      { id: `${projectId}-dev`, name: 'Dev', role: 'dev', engine: 'claude-code' },
    ],
  } as unknown as Project;
  projects.push(project);
  const boardId = uuidv4();
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'MW');
  const cols: Record<string, string> = {};
  ['To Do', 'In Progress', 'Review', 'Done'].forEach((name, i) => {
    const id = uuidv4();
    stmts.createKanbanColumn.run(id, boardId, name, i, '#888888');
    cols[name] = id;
  });
  return { project, boardId, cols };
}

function addEpic(
  board: Board,
  opts: { startedBy: string; target?: { userId: string; machineId: string } | null; cap?: number },
): string {
  const stmts = db.getStmts();
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, board.boardId, 'Epic', '', '#888888', 0, null);
  db.getDb()
    .prepare(
      'UPDATE kanban_epics SET autonomous = 1, autonomous_max_concurrent = ?, autonomous_enabled_by = ? WHERE id = ?',
    )
    .run(opts.cap ?? 5, opts.startedBy, epicId);
  if (opts.target) {
    stmts.setEpicRunTarget.run(opts.target.machineId, 'Alice Mac', opts.target.userId, epicId);
  }
  return epicId;
}

function addCard(board: Board, epicId: string, title = 'Build it'): string {
  const stmts = db.getStmts();
  const cardId = uuidv4();
  stmts.createKanbanCard.run(
    cardId,
    board.cols['To Do'],
    board.boardId,
    title,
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
  db.getDb()
    .prepare("UPDATE kanban_cards SET epic_id = ?, card_kind = 'task' WHERE id = ?")
    .run(epicId, cardId);
  return cardId;
}

function connect(
  board: Board,
  opts: {
    linked?: boolean;
    workerSessionCap?: number;
    automatedTurns?: boolean;
    machineId?: string;
  } = {},
): void {
  registration?.unregister();
  registration = registry.register(
    {
      userId: 'alice',
      machineId: opts.machineId ?? 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders:
        opts.linked === false ? [] : [{ remoteProjectId: board.project.id, folderName: 'repo' }],
      capabilities: ['turn-access'],
      ...(opts.workerSessionCap ? { workerSessionCap: opts.workerSessionCap } : {}),
      ...(opts.automatedTurns === false ? { automatedTurns: false } : {}),
    },
    { send: () => true, close: () => {} },
  );
}

const card = (id: string) => db.getStmts().getKanbanCard.get(id) as KanbanCardRow;
const epicRow = (id: string) => db.getStmts().getKanbanEpic.get(id) as KanbanEpicRow;
const session = (id: string) => db.getStmts().getSession.get(id) as SessionRow;

function start(board: Board, cardId: string, ownerUserId = 'alice') {
  return autonomous.spawnEpicWorkerForCard({
    projectId: board.project.id,
    cardId,
    ownerUserId,
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('epic workers on the starter’s machine', () => {
  it('starts a desktop-run worker there, owned by the starter, sent as phase dispatch', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-1' },
    });
    const cardId = addCard(board, epicId);
    connect(board);

    const started = start(board, cardId);
    expect(started.status).toBe('started');
    if (started.status !== 'started') return;
    await flush();

    const row = session(started.sessionId);
    expect(row.runner_kind).toBe('desktop');
    expect(row.runner_machine_id).toBe('mac-1');
    expect(row.owner_user_id).toBe('alice');
    expect(Number(row.use_worktree)).toBe(0);
    expect(card(cardId).session_id).toBe(started.sessionId);
    // The laptop sets up its own worktree; the Hub prepares nothing.
    expect(prepared).not.toContain(started.sessionId);
    const turn = chats.find((m) => m.sessionId === started.sessionId);
    expect(turn?._desktopTurnSource).toMatchObject({
      kind: 'phase-dispatch',
      actingForUserId: 'alice',
    });
  });

  it('runs a cloud epic’s workers in the cloud', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, { startedBy: 'alice' });
    const cardId = addCard(board, epicId);
    const started = start(board, cardId);
    expect(started.status).toBe('started');
    if (started.status !== 'started') return;
    expect(session(started.sessionId).runner_kind ?? null).toBeNull();
  });

  it('waits while the machine is offline, says why, and resumes when it connects', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-1' },
    });
    const cardId = addCard(board, epicId);

    const refused = start(board, cardId);
    expect(refused).toMatchObject({ status: 'refused', code: 'machine_wait' });
    // No cloud fallback: the card stays in To Do with no session.
    expect(card(cardId).column_id).toBe(board.cols['To Do']);
    expect(card(cardId).session_id ?? null).toBeNull();
    expect(card(cardId).machine_wait).toMatch(/^Waiting for Alice Mac: it is offline/);

    events = [];
    db.getStmts().setEpicRunTargetWait.run(null, epicId, null);
    await autonomous.runAutonomousLoopForEpic(board.project.id, epicId);
    await autonomous.runAutonomousLoopForEpic(board.project.id, epicId);
    expect(offered).toEqual([]);
    expect(epicRow(epicId).run_target_wait).toMatch(/^Waiting for Alice Mac/);
    // The manager hears it once, not on every tick.
    expect(events.filter((e) => e.kind === 'machine_wait')).toHaveLength(1);

    connect(board);
    await autonomous.runAutonomousLoopForEpic(board.project.id, epicId);
    expect(offered).toEqual([cardId]);
    expect(epicRow(epicId).run_target_wait ?? null).toBeNull();
    expect(card(cardId).machine_wait ?? null).toBeNull();
  });

  it('waits with a link reason when no folder on the machine is linked to the project', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-1' },
    });
    const cardId = addCard(board, epicId);
    connect(board, { linked: false });
    expect(start(board, cardId)).toMatchObject({ status: 'refused', code: 'machine_wait' });
    expect(card(cardId).machine_wait).toMatch(/Link or clone the project/);
  });

  it('holds the per-machine cap across two epics and frees a slot when a worker is done', async () => {
    const board = buildBoard();
    // Its own machine: workers other tests left In Progress run on mac-1.
    const target = { userId: 'alice', machineId: 'mac-cap' };
    const epicA = addEpic(board, { startedBy: 'alice', target });
    const epicB = addEpic(board, { startedBy: 'alice', target });
    const cardA = addCard(board, epicA, 'A');
    const cardB = addCard(board, epicB, 'B');
    connect(board, { workerSessionCap: 1, machineId: 'mac-cap' });

    const first = start(board, cardA);
    expect(first).toMatchObject({ status: 'started' });
    if (first.status !== 'started') return;
    const second = start(board, cardB);
    expect(second).toMatchObject({ status: 'refused', code: 'machine_wait' });
    expect(card(cardB).machine_wait).toMatch(/already running 1 worker session, its limit/);

    // The epic's own cap still applies on top: epic B is not at its cap.
    db.getStmts().updateSessionFinalizeAutomation.run('manual', first.sessionId);
    autonomous.noteDesktopWorkerTurnOutcome(first.sessionId, { status: 'completed' }, null);
    expect(card(cardA).machine_wait).toBe(
      'Work done on Alice Mac, waiting for Finalize. Open the worker session and press Finalize.',
    );
    expect(events.some((e) => e.kind === 'finalize_wait' && e.cardId === cardA)).toBe(true);

    expect(start(board, cardB).status).toBe('started');
  });

  it('keeps a dropped and resumed worker in the machine cap until its work is done', () => {
    const board = buildBoard();
    const target = { userId: 'alice', machineId: 'mac-resume' };
    const epicId = addEpic(board, { startedBy: 'alice', target });
    const first = addCard(board, epicId, 'first');
    const second = addCard(board, epicId, 'second');
    connect(board, { workerSessionCap: 1, machineId: 'mac-resume' });
    const started = start(board, first);
    if (started.status !== 'started') throw new Error('not started');
    db.getStmts().updateSessionFinalizeAutomation.run('manual', started.sessionId);

    // The machine drops mid-turn: the worker waits but still holds its slot.
    autonomous.noteDesktopWorkerTurnOutcome(
      started.sessionId,
      { status: 'failed', disconnected: true },
      null,
    );
    expect(card(first).machine_wait_kind).toBe('disconnected');
    expect(start(board, second)).toMatchObject({ status: 'refused', code: 'machine_wait' });

    // It reconnects and the owner continues the session: the wait clears and
    // the running turn still holds the slot.
    autonomous.noteDesktopWorkerTurnStart(started.sessionId, null);
    expect(card(first).machine_wait ?? null).toBeNull();
    expect(start(board, second)).toMatchObject({ status: 'refused', code: 'machine_wait' });

    // Done on the machine: the slot frees for the next card.
    autonomous.noteDesktopWorkerTurnOutcome(started.sessionId, { status: 'completed' }, null);
    expect(card(first).machine_wait_kind).toBe('finalize');
    expect(start(board, second).status).toBe('started');
  });

  it('gives one free slot to only one of two finished workers resuming at once', () => {
    const board = buildBoard();
    const target = { userId: 'alice', machineId: 'mac-race' };
    const epicId = addEpic(board, { startedBy: 'alice', target });
    const cardA = addCard(board, epicId, 'A');
    const cardB = addCard(board, epicId, 'B');
    connect(board, { workerSessionCap: 2, machineId: 'mac-race' });
    const a = start(board, cardA);
    const b = start(board, cardB);
    if (a.status !== 'started' || b.status !== 'started') throw new Error('not started');
    for (const id of [a.sessionId, b.sessionId]) {
      db.getStmts().updateSessionFinalizeAutomation.run('manual', id);
      autonomous.noteDesktopWorkerTurnOutcome(id, { status: 'completed' }, null);
    }
    connect(board, { workerSessionCap: 1, machineId: 'mac-race' });

    // Both pass the early read; the reservation at turn start decides.
    expect(autonomous.desktopWorkerTurnRefusal(a.sessionId, null)).toBeNull();
    expect(autonomous.desktopWorkerTurnRefusal(b.sessionId, null)).toBeNull();
    const first = autonomous.noteDesktopWorkerTurnStart(a.sessionId, null);
    const second = autonomous.noteDesktopWorkerTurnStart(b.sessionId, null);
    expect('restore' in first).toBe(true);
    expect(second).toMatchObject({ refused: expect.stringMatching(/its limit/) });
    expect(card(cardB).machine_wait_kind).toBe('finalize');

    // A's turn never starts: its slot goes back and B may take it.
    if ('restore' in first) first.restore?.();
    expect(card(cardA).machine_wait_kind).toBe('finalize');
    expect('restore' in autonomous.noteDesktopWorkerTurnStart(b.sessionId, null)).toBe(true);
  });

  it('holds a finished worker that would resume onto a full machine', () => {
    const board = buildBoard();
    const target = { userId: 'alice', machineId: 'mac-reuse' };
    const epicId = addEpic(board, { startedBy: 'alice', target });
    const cardA = addCard(board, epicId, 'A');
    const cardB = addCard(board, epicId, 'B');
    connect(board, { workerSessionCap: 1, machineId: 'mac-reuse' });

    const a = start(board, cardA);
    if (a.status !== 'started') throw new Error('A not started');
    db.getStmts().updateSessionFinalizeAutomation.run('manual', a.sessionId);
    autonomous.noteDesktopWorkerTurnOutcome(a.sessionId, { status: 'completed' }, null);
    // A gave its slot back, so B takes it.
    const b = start(board, cardB);
    if (b.status !== 'started') throw new Error('B not started');

    // Continuing A now would put two workers on a machine limited to one.
    expect(autonomous.desktopWorkerTurnRefusal(a.sessionId, null)).toMatch(
      /running 1 epic worker session, its limit/,
    );
    // B holds its slot and runs freely.
    expect(autonomous.desktopWorkerTurnRefusal(b.sessionId, null)).toBeNull();

    // Once B is done, A may continue.
    db.getStmts().updateSessionFinalizeAutomation.run('manual', b.sessionId);
    autonomous.noteDesktopWorkerTurnOutcome(b.sessionId, { status: 'completed' }, null);
    expect(autonomous.desktopWorkerTurnRefusal(a.sessionId, null)).toBeNull();
  });

  it('runs Finalize turns on a finished worker while its machine is full', () => {
    const board = buildBoard();
    const target = { userId: 'alice', machineId: 'mac-finalize' };
    const epicId = addEpic(board, { startedBy: 'alice', target });
    const cardA = addCard(board, epicId, 'A');
    const cardB = addCard(board, epicId, 'B');
    connect(board, { workerSessionCap: 1, machineId: 'mac-finalize' });
    const a = start(board, cardA);
    if (a.status !== 'started') throw new Error('A not started');
    db.getStmts().updateSessionFinalizeAutomation.run('manual', a.sessionId);
    autonomous.noteDesktopWorkerTurnOutcome(a.sessionId, { status: 'completed' }, null);
    const b = start(board, cardB);
    if (b.status !== 'started') throw new Error('B not started');
    const waitBefore = card(cardA).machine_wait;
    expect(card(cardA).machine_wait_kind).toBe('finalize');

    for (const source of ['reviewer', 'finalize-automation'] as const) {
      // The worker's own turn would be held, but Finalize's turns run.
      expect(autonomous.desktopWorkerTurnRefusal(a.sessionId, 'phase-dispatch')).toMatch(
        /its limit/,
      );
      expect(autonomous.desktopWorkerTurnRefusal(a.sessionId, source)).toBeNull();
      expect(autonomous.noteDesktopWorkerTurnStart(a.sessionId, source)).toEqual({
        restore: null,
      });
      // They neither take the slot nor touch the Finalize wait.
      expect(card(cardA).machine_wait_kind).toBe('finalize');
      autonomous.noteDesktopWorkerTurnOutcome(
        a.sessionId,
        { status: 'failed', disconnected: true },
        source,
      );
      expect(card(cardA).machine_wait).toBe(waitBefore);
      expect(card(cardA).machine_wait_kind).toBe('finalize');
    }
  });

  it('shows no Finalize wait when automation starts Finalize on the machine', () => {
    const board = buildBoard();
    const target = { userId: 'alice', machineId: 'mac-auto' };
    const epicId = addEpic(board, { startedBy: 'alice', target });
    const cardA = addCard(board, epicId, 'A');
    const cardB = addCard(board, epicId, 'B');
    connect(board, { workerSessionCap: 1, machineId: 'mac-auto' });
    const a = start(board, cardA);
    if (a.status !== 'started') throw new Error('A not started');
    db.getStmts().updateSessionFinalizeAutomation.run('merge', a.sessionId);
    autonomous.noteDesktopWorkerTurnOutcome(a.sessionId, { status: 'completed' }, null);

    expect(card(cardA).machine_wait ?? null).toBeNull();
    expect(events.some((e) => e.kind === 'finalize_wait' && e.cardId === cardA)).toBe(false);
    // Automated Finalize runs on the machine, so the worker keeps its slot
    // until the hand-off moves the session to the Hub.
    expect(start(board, cardB)).toMatchObject({ status: 'refused', code: 'machine_wait' });
  });

  it('never tells a finished spike worker to press Finalize, but still marks a dropped machine', () => {
    const board = buildBoard();
    const target = { userId: 'alice', machineId: 'mac-spike' };
    const epicId = addEpic(board, { startedBy: 'alice', target });
    const spikeId = addCard(board, epicId, 'Spike: pick a cache');
    connect(board, { machineId: 'mac-spike' });
    const s = start(board, spikeId);
    if (s.status !== 'started') throw new Error('spike not started');
    db.getStmts().updateSessionFinalizeAutomation.run('manual', s.sessionId);

    autonomous.noteDesktopWorkerTurnOutcome(
      s.sessionId,
      { status: 'failed', disconnected: true },
      null,
    );
    expect(card(spikeId).machine_wait_kind).toBe('disconnected');

    autonomous.noteDesktopWorkerTurnOutcome(s.sessionId, { status: 'completed' }, null);
    expect(card(spikeId).machine_wait ?? null).toBeNull();
    expect(card(spikeId).machine_wait_kind ?? null).toBeNull();
    expect(events.some((e) => e.kind === 'finalize_wait' && e.cardId === spikeId)).toBe(false);
  });

  it('marks a worker whose machine dropped mid-turn as waiting, not failed', () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-1' },
    });
    const cardId = addCard(board, epicId);
    connect(board);
    const started = start(board, cardId);
    if (started.status !== 'started') throw new Error('not started');
    autonomous.noteDesktopWorkerTurnOutcome(
      started.sessionId,
      { status: 'failed', disconnected: true },
      null,
    );
    expect(card(cardId).column_id).toBe(board.cols['In Progress']);
    expect(card(cardId).machine_wait).toMatch(/^Waiting for Alice Mac: it went offline/);
  });

  it('leaves running workers where they are when the target changes', () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-move' },
    });
    const first = addCard(board, epicId, 'first');
    const second = addCard(board, epicId, 'second');
    connect(board, { machineId: 'mac-move' });
    const onMachine = start(board, first);
    if (onMachine.status !== 'started') throw new Error('not started');

    db.getStmts().setEpicRunTarget.run(null, null, null, epicId);
    const inCloud = start(board, second);
    if (inCloud.status !== 'started') throw new Error('not started');
    expect(session(inCloud.sessionId).runner_kind ?? null).toBeNull();
    expect(session(onMachine.sessionId).runner_machine_id).toBe('mac-move');
  });

  it("refuses to run another member's epic on someone's machine", () => {
    const board = buildBoard();
    // Bob started the epic, but the target is Alice's machine.
    const epicId = addEpic(board, {
      startedBy: 'bob',
      target: { userId: 'alice', machineId: 'mac-1' },
    });
    const cardId = addCard(board, epicId);
    connect(board);
    for (const owner of ['bob', 'alice']) {
      const refused = start(board, cardId, owner);
      expect(refused).toMatchObject({ status: 'refused', code: 'machine_wait' });
      if (refused.status === 'refused') expect(refused.error).toMatch(/someone else started/);
    }
    expect(card(cardId).session_id ?? null).toBeNull();
  });

  it('refuses a worker owned by someone other than the machine owner, and a starter who left', () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-1' },
    });
    const cardId = addCard(board, epicId);
    connect(board);
    const asBob = start(board, cardId, 'bob');
    expect(asBob).toMatchObject({ status: 'refused', code: 'machine_wait' });

    members.delete('alice');
    const left = start(board, cardId);
    expect(left).toMatchObject({ status: 'refused', code: 'machine_wait' });
    if (left.status === 'refused') expect(left.error).toMatch(/no longer a member/);
  });
});

describe('a person starting one epic card', () => {
  const pause = (epicId: string) =>
    db
      .getDb()
      .prepare('UPDATE kanban_epics SET autonomous = 0, autonomous_enabled_by = NULL WHERE id = ?')
      .run(epicId);
  const startByPerson = (board: Board, cardId: string, ownerUserId = 'alice') =>
    autonomous.spawnEpicWorkerForCard({
      projectId: board.project.id,
      cardId,
      ownerUserId,
      startedByPerson: true,
    });

  it('starts the card while the epic is not running, and leaves the epic off', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, { startedBy: 'alice' });
    pause(epicId);
    const cardId = addCard(board, epicId);
    expect(start(board, cardId)).toMatchObject({ status: 'refused', code: 'paused' });

    const started = startByPerson(board, cardId);
    expect(started.status).toBe('started');
    if (started.status !== 'started') return;
    await flush();
    expect(card(cardId)).toMatchObject({
      column_id: board.cols['In Progress'],
      session_id: started.sessionId,
    });
    expect(session(started.sessionId)).toMatchObject({
      linked_epic_id: epicId,
      owner_user_id: 'alice',
    });
    expect(epicRow(epicId).autonomous).toBe(0);
    expect(chats.find((m) => m.sessionId === started.sessionId)?.content).toContain(
      'assigned this task from its epic',
    );
  });

  it('uses the phase settings when the epic runs but the phase does not', () => {
    const board = buildBoard();
    const epicId = addEpic(board, { startedBy: 'alice' });
    db.getDb().prepare('UPDATE kanban_epics SET autonomous_send_it = 1 WHERE id = ?').run(epicId);
    const phaseId = uuidv4();
    db.getDb()
      .prepare(
        `INSERT INTO kanban_phases (id, epic_id, board_id, name, position, autonomous_send_it)
         VALUES (?, ?, ?, 'P1', 0, 0)`,
      )
      .run(phaseId, epicId, board.boardId);
    const cards = ['By hand', 'By the epic'].map((title) => {
      const id = addCard(board, epicId, title);
      db.getStmts().updateKanbanCardPhase.run(phaseId, id);
      return id;
    });
    const byHand = startByPerson(board, cards[0]);
    expect(byHand.status).toBe('started');
    if (byHand.status === 'started') expect(byHand.mode).not.toBe('merge');
    expect(start(board, cards[1])).toMatchObject({ status: 'started', mode: 'merge' });
  });

  it('uses the settings of the card phase and ignores the epic cap and phase order', () => {
    const board = buildBoard();
    const stmts = db.getStmts();
    const epicId = addEpic(board, { startedBy: 'alice', cap: 1 });
    const phaseIds = [uuidv4(), uuidv4()];
    phaseIds.forEach((id, i) =>
      db
        .getDb()
        .prepare(
          `INSERT INTO kanban_phases (id, epic_id, board_id, name, position, autonomous_send_it)
           VALUES (?, ?, ?, ?, ?, 1)`,
        )
        .run(id, epicId, board.boardId, `P${i + 1}`, i),
    );
    const first = addCard(board, epicId, 'First');
    const later = addCard(board, epicId, 'Later');
    stmts.updateKanbanCardPhase.run(phaseIds[0], first);
    stmts.updateKanbanCardPhase.run(phaseIds[1], later);
    pause(epicId);
    expect(startByPerson(board, first)).toMatchObject({ status: 'started', mode: 'merge' });
    expect(startByPerson(board, later)).toMatchObject({ status: 'started', mode: 'merge' });
  });

  it('refuses a blocked card, a card out of To Do, and a missing engine login', () => {
    const board = buildBoard();
    const epicId = addEpic(board, { startedBy: 'alice' });
    pause(epicId);
    const blocker = addCard(board, epicId, 'Blocker');
    const blocked = addCard(board, epicId, 'Blocked');
    db.getDb()
      .prepare('INSERT INTO kanban_card_blockers (card_id, blocked_by_card_id) VALUES (?, ?)')
      .run(blocked, blocker);
    expect(startByPerson(board, blocked)).toMatchObject({ status: 'refused', code: 'ineligible' });

    creds.missing = true;
    expect(startByPerson(board, blocker)).toMatchObject({
      status: 'refused',
      code: 'no_account_credentials',
    });
    expect(card(blocker).column_id).toBe(board.cols['To Do']);

    creds.missing = false;
    expect(startByPerson(board, blocker).status).toBe('started');
    expect(startByPerson(board, blocker)).toMatchObject({ status: 'refused', code: 'ineligible' });
  });

  it('runs on the epic machine for its owner though nobody started the epic', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, {
      startedBy: 'alice',
      target: { userId: 'alice', machineId: 'mac-person' },
    });
    pause(epicId);
    const cardId = addCard(board, epicId);
    expect(startByPerson(board, cardId)).toMatchObject({ status: 'refused', code: 'machine_wait' });
    // Nothing is queued, so nothing is shown as waiting.
    expect(card(cardId).machine_wait ?? null).toBeNull();

    connect(board, { machineId: 'mac-person' });
    const started = startByPerson(board, cardId);
    expect(started.status).toBe('started');
    if (started.status !== 'started') return;
    await flush();
    expect(session(started.sessionId).runner_machine_id).toBe('mac-person');
    expect(chats.find((m) => m.sessionId === started.sessionId)?._desktopTurnSource).toMatchObject({
      actingForUserId: 'alice',
    });
  });
});
