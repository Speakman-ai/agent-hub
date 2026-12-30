/**
 * The desktop app's epic worker cap end to end: the Electron runner
 * (electron/desktop-runner.ts) connects to the real Hub socket, a phase that
 * runs its workers on that machine dispatches through the real autonomous
 * loop, and the cap the app sends in hello and runner-settings decides how
 * many workers start. No CLI runs: worker turns go to a stub `handleChat`.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { AppConfig, ChatMessage, KanbanCardRow, Project } from '../types.js';
import type { EpicManagerPort } from '../autonomous.js';
import { attachDesktopRunnerWebSocket } from './hub-websocket.js';
import { DesktopRunnerRegistry } from './registry.js';
import {
  createDesktopRunner,
  type RunnerHub,
  type RunnerSocket,
} from '../../electron/desktop-runner.js';

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
  schedule: vi.fn(() => ({ stop: vi.fn() })),
}));
// The real resolver also checks the user exists; alice lives only here.
vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  return {
    ...real,
    resolveAutonomousOwnerUserId: vi.fn(
      (_card: unknown, epic: { autonomous_enabled_by?: string | null } | null) =>
        epic?.autonomous_enabled_by ?? null,
    ),
  };
});
vi.mock('../replays/replay-context-loader.js', () => ({
  loadCardReplayContext: vi.fn(async () => null),
}));
vi.mock('../card-attachments.js', () => ({
  loadCardUploadAttachments: vi.fn(async () => []),
}));

const KEY = `ahub_${'a'.repeat(43)}`;
const HUB_CAP = 3;

let db: typeof import('../db.js');
let autonomous: typeof import('../autonomous.js');
const registry = new DesktopRunnerRegistry();
let server: Server;
let socketHandle: ReturnType<typeof attachDesktopRunnerWebSocket>;
let base: string;
let stopResume: () => void;
const projects: Project[] = [];
const chats: ChatMessage[] = [];
const handleCancel = vi.fn();
const forwarded: Array<{ frame?: { type?: string } }> = [];

// Stands in for the epic manager: every offered card is started at once, as
// the manager's forward would.
const manager: EpicManagerPort = {
  async offerReady({ projectId, ready, ownerUserId }) {
    for (const offer of ready) {
      autonomous.spawnEpicWorkerForCard({ projectId, cardId: offer.card.id, ownerUserId });
    }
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

beforeAll(async () => {
  db = await import('../db.js');
  autonomous = await import('../autonomous.js');
  autonomous.initAutonomous({
    stmts: db.getStmts(),
    broadcast: () => {},
    findProject: (id: string) => projects.find((p) => p.id === id),
    findAgent: () => null,
    handleChat: async (_ws: unknown, msg: ChatMessage) => {
      chats.push(msg);
    },
    prepareSessionEnv: async () => {},
    handleCancel,
    getActiveProcesses: () => new Map(),
    getProjects: () => projects,
    getConfig: () =>
      ({
        engineValidModels: {},
        engineDefaultModels: {},
        desktopWorkerSessionCap: HUB_CAP,
      }) as unknown as AppConfig,
    getGhAuthenticatedUser: () => null,
    getDb: () => db.getDb(),
    epicManager: manager,
    desktopRunnerRegistry: registry,
    isUserMember: (userId: string) => userId === 'alice',
  });
  stopResume = autonomous.resumeEpicDispatchOnRunnerChanges(registry);

  server = createServer((_req, res) => {
    res.statusCode = 200;
    res.end();
  });
  socketHandle = attachDesktopRunnerWebSocket(server, {
    registry,
    verifyKey: (key) => (key === KEY ? { userId: 'alice' } : null),
    defaultWorkerSessionCap: () => HUB_CAP,
    logger: { info: () => {}, warn: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  stopResume();
  socketHandle.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function buildPhase(cardCount: number) {
  const stmts = db.getStmts();
  const projectId = `ew-${uuidv4().slice(0, 8)}`;
  projects.push({
    id: projectId,
    name: 'Electron workers',
    cwd: '/tmp',
    ahw: '',
    agents: [
      { id: `${projectId}-lead`, name: 'Lead', role: 'lead', engine: 'claude-code' },
      { id: `${projectId}-dev`, name: 'Dev', role: 'dev', engine: 'claude-code' },
    ],
  } as unknown as Project);
  const boardId = uuidv4();
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'EW');
  const cols: Record<string, string> = {};
  ['To Do', 'In Progress', 'Review', 'Done'].forEach((name, i) => {
    const id = uuidv4();
    stmts.createKanbanColumn.run(id, boardId, name, i, '#888888');
    cols[name] = id;
  });
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, boardId, 'Epic', '', '#888888', 0, null);
  db.getDb()
    .prepare('UPDATE kanban_epics SET autonomous_enabled_by = ? WHERE id = ?')
    .run('alice', epicId);
  stmts.setEpicRunTarget.run('mac-1', 'Ana Mac', 'alice', epicId);
  const phaseId = uuidv4();
  stmts.createKanbanPhase.run(phaseId, epicId, boardId, 'Phase 1', '', 0);
  db.getDb()
    .prepare(
      'UPDATE kanban_phases SET autonomous_max_concurrent = 10, autonomous_running = 1, autonomous_enabled_by = ? WHERE id = ?',
    )
    .run('alice', phaseId);
  const cardIds: string[] = [];
  const addCard = () => {
    const i = cardIds.length;
    const cardId = uuidv4();
    stmts.createKanbanCard.run(
      cardId,
      cols['To Do'],
      boardId,
      `Build ${i + 1}`,
      '',
      'medium',
      null,
      '',
      null,
      null,
      null,
      null,
      i,
    );
    db.getDb()
      .prepare("UPDATE kanban_cards SET epic_id = ?, phase_id = ?, card_kind = 'task' WHERE id = ?")
      .run(epicId, phaseId, cardId);
    cardIds.push(cardId);
    return cardId;
  };
  for (let i = 0; i < cardCount; i++) addCard();
  return { projectId, phaseId, cols, cardIds, addCard };
}

function electronRunner(projectId: string) {
  const hub: RunnerHub = { id: 'hub-1', url: base, status: 'ok' };
  let cap: number | null = null;
  const runner = createDesktopRunner({
    settings: {
      machineId: () => 'mac-1',
      isAllowed: () => true,
      setAllowed: () => {},
      migrateAllow: () => {},
      automatedTurnsAllowed: () => true,
      setAutomatedTurnsAllowed: () => {},
      automatedTurnsOffUnsent: () => false,
      setAutomatedTurnsOffUnsent: () => {},
      claimFirstAutomatedTurnNotice: () => false,
      reviewerEngine: () => null,
      setReviewerEngine: () => {},
      workerSessionCap: () => cap,
      setWorkerSessionCap: (_url, next) => {
        cap = next;
      },
    },
    hubs: () => [hub],
    getKey: () => KEY,
    listFolders: async () => [{ remoteProjectId: projectId, folderName: 'repo' }],
    forwardToServer: (msg) => {
      forwarded.push(msg as { frame?: { type?: string } });
      return true;
    },
    checkKey: async () => 'ok',
    createSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as RunnerSocket,
    machineName: () => 'Ana Mac',
    appVersion: () => '1.0.0',
    setTimer: () => 0,
    clearTimer: () => {},
    logger: { info: () => {}, warn: () => {} },
  });
  return runner;
}

const card = (id: string) => db.getStmts().getKanbanCard.get(id) as KanbanCardRow;
const running = () =>
  db.getStmts().listActiveDesktopWorkersOnMachine.all('mac-1', 'alice') as Array<{
    session_id: string;
    card_id: string;
  }>;

describe('epic worker cap set in the desktop app, against the real Hub socket', () => {
  it('holds, raises, lowers and clears the cap without stopping running workers', async () => {
    const { projectId, phaseId, cols, cardIds, addCard } = buildPhase(2);
    const [first, second] = cardIds as [string, string];

    const runner = electronRunner(projectId);
    runner.setWorkerSessionCap(base, 1);
    runner.sync();
    await vi.waitFor(() => expect(runner.status(base).state).toBe('connected'));
    // The app learned the Hub's default from welcome.
    expect(runner.status(base).hubWorkerSessionCap).toBe(HUB_CAP);
    await vi.waitFor(() => expect(registry.getRunner('alice', 'mac-1')?.folders).toHaveLength(1));
    expect(registry.getRunner('alice', 'mac-1')?.workerSessionCap).toBe(1);
    autonomous.autonomousProjects.add(projectId);

    // Two dispatch ticks: the first starts one worker, the second finds the
    // machine full and says why on the waiting card.
    await autonomous.runAutonomousLoopForPhase(projectId, phaseId);
    await autonomous.runAutonomousLoopForPhase(projectId, phaseId);
    expect(card(first).column_id).toBe(cols['In Progress']);
    expect(card(second).column_id).toBe(cols['To Do']);
    expect(card(second).session_id ?? null).toBeNull();
    expect(card(second).machine_wait).toBe(
      'Waiting for Ana Mac: it is already running 1 worker session, its limit. The next card starts when one finishes.',
    );

    // Raised in the app: the Hub's settings change dispatches again by itself.
    runner.setWorkerSessionCap(base, 2);
    await vi.waitFor(() => expect(card(second).column_id).toBe(cols['In Progress']));
    expect(card(second).machine_wait ?? null).toBeNull();
    expect(
      running()
        .map((r) => r.card_id)
        .sort(),
    ).toEqual([first, second].sort());

    // Lowered below the running count: both workers keep running, and the
    // next card waits for the new limit.
    runner.setWorkerSessionCap(base, 1);
    await vi.waitFor(() => expect(registry.getRunner('alice', 'mac-1')?.workerSessionCap).toBe(1));
    const third = addCard();
    await autonomous.runAutonomousLoopForPhase(projectId, phaseId);
    expect(card(third).column_id).toBe(cols['To Do']);
    expect(card(third).machine_wait).toMatch(/already running 1 worker session, its limit/);
    expect(running()).toHaveLength(2);
    expect(handleCancel).not.toHaveBeenCalled();
    expect(forwarded.some((m) => m.frame?.type === 'cancel')).toBe(false);

    // Cleared: the Hub default (3) applies again and the third card starts.
    runner.setWorkerSessionCap(base, null);
    await vi.waitFor(() => expect(card(third).column_id).toBe(cols['In Progress']));
    expect(registry.getRunner('alice', 'mac-1')).not.toHaveProperty('workerSessionCap');
    expect(running()).toHaveLength(3);
    expect(
      chats.filter((m) => cardIds.some((id) => card(id).session_id === m.sessionId)),
    ).toHaveLength(3);

    runner.stopAll();
    autonomous.autonomousProjects.delete(projectId);
  });
});
