import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT } from './finalize/infra-retry.js';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from './db.js';
import { getOrCreateBoard } from './routes/board.js';
import { OrchestrateLaunchStore } from './orchestrate-launch-store.js';
import {
  EPIC_MANAGER_MAX_UNUSED_OFFERS,
  EPIC_MANAGER_MAX_WORKER_ATTEMPTS,
  EPIC_MANAGER_STALLED_EVENT,
  EpicManager,
  type EpicManagerDeps,
} from './epic-manager.js';
import { EPIC_MANAGER_ENGINE_OUT_EVENT } from './epic-manager-events.js';
import { sessionEngineOut } from './session-engine-out.js';
import { recordExhaustedEngine, serializeExhaustedEngines } from './session-failover-memory.js';
import { registerAutomaticWorkCheck, takenOverAutonomy } from './project-autonomy.js';
import { PAUSED, autonomy } from './test/autonomy.js';
import type { KanbanCardRow, KanbanEpicRow, Project, SessionRow } from './types.js';
import type { NeedsInputKind } from '../shared/utils/sessionState.js';
import { extractForwardBlocks } from '../shared/utils/extractForwardBlocks.js';

const OWNER = 'owner-user';

interface Harness {
  manager: EpicManager;
  projectId: string;
  epic: () => KanbanEpicRow;
  cols: Record<string, string>;
  card: (title: string, column?: string) => KanbanCardRow;
  moveCard: (cardId: string, column: string) => void;
  dispatchChat: ReturnType<typeof vi.fn>;
  busy: Set<string>;
  timers: Array<{ fn: () => void; ms: number; live: boolean }>;
  /** Fire due timers, then let delivery promises settle. */
  runTimers: () => Promise<void>;
  broadcast: ReturnType<typeof vi.fn>;
  cancelAutoStarts: ReturnType<typeof vi.fn>;
  /** The manager session a person started and linked (null with `noManager`). */
  managerId: string | null;
  requestReevaluation: ReturnType<typeof vi.fn>;
  persistSystemMessage: ReturnType<typeof vi.fn>;
  now: { value: number };
}

/** A person's Orchestrate session, linked as the epic's manager. */
function linkManager(epicId: string, name = 'Epic: Checkout rewrite'): string {
  const stmts = getStmts();
  const id = uuidv4();
  stmts.createSession.run(id, 'lead-1', name, 'claude-code', 'm', 0, 0, 1);
  stmts.updateSessionMode.run('orchestrate', id);
  stmts.updateSessionLinkedEpic.run(epicId, id);
  getDb().prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(OWNER, id);
  stmts.setEpicManagerSession.run(id, epicId);
  return id;
}

function liveOrchestrateSessions(epicId: string): number {
  return (
    getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM sessions WHERE linked_epic_id = ? AND session_mode = 'orchestrate' AND deleted_at IS NULL",
      )
      .get(epicId) as { n: number }
  ).n;
}

function setup(
  overrides: Partial<EpicManagerDeps> = {},
  opts: { noManager?: boolean } = {},
): Harness {
  const stmts = getStmts();
  const db = getDb();
  const projectId = `proj-${uuidv4()}`;
  const { board } = getOrCreateBoard(stmts, projectId);
  // Default boards have only To Do / In Progress / Done; most projects add these.
  for (const [name, position] of [
    ['Review', 2],
    ['Cancelled', 99],
  ] as const) {
    db.prepare('INSERT INTO kanban_columns (id, board_id, name, position) VALUES (?, ?, ?, ?)').run(
      uuidv4(),
      board.id,
      name,
      position,
    );
  }
  const columns = stmts.getKanbanColumns.all(board.id) as Array<{ id: string; name: string }>;
  const cols = Object.fromEntries(columns.map((c) => [c.name, c.id]));
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(
    epicId,
    board.id,
    'Checkout rewrite',
    'Rebuild checkout.',
    '#3366ff',
    0,
    null,
  );
  db.prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(epicId);
  const managerId = opts.noManager ? null : linkManager(epicId);
  const timers: Harness['timers'] = [];
  const now = { value: 1_000_000 };
  const busy = new Set<string>();
  const dispatchChat = vi.fn(async (msg: Record<string, unknown>) => {
    // Persist like handleChat so "has the manager been briefed" is real.
    stmts.addMessage.run(
      uuidv4(),
      msg.sessionId,
      'user',
      msg.content,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
  });
  const broadcast = vi.fn();
  const cancelAutoStarts = vi.fn();
  const requestReevaluation = vi.fn();
  const persistSystemMessage = vi.fn();
  const manager = new EpicManager({
    stmts,
    db,
    setSessionOwner: (sessionId, owner) =>
      db.prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run(owner, sessionId),
    cancelAutoStarts,
    dispatchChat,
    isSessionBusy: (id) => busy.has(id),
    persistSystemMessage,
    broadcast,
    requestReevaluation,
    now: () => now.value,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { live: boolean }).live = false;
    },
    ...overrides,
  });
  let position = 0;
  const card = (title: string, column = 'To Do'): KanbanCardRow => {
    const id = uuidv4();
    stmts.createKanbanCard.run(
      id,
      cols[column],
      board.id,
      title,
      `${title} description`,
      'medium',
      null,
      null,
      null,
      null,
      null,
      null,
      position++,
    );
    db.prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(epicId, id);
    return stmts.getKanbanCard.get(id) as KanbanCardRow;
  };
  return {
    manager,
    projectId,
    epic: () => stmts.getKanbanEpic.get(epicId) as KanbanEpicRow,
    cols,
    card,
    moveCard: (cardId, column) =>
      db.prepare('UPDATE kanban_cards SET column_id = ? WHERE id = ?').run(cols[column], cardId),
    dispatchChat,
    busy,
    timers,
    runTimers: async () => {
      for (const timer of timers.splice(0)) if (timer.live) timer.fn();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
    broadcast,
    cancelAutoStarts,
    managerId,
    requestReevaluation,
    persistSystemMessage,
    now,
  };
}

function session(id: string): SessionRow {
  return getStmts().getSession.get(id) as SessionRow;
}

function columnNames(h: Harness): Record<string, string> {
  return Object.fromEntries(Object.entries(h.cols).map(([name, id]) => [id, name]));
}

function epicCards(h: Harness): KanbanCardRow[] {
  return getStmts().getKanbanCardsByEpic.all(h.epic().id) as KanbanCardRow[];
}

/** An assistant forward for `cardId` that Auto start has not launched. */
function plantUnstartedForward(sessionId: string, cardId: string, ageSeconds = 0): string {
  const messageId = uuidv4();
  getStmts().addMessage.run(
    messageId,
    sessionId,
    'assistant',
    'forwarded',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  if (ageSeconds > 0) {
    getDb()
      .prepare(`UPDATE messages SET created_at = datetime('now', ?) WHERE id = ?`)
      .run(`-${ageSeconds} seconds`, messageId);
  }
  getStmts().addSessionEvent.run(
    'message',
    messageId,
    0,
    'session_forward',
    JSON.stringify({
      type: 'session_forward',
      forwardId: 'fwd-1',
      projectId: 'p',
      agentId: 'dev-1',
      name: 'n',
      summary: 's',
      prompt: 'check only',
      mode: 'manual',
      cardId,
    }),
  );
  return messageId;
}

/** A briefed manager: kicked off and its first wake already sent. */
async function briefed(h: Harness): Promise<SessionRow> {
  const manager = h.manager.kickoff(h.projectId, h.epic(), OWNER)!;
  await h.runTimers();
  h.dispatchChat.mockClear();
  return manager;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('EpicManager kickoff', () => {
  it('kickoff never creates a session; it returns the manager a person linked', async () => {
    const none = setup({}, { noManager: true });
    expect(none.manager.kickoff(none.projectId, none.epic(), OWNER)).toBeNull();
    expect(none.manager.hasLiveManager(none.epic().id)).toBe(false);
    expect(liveOrchestrateSessions(none.epic().id)).toBe(0);
    expect(none.epic().manager_session_id ?? null).toBeNull();

    const h = setup();
    const first = h.manager.kickoff(h.projectId, h.epic(), OWNER)!;
    expect(first.id).toBe(h.managerId);
    expect(h.manager.kickoff(h.projectId, h.epic(), OWNER)!.id).toBe(first.id);
    expect(h.manager.epicForManager(first.id)?.id).toBe(h.epic().id);
    expect(liveOrchestrateSessions(h.epic().id)).toBe(1);
  });

  it('treats an Epic mode session with planning off as the live manager', async () => {
    const h = setup();
    const managerId = h.managerId!;
    getDb()
      .prepare("UPDATE sessions SET session_mode = 'scoping', epic_planning = 0 WHERE id = ?")
      .run(managerId);
    expect(h.manager.hasLiveManager(h.epic().id)).toBe(true);
    expect(h.manager.kickoff(h.projectId, h.epic(), OWNER)?.id).toBe(managerId);
    const listed = (getStmts().getKanbanEpics.all(h.epic().board_id) as KanbanEpicRow[]).find(
      (e) => e.id === h.epic().id,
    );
    expect(listed).toMatchObject({
      manager_session_id: managerId,
      manager_agent_id: 'lead-1',
      manager_state: 'orchestrating',
    });

    getStmts().setSessionEpicPlanning.run(1, managerId);
    expect(h.manager.hasLiveManager(h.epic().id)).toBe(false);
  });

  it("exposes the manager's agent on the board's epic list until it is archived", async () => {
    const h = setup();
    const manager = h.manager.kickoff(h.projectId, h.epic(), OWNER)!;
    const listed = () =>
      (getStmts().getKanbanEpics.all(h.epic().board_id) as KanbanEpicRow[]).find(
        (e) => e.id === h.epic().id,
      )!;
    expect(listed()).toMatchObject({
      manager_session_id: manager.id,
      manager_agent_id: 'lead-1',
      manager_state: 'orchestrating',
    });
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(h.epic().id);
    expect(listed().manager_state).toBe('planning');
    getDb()
      .prepare(
        `INSERT INTO kanban_phases (id, epic_id, board_id, name, position, autonomous_running)
         VALUES (?, ?, ?, 'P1', 0, 1)`,
      )
      .run(uuidv4(), h.epic().id, h.epic().board_id);
    expect(listed().manager_state).toBe('orchestrating');
    getDb()
      .prepare("UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?")
      .run(manager.id);
    expect(listed().manager_agent_id).toBeNull();
    expect(listed().manager_state).toBe('none');
  });

  it('hands the manager to a different person who kicks the epic off explicitly', async () => {
    const h = setup();
    const manager = h.manager.kickoff(h.projectId, h.epic(), OWNER)!;

    expect(h.manager.handOver(h.epic().id, 'second-user')).toBe(true);
    expect(session(manager.id).owner_user_id).toBe('second-user');
    expect(h.persistSystemMessage).toHaveBeenCalledWith(
      manager.id,
      expect.stringContaining('now runs as them'),
      expect.objectContaining({ previousOwnerUserId: OWNER, ownerUserId: 'second-user' }),
    );
    expect(h.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'session-updated' }));

    // A plain kickoff (boot restore, settings save) reuses it as it is.
    const again = h.manager.kickoff(h.projectId, h.epic(), OWNER)!;
    expect(again.id).toBe(manager.id);
    expect(session(manager.id).owner_user_id).toBe('second-user');
    // Same owner: nothing to hand over.
    expect(h.manager.handOver(h.epic().id, 'second-user')).toBe(false);
  });

  it('archiving the manager while the epic is autonomous does not bring up a new one', async () => {
    const h = setup();
    const first = await briefed(h);
    getDb().prepare("UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?").run(first.id);
    const card = h.card('Payment form');

    // What the next tick calls: a kickoff and a ready offer.
    expect(h.manager.kickoff(h.projectId, h.epic(), OWNER)).toBeNull();
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();

    expect(h.manager.hasLiveManager(h.epic().id)).toBe(false);
    expect(liveOrchestrateSessions(h.epic().id)).toBe(0);
    expect(h.epic().manager_session_id).toBe(first.id);
    expect(h.manager.isOffered(card.id)).toBe(false);
    expect(h.dispatchChat).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_created' }),
    );
  });

  it('sends the brief once, listing every card in the epic', async () => {
    const h = setup();
    h.card('Payment form');
    h.card('Receipt email', 'Done');
    const manager = h.manager.kickoff(h.projectId, h.epic(), OWNER)!;
    await h.runTimers();
    h.manager.kickoff(h.projectId, h.epic(), OWNER);
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const msg = h.dispatchChat.mock.calls[0][0] as Record<string, unknown>;
    expect(msg.sessionId).toBe(manager.id);
    expect(msg._epicManagerWake).toBe(true);
    expect(msg.content).toContain('# Epic brief: Checkout rewrite');
    expect(msg.content).toContain('Rebuild checkout.');
    expect(msg.content).toContain('[To Do] Payment form');
    expect(msg.content).toContain('[Done] Receipt email');
  });

  it('lists workers already running in the brief without moving or stopping them', async () => {
    const h = setup();
    const stmts = getStmts();
    const card = h.card('Running mine', 'In Progress');
    const worker = uuidv4();
    stmts.createSession.run(worker, 'dev-1', card.title, 'claude-code', 'm', 1, 0, 1);
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(worker, card.id);

    h.manager.kickoff(h.projectId, h.epic(), OWNER);
    await h.runTimers();

    expect(session(worker).spawned_from_session_id ?? null).toBeNull();
    expect(session(worker).deleted_at ?? null).toBeNull();
    const brief = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(brief).toContain('## Workers already running');
    expect(brief).toContain(card.id);
  });
});

describe('EpicManager ready offers', () => {
  it('offers nothing and creates nothing when the epic has no manager', async () => {
    const h = setup({}, { noManager: true });
    const card = h.card('Payment form');

    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();

    expect(h.manager.isOffered(card.id)).toBe(false);
    expect(h.manager.liveOffers(h.epic().id)).toEqual([]);
    expect(h.dispatchChat).not.toHaveBeenCalled();
    expect(liveOrchestrateSessions(h.epic().id)).toBe(0);
  });

  it('wakes the manager with the ready cards and their card ids', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Payment form');

    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    expect(h.dispatchChat).not.toHaveBeenCalled();
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const msg = h.dispatchChat.mock.calls[0][0] as { sessionId: string; content: string };
    expect(msg.sessionId).toBe(manager.id);
    expect(msg.content).toContain('### Ready to start');
    expect(msg.content).toContain(`\`${card.id}\` Payment form`);
    expect(msg.content).toContain('suggested agent `dev-1`');
    expect(msg.content).not.toContain('# Epic brief');
    // The shape it shows must be a block the parser accepts, with the card id.
    const [example] = extractForwardBlocks(msg.content).forwards;
    expect(example).toMatchObject({ projectId: h.projectId, agentId: 'dev-1', cardId: card.id });
  });

  it('leaves a card off the ready list while its forward waits on Auto start', async () => {
    const h = setup();
    const manager = await briefed(h);
    const shipped = h.card('Shipped', 'In Progress');
    const next = h.card('Next check');
    plantUnstartedForward(manager.id, next.id);
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    h.moveCard(shipped.id, 'Done');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card: next, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();

    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`Done: \`${shipped.id}\``);
    expect(content).not.toContain('### Ready to start');
    expect(content).not.toContain(next.id);
  });

  it('drops a queued ready card that left the epic before the wake went out', async () => {
    const h = setup();
    await briefed(h);
    const shipped = h.card('Shipped', 'In Progress');
    const moved = h.card('Filed here by mistake');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card: moved, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    getDb().prepare('UPDATE kanban_cards SET epic_id = NULL WHERE id = ?').run(moved.id);
    h.moveCard(shipped.id, 'Done');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    await h.runTimers();

    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`Done: \`${shipped.id}\``);
    expect(content).not.toContain('### Ready to start');
    expect(content).not.toContain(moved.id);
  });

  it('offers the card again after the Auto start window with no worker', async () => {
    const h = setup();
    const manager = await briefed(h);
    const next = h.card('Next check');
    plantUnstartedForward(manager.id, next.id, 120);
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card: next, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();

    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('### Ready to start');
    expect(content).toContain(next.id);
  });

  it('keeps a card off the ready list while Auto start retries it, and offers it after', async () => {
    const h = setup();
    const manager = await briefed(h);
    const next = h.card('Next check');
    // Old enough that the recent-forward window alone would offer it again.
    const messageId = plantUnstartedForward(manager.id, next.id, 120);
    const key = `session-forward:${manager.id}:${messageId}:fwd-1:0`;
    const store = new OrchestrateLaunchStore(getDb());
    store.savePending(
      key,
      manager.id,
      { dispatchKey: key, messageId, forward: { cardId: next.id } },
      0,
    );
    const offer = () =>
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card: next, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
    offer();
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();

    // Auto start gave up: the card is offered again.
    store.deletePending(key);
    offer();
    await h.runTimers();
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('### Ready to start');
    expect(content).toContain(next.id);
  });

  it('still lists a card whose recent forward already started a worker', async () => {
    const h = setup();
    const manager = await briefed(h);
    const next = h.card('Next check');
    const messageId = plantUnstartedForward(manager.id, next.id);
    const key = `session-forward:${manager.id}:${messageId}:fwd-1:0`;
    getStmts().claimSessionDispatchKey.run(OWNER, key, 'hash');
    getStmts().completeSessionDispatchKey.run(
      'worker-1',
      'dev-1',
      h.projectId,
      'Next check',
      null,
      'manual',
      OWNER,
      key,
    );
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card: next, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();

    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('### Ready to start');
    expect(content).toContain(next.id);
  });

  it('counts unanswered offers against the cap until they lapse', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form');
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();

    expect(h.manager.isOffered(card.id)).toBe(true);
    expect(h.manager.liveOffers(h.epic().id)).toEqual([card.id]);
    h.now.value += 31 * 60_000;
    expect(h.manager.isOffered(card.id)).toBe(false);
    expect(h.manager.liveOffers(h.epic().id)).toEqual([]);
  });

  it('a delivered offer lapses on its own clock while other workers stay active', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Declined');
    const offer = () =>
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
    for (let round = 0; round < EPIC_MANAGER_MAX_UNUSED_OFFERS; round++) {
      h.dispatchChat.mockClear();
      offer();
      await h.runTimers();
      // Lapsed offers are re-offered in the next wake.
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
      expect(h.dispatchChat.mock.calls[0][0].content).toContain(card.id);
      // Another card's worker reports every ten minutes; none of it extends this offer.
      for (let i = 0; i < 3; i++) {
        expect(h.manager.isOffered(card.id)).toBe(true);
        h.now.value += 10 * 60_000;
        h.manager.noteWorkerEvent(h.epic().id, { kind: 'needs_input', cardId: 'other-card' });
      }
      expect(h.manager.isOffered(card.id)).toBe(false);
      expect(h.manager.isHeld(card.id)).toBe(false);
    }
    // Each lapse counted as unused; the next offer is a stall, not another re-offer.
    offer();
    expect(h.manager.isHeld(card.id)).toBe(true);
    expect(h.persistSystemMessage).toHaveBeenCalledTimes(1);
    expect(h.persistSystemMessage.mock.calls[0][1]).toContain('never started');
  });

  it('an offer not yet delivered stays live however long the manager is busy', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Queued');
    h.busy.add(manager.id);
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    h.now.value += 2 * 60 * 60_000;
    expect(h.manager.isOffered(card.id)).toBe(true);

    // Delivered when the turn ends; the clock starts then.
    h.busy.delete(manager.id);
    h.manager.flush(h.epic().id);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    h.now.value += 30 * 60_000 - 1;
    expect(h.manager.isOffered(card.id)).toBe(true);
    h.now.value++;
    expect(h.manager.isOffered(card.id)).toBe(false);
  });

  it('a delivery stamps only the offer it carried, not one re-made while it was in flight', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Re-offered mid-delivery');
    const offer = () =>
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
    let release: () => void = () => {};
    h.dispatchChat.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    offer();
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);

    // Before that dispatch settles: blocked, unblocked, offered again, and the
    // manager is mid-turn so the new offer's wake has to wait.
    h.manager.withdrawOffer(card.id);
    offer();
    h.busy.add(manager.id);
    release();
    await h.runTimers();
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);

    h.now.value += 2 * 60 * 60_000;
    expect(h.manager.isOffered(card.id)).toBe(true);

    h.busy.delete(manager.id);
    h.manager.flush(h.epic().id);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(2);
    expect(h.dispatchChat.mock.calls[1][0].content).toContain(card.id);
    h.now.value += 30 * 60_000 - 1;
    expect(h.manager.isOffered(card.id)).toBe(true);
    h.now.value++;
    expect(h.manager.isOffered(card.id)).toBe(false);
  });

  it('a blocked offer is withdrawn and offered again once the blocker clears', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Needs prerequisite');
    const offer = () =>
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
    offer();
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    h.dispatchChat.mockClear();

    // The manager answers with a blocker; the route withdraws the offer.
    h.now.value += 5 * 60_000;
    h.manager.withdrawOffer(card.id);
    expect(h.manager.isOffered(card.id)).toBe(false);
    expect(h.manager.liveOffers(h.epic().id)).toEqual([]);

    // Blocker cleared: the next tick offers it and the next wake lists it.
    h.now.value += 60_000;
    offer();
    expect(h.manager.isOffered(card.id)).toBe(true);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0][0].content).toContain('### Ready to start');
    expect(h.dispatchChat.mock.calls[0][0].content).toContain(card.id);
    const row = getDb()
      .prepare('SELECT offer_count FROM epic_manager_offers WHERE card_id = ?')
      .get(card.id) as { offer_count: number };
    expect(row.offer_count).toBe(0);
  });

  it('a started worker clears the offer and counts toward the retry cap', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form');
    for (let i = 0; i < EPIC_MANAGER_MAX_WORKER_ATTEMPTS; i++) {
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
      h.manager.noteWorkerStarted(card.id, h.epic().id);
      expect(h.manager.isOffered(card.id)).toBe(false);
    }
    expect(h.manager.isAtRetryCap(card.id)).toBe(true);
    expect(h.manager.isHeld(card.id)).toBe(true);
  });

  it('holds a card labelled hold', async () => {
    const h = setup();
    const card = h.card('Payment form');
    getDb().prepare("UPDATE kanban_cards SET labels = 'backend, hold' WHERE id = ?").run(card.id);
    expect(h.manager.isHeld(card.id)).toBe(true);
  });

  it('reports a stall in the thread and to the owner instead of re-offering forever', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Payment form');
    for (let i = 0; i <= EPIC_MANAGER_MAX_UNUSED_OFFERS; i++) {
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
      await h.runTimers();
      h.now.value += 31 * 60_000;
    }

    expect(h.manager.isHeld(card.id)).toBe(true);
    expect(h.persistSystemMessage).toHaveBeenCalledTimes(1);
    expect(h.persistSystemMessage.mock.calls[0][0]).toBe(manager.id);
    expect(h.persistSystemMessage.mock.calls[0][1]).toContain('needs a person');
    expect(h.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: EPIC_MANAGER_STALLED_EVENT,
        ownerUserId: OWNER,
        cardId: card.id,
      }),
    );
  });

  it('counts workers started for a card that was never offered', async () => {
    const h = setup();
    const card = h.card('Forwarded without an offer');
    for (let i = 0; i < EPIC_MANAGER_MAX_WORKER_ATTEMPTS; i++) {
      h.manager.noteWorkerStarted(card.id, h.epic().id);
    }
    expect(h.manager.isAtRetryCap(card.id)).toBe(true);
    expect(h.manager.isHeld(card.id)).toBe(true);
  });

  it('a requeue after a failed worker keeps the retry cap', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form', 'In Progress');
    for (let i = 0; i < EPIC_MANAGER_MAX_WORKER_ATTEMPTS; i++) {
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
      h.manager.noteWorkerStarted(card.id, h.epic().id);
    }
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    h.moveCard(card.id, 'To Do');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    expect(h.manager.isAtRetryCap(card.id)).toBe(true);
  });

  it('moving a card after its stall was reported hands it back with fresh attempts', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form');
    for (let i = 0; i < EPIC_MANAGER_MAX_WORKER_ATTEMPTS; i++) {
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
      h.manager.noteWorkerStarted(card.id, h.epic().id);
    }
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    h.manager.noteRetryCapRefusal(h.epic().id, card.id);
    expect(h.manager.isHeld(card.id)).toBe(true);

    h.moveCard(card.id, 'In Progress');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));

    expect(h.manager.isAtRetryCap(card.id)).toBe(false);
    expect(h.manager.isHeld(card.id)).toBe(false);
  });

  function capAndStall(h: Harness): KanbanCardRow {
    const card = h.card('Payment form');
    for (let i = 0; i < EPIC_MANAGER_MAX_WORKER_ATTEMPTS; i++) {
      h.manager.noteWorkerStarted(card.id, h.epic().id);
    }
    h.manager.noteRetryCapRefusal(h.epic().id, card.id);
    expect(h.manager.isHeld(card.id)).toBe(true);
    return card;
  }

  it('moving a held card out of To Do and back releases it even with no tick in between', async () => {
    const h = setup();
    await briefed(h);
    const card = capAndStall(h);
    // Both moves land before any observation (re-evaluation is debounced).
    h.moveCard(card.id, 'In Progress');
    h.moveCard(card.id, 'To Do');

    expect(h.manager.isHeld(card.id)).toBe(false);
    expect(h.manager.isAtRetryCap(card.id)).toBe(false);
  });

  it('editing a held card releases it', async () => {
    const h = setup();
    await briefed(h);
    const card = capAndStall(h);
    getDb().prepare("UPDATE kanban_cards SET description = 'Re-scoped' WHERE id = ?").run(card.id);
    expect(h.manager.isHeld(card.id)).toBe(false);
  });

  it('a server rewrite with unchanged values does not release a held card', async () => {
    const h = setup();
    await briefed(h);
    const card = capAndStall(h);
    const c = getStmts().getKanbanCard.get(card.id) as KanbanCardRow;
    getStmts().updateKanbanCard.run(
      c.title,
      c.description,
      c.priority,
      c.assignee,
      c.labels,
      c.session_id,
      c.github_issue_url,
      c.pr_url,
      c.epic_id,
      c.phase_id ?? null,
      c.assign_model,
      c.assign_engine ?? null,
      c.pr_base_branch ?? null,
      c.id,
    );
    expect(h.manager.isHeld(card.id)).toBe(true);
    expect(h.manager.isAtRetryCap(card.id)).toBe(true);
  });

  it('a stall whose notice failed to post is reported again', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form');
    h.persistSystemMessage.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    h.manager.noteRetryCapRefusal(h.epic().id, card.id);
    h.manager.noteRetryCapRefusal(h.epic().id, card.id);
    expect(h.persistSystemMessage).toHaveBeenCalledTimes(2);
  });

  it('withdrawn offers (pause, hold) are not counted as the manager ignoring a card', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form');
    const offer = () =>
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
    // Run, then pause before Auto start fires, several times over.
    for (let i = 0; i < EPIC_MANAGER_MAX_UNUSED_OFFERS + 2; i++) {
      offer();
      h.manager.pause(h.epic().id);
      h.now.value += 21 * 60_000;
    }
    // Held and released the same way.
    for (let i = 0; i < EPIC_MANAGER_MAX_UNUSED_OFFERS + 2; i++) {
      offer();
      h.manager.withdrawOffer(card.id);
    }

    // A normal run offers the card as usual: no stall, no notice.
    offer();
    expect(h.manager.isOffered(card.id)).toBe(true);
    expect(h.manager.isHeld(card.id)).toBe(false);
    expect(h.persistSystemMessage).not.toHaveBeenCalled();
  });

  it('a retry-cap refusal notifies once', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Payment form');
    h.manager.noteRetryCapRefusal(h.epic().id, card.id);
    h.manager.noteRetryCapRefusal(h.epic().id, card.id);
    expect(h.persistSystemMessage).toHaveBeenCalledTimes(1);
    expect(h.persistSystemMessage.mock.calls[0][0]).toBe(manager.id);
  });
});

describe('EpicManager waiting on a decision', () => {
  /** The manager's reply, stored the way the chat handler stores it. */
  function reply(h: Harness, opts: { asks?: boolean; forwards?: string } = {}): void {
    const id = opts.forwards
      ? plantUnstartedForward(h.managerId!, opts.forwards)
      : (() => {
          const messageId = uuidv4();
          getStmts().addMessage.run(
            messageId,
            h.managerId,
            'assistant',
            'reply',
            null,
            null,
            null,
            null,
            null,
            null,
            null,
          );
          return messageId;
        })();
    if (opts.asks) {
      getDb()
        .prepare('UPDATE messages SET metadata = ? WHERE id = ?')
        .run(JSON.stringify({ awaitingUserInput: true, awaitingUserInputKinds: ['ask'] }), id);
    }
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: h.managerId });
  }

  function personSays(h: Harness, content: string): void {
    getStmts().addMessage.run(
      uuidv4(),
      h.managerId,
      'user',
      content,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    h.manager.notePersonMessage(h.managerId!);
  }

  /** What the tick does: offers cards that are not already offered or waiting. */
  function tick(h: Harness, ...cards: KanbanCardRow[]): void {
    const ready = cards
      .filter((c) => !h.manager.isOffered(c.id) && !h.manager.isAwaitingDecision(c.id))
      .map((card) => ({ card, agentId: 'dev-1', phaseId: card.phase_id ?? null }));
    if (!ready.length) return;
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready,
      ownerUserId: OWNER,
    });
  }

  function offerCount(cardId: string): number | undefined {
    return (
      getDb()
        .prepare('SELECT offer_count FROM epic_manager_offers WHERE card_id = ?')
        .get(cardId) as { offer_count: number } | undefined
    )?.offer_count;
  }

  function wakes(h: Harness): string[] {
    return h.dispatchChat.mock.calls.map((c) => (c[0] as { content: string }).content);
  }

  function addPhase(h: Harness, ...cards: KanbanCardRow[]): string {
    const phaseId = uuidv4();
    getDb()
      .prepare(
        "INSERT INTO kanban_phases (id, epic_id, board_id, name, position) VALUES (?, ?, ?, 'P5', 0)",
      )
      .run(phaseId, h.epic().id, h.epic().board_id);
    for (const card of cards) {
      getDb().prepare('UPDATE kanban_cards SET phase_id = ? WHERE id = ?').run(phaseId, card.id);
    }
    return phaseId;
  }

  it('an unanswered ask stops offers for the card it declined, however long it stays open', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Phase 5 contract');
    tick(h, card);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    reply(h, { asks: true });

    expect(h.manager.isAwaitingDecision(card.id)).toBe(true);
    expect(h.manager.liveOffers(h.epic().id)).toEqual([]);
    for (let i = 0; i < EPIC_MANAGER_MAX_UNUSED_OFFERS + 2; i++) {
      h.now.value += 31 * 60_000;
      tick(h, card);
      h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
      await h.runTimers();
    }
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(offerCount(card.id)).toBe(0);
    expect(h.persistSystemMessage).not.toHaveBeenCalled();
    // Not a refusal: a start the person asks for still goes through.
    expect(h.manager.isHeld(card.id)).toBe(false);
  });

  it('holds the declined card when the turn ends before the wake delivery settles', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Declined in flight');
    let release: () => void = () => {};
    h.dispatchChat.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    tick(h, card);
    await h.runTimers();
    reply(h, { asks: true });
    release();
    await h.runTimers();

    expect(h.manager.isAwaitingDecision(card.id)).toBe(true);
    expect(h.manager.isOffered(card.id)).toBe(false);
  });

  it('keeps offering other cards, and a wake for them does not count as the answer', async () => {
    const h = setup();
    await briefed(h);
    const held = h.card('Held');
    tick(h, held);
    await h.runTimers();
    reply(h, { asks: true });

    const other = h.card('Other');
    tick(h, held, other);
    await h.runTimers();
    expect(wakes(h)).toHaveLength(2);
    expect(wakes(h)[1]).toContain(other.id);
    expect(wakes(h)[1]).not.toContain(held.id);

    // The manager starts it and says nothing more about the question.
    reply(h, { forwards: other.id });
    expect(h.manager.isAwaitingDecision(other.id)).toBe(false);
    expect(h.manager.isAwaitingDecision(held.id)).toBe(true);

    // A card declined in prose while the question is still open waits too.
    const third = h.card('Third');
    tick(h, held, third);
    await h.runTimers();
    reply(h);
    expect(h.manager.isAwaitingDecision(third.id)).toBe(true);
  });

  it('a card forwarded in the asking turn is not held', async () => {
    const h = setup();
    await briefed(h);
    const started = h.card('Started');
    const declined = h.card('Declined');
    tick(h, started, declined);
    await h.runTimers();
    reply(h, { asks: true, forwards: started.id });
    expect(h.manager.isAwaitingDecision(started.id)).toBe(false);
    expect(h.manager.isAwaitingDecision(declined.id)).toBe(true);
  });

  it('a card still queued for the manager is not taken as declined', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Not seen yet');
    h.busy.add(manager.id);
    tick(h, card);
    await h.runTimers();
    h.busy.delete(manager.id);
    reply(h, { asks: true });
    await h.runTimers();
    expect(wakes(h)).toHaveLength(1);
    expect(wakes(h)[0]).toContain(card.id);
  });

  it("offers resume with a clean count after the person's message", async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Phase 5 contract');
    tick(h, card);
    await h.runTimers();
    reply(h, { asks: true });
    h.now.value += 3 * 60 * 60_000;
    h.requestReevaluation.mockClear();

    personSays(h, 'Build it as planned');
    expect(h.manager.isAwaitingDecision(card.id)).toBe(false);
    reply(h);
    expect(h.requestReevaluation).toHaveBeenCalledWith(h.projectId);
    tick(h, card);
    await h.runTimers();
    expect(wakes(h)).toHaveLength(2);
    expect(wakes(h)[1]).toContain('### Ready to start');
    expect(wakes(h)[1]).toContain(card.id);
    expect(offerCount(card.id)).toBe(0);
  });

  it('asking again after the person asks what the question was keeps the card held', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Phase 5 contract');
    tick(h, card);
    await h.runTimers();
    reply(h, { asks: true });

    personSays(h, "What's the question?");
    h.busy.add(manager.id);
    // A tick lands mid-turn: the card is queued behind the manager's reply.
    tick(h, card);
    await h.runTimers();
    h.busy.delete(manager.id);
    reply(h, { asks: true });
    await h.runTimers();

    expect(h.manager.isAwaitingDecision(card.id)).toBe(true);
    expect(wakes(h)).toHaveLength(1);
  });

  it('an unrelated new question does not re-hold a phase the manager just started on', async () => {
    const h = setup();
    await briefed(h);
    const first = h.card('First');
    const second = h.card('Second');
    const phaseId = addPhase(h, first, second);
    h.manager.hold(h.epic().id, { phaseId }, 'Build phase 5?');
    reply(h);
    personSays(h, 'Yes, build it');
    reply(h, { asks: true, forwards: first.id });
    expect(h.manager.isAwaitingDecision(second.id)).toBe(false);
  });

  it('an explicit phase hold covers its cards until the person speaks, with no ask', async () => {
    const h = setup();
    await briefed(h);
    const inPhase = h.card('In phase');
    const later = h.card('Later in phase');
    const outside = h.card('Outside');
    const phaseId = addPhase(h, inPhase, later);
    tick(h, inPhase);
    await h.runTimers();
    const hold = h.manager.hold(h.epic().id, { phaseId }, 'Build phase 5 or set it aside?')!;
    reply(h);

    expect(h.manager.openHolds(h.epic().id)).toEqual([hold]);
    expect(hold.question).toBe('Build phase 5 or set it aside?');
    expect(h.manager.isOffered(inPhase.id)).toBe(false);
    expect(h.manager.isAwaitingDecision(inPhase.id)).toBe(true);
    expect(h.manager.isAwaitingDecision(later.id)).toBe(true);
    expect(h.manager.isAwaitingDecision(outside.id)).toBe(false);

    personSays(h, 'Go ahead');
    expect(h.manager.isAwaitingDecision(inPhase.id)).toBe(false);
    expect(h.manager.openHolds(h.epic().id)).toEqual([]);
  });

  it('a hold leaves its card out of a wake that was already queued', async () => {
    const h = setup();
    const manager = await briefed(h);
    const held = h.card('Held');
    const other = h.card('Other');
    h.busy.add(manager.id);
    tick(h, held, other);
    await h.runTimers();
    h.manager.hold(h.epic().id, { cardId: held.id }, 'Do we want this?');
    h.busy.delete(manager.id);
    reply(h);
    await h.runTimers();
    expect(wakes(h)).toHaveLength(1);
    expect(wakes(h)[0]).toContain(other.id);
    expect(wakes(h)[0]).not.toContain(held.id);
  });

  it('releasing a hold, starting its card, or pausing the epic ends it', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Held');
    const epicId = h.epic().id;
    const hold = () => h.manager.hold(epicId, { cardId: card.id }, 'Do we want this?')!;

    expect(h.manager.releaseHold(epicId, hold().id)).toBe(true);
    expect(h.manager.isAwaitingDecision(card.id)).toBe(false);
    hold();
    h.manager.noteWorkerStarted(card.id, epicId);
    expect(h.manager.isAwaitingDecision(card.id)).toBe(false);
    hold();
    h.manager.pause(epicId);
    expect(h.manager.isAwaitingDecision(card.id)).toBe(false);
  });

  it('a hold left by a replaced manager does not bind its successor', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Held');
    h.manager.hold(h.epic().id, { cardId: card.id }, 'Do we want this?');
    linkManager(h.epic().id, 'New manager');
    expect(h.manager.isAwaitingDecision(card.id)).toBe(false);
  });
});

describe('EpicManager worker events', () => {
  function worker(h: Harness, manager: SessionRow, column = 'In Progress') {
    const card = h.card('Payment form', column);
    const id = uuidv4();
    getStmts().createSession.run(id, 'dev-1', card.title, 'claude-code', 'm', 1, 0, 1);
    getDb()
      .prepare('UPDATE sessions SET spawned_from_session_id = ? WHERE id = ?')
      .run(manager.id, id);
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(id, card.id);
    return { card, sessionId: id };
  }

  it('batches several events into one wake', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    const b = worker(h, manager);

    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: b.sessionId,
      status: 'failed',
      failure_reason: 'fix_no_progress',
    });
    h.manager.noteBroadcast({ type: 'error', sessionId: a.sessionId, error: 'CLI exited 1' });
    expect(h.dispatchChat).not.toHaveBeenCalled();
    expect(h.timers.filter((t) => t.live)).toHaveLength(1);
    expect(h.timers[0].ms).toBe(3_000);
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`Finalize failed: \`${b.card.id}\``);
    expect(content).toContain('fix_no_progress');
    expect(content).toContain(`error: \`${a.card.id}\``);
    expect(content).toContain('CLI exited 1');
    expect(content).not.toContain('turn finished');
  });

  it('tells the manager to pick an engine on the machine when a worker review could not start its engine', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    const runId = uuidv4();
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (
          id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
          trigger_source, triggered_by_user_id, author_name, author_email, started_at,
          failure_reason, phase_detail
        ) VALUES (?, ?, ?, 'proj', 'b', 'abc', ?, 'failed', 'review', 'agent_block', 'u', 'T',
          't@x', 1, 'review_failed', ?)`,
      )
      .run(
        runId,
        a.card.id,
        a.sessionId,
        `idem-${runId}`,
        JSON.stringify({
          kind: 'review_engine_unavailable',
          machine: 'Ryans-MBP',
          engine: 'codex-cli',
          failure: 'broken_install',
          usableEngines: ['claude-code'],
          ref: null,
        }),
      );
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: a.sessionId,
      run_id: runId,
      status: 'failed',
      failure_reason: 'review_failed',
    });
    await h.runTimers();
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('Codex could not start on Ryans-MBP');
    expect(content).toContain('Engines that can start there: Claude Code');
  });

  it('tells the manager when a worker review stopped because the reviewer model was unavailable', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    // At the retry cap, so Finalize will not rerun it and the manager hears.
    const first = infraRun(a, 'reviewer_model_unavailable');
    const second = infraRun(a, 'reviewer_model_unavailable', first);
    const runId = uuidv4();
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (
          id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
          trigger_source, triggered_by_user_id, author_name, author_email, started_at,
          failure_reason, phase_detail, retry_of_run_id
        ) VALUES (?, ?, ?, 'proj', 'b', 'abc', ?, 'infra_error', 'review', 'agent_block', 'u', 'T',
          't@x', 1, 'reviewer_model_unavailable', ?, ?)`,
      )
      .run(
        runId,
        a.card.id,
        a.sessionId,
        `idem-${runId}`,
        JSON.stringify({
          kind: 'review_model_unavailable',
          engine: 'codex-cli',
          model: 'gpt-6-astra',
          cause: 'capacity',
          attempts: 4,
        }),
        second,
      );
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: a.sessionId,
      run_id: runId,
      status: 'infra_error',
      failure_reason: 'reviewer_model_unavailable',
    });
    await h.runTimers();
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('reviewer_model_unavailable');
    expect(content).toContain('Reviewer model gpt-6-astra (Codex) was unavailable (at capacity)');
  });

  function infraRun(
    a: { card: { id: string }; sessionId: string },
    reason: string,
    retryOf: string | null = null,
  ): string {
    const runId = uuidv4();
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (
          id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
          trigger_source, triggered_by_user_id, author_name, author_email, started_at,
          failure_reason, retry_of_run_id
        ) VALUES (?, ?, ?, 'proj', 'b', 'abc', ?, 'infra_error', 'ci', 'agent_block', 'u', 'T',
          't@x', 1, ?, ?)`,
      )
      .run(runId, a.card.id, a.sessionId, `idem-${runId}`, reason, retryOf);
    return runId;
  }

  it('does not wake for an infra failure that Finalize will retry on its own', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    const first = infraRun(a, 'container_unavailable');
    const second = infraRun(a, 'container_unavailable', first);
    for (const runId of [first, second]) {
      h.manager.noteBroadcast({
        type: 'finalize_run_completed',
        session_id: a.sessionId,
        run_id: runId,
        status: 'infra_error',
        failure_reason: 'container_unavailable',
      });
    }
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
  });

  it('wakes on the last infra retry and says the retries are used up', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    const first = infraRun(a, 'container_unavailable');
    const second = infraRun(a, 'container_unavailable', first);
    const last = infraRun(a, 'container_unavailable', second);
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: a.sessionId,
      run_id: last,
      status: 'infra_error',
      failure_reason: 'container_unavailable',
    });
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`Finalize failed: \`${a.card.id}\``);
    expect(content).toContain('container_unavailable (automatic retries used up: 2 of 2)');
  });

  it('wakes when an expected infra retry could not open', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    const runId = infraRun(a, 'container_unavailable');
    const evt = {
      session_id: a.sessionId,
      run_id: runId,
      status: 'infra_error',
      failure_reason: 'container_unavailable',
    };
    h.manager.noteBroadcast({ type: 'finalize_run_completed', ...evt });
    h.manager.noteBroadcast({ type: FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT, ...evt });
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`Finalize failed: \`${a.card.id}\``);
    expect(content).toContain('container_unavailable (the automatic retry could not start)');
  });

  it('still wakes on a CI-class failure of a recorded run', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    const runId = infraRun(a, 'step_failed');
    getDb().prepare(`UPDATE finalize_runs SET status = 'failed' WHERE id = ?`).run(runId);
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: a.sessionId,
      run_id: runId,
      status: 'failed',
      failure_reason: 'step_failed',
    });
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('step_failed');
    expect(content).not.toContain('retries used up');
  });

  it('does not wake when a worker turn ends', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
  });

  describe('idle worker with nothing to merge', () => {
    async function settle() {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    function addMessage(sessionId: string) {
      getStmts().addMessage.run(
        uuidv4(),
        sessionId,
        'assistant',
        'report written',
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );
    }

    it('wakes the manager once per turn end, naming the card', async () => {
      const commitsAhead = vi.fn(async () => 0);
      const h = setup({ workerCommitsAhead: commitsAhead });
      const manager = await briefed(h);
      const a = worker(h, manager);
      addMessage(a.sessionId);

      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      await h.runTimers();

      expect(commitsAhead).toHaveBeenCalledTimes(1);
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
      const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
      expect(content).toContain(`idle with no commits and no Finalize: \`${a.card.id}\``);
      expect(content).toContain('sessions.sh send');
      // The server leaves the card where it is; the manager decides.
      const card = getStmts().getKanbanCard.get(a.card.id) as KanbanCardRow;
      expect(card.column_id).toBe(h.cols['In Progress']);

      // The next turn end is checked again.
      h.dispatchChat.mockClear();
      addMessage(a.sessionId);
      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    });

    it('does not wake for a worker with commits ahead of its base', async () => {
      const h = setup({ workerCommitsAhead: async () => 2 });
      const manager = await briefed(h);
      const a = worker(h, manager);
      addMessage(a.sessionId);
      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });

    it('does not wake while the worker has a Finalize run in flight', async () => {
      const commitsAhead = vi.fn(async () => 0);
      const h = setup({ workerCommitsAhead: commitsAhead });
      const manager = await briefed(h);
      const a = worker(h, manager);
      addMessage(a.sessionId);
      const runId = uuidv4();
      getDb()
        .prepare(
          `INSERT INTO finalize_runs (
            id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
            trigger_source, triggered_by_user_id, author_name, author_email, started_at
          ) VALUES (?, ?, ?, 'proj', 'b', 'abc', ?, 'running', 'review', 'agent_block', 'u', 'T',
            't@x', 1)`,
        )
        .run(runId, a.card.id, a.sessionId, `idem-${runId}`);
      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
      expect(commitsAhead).not.toHaveBeenCalled();
    });

    it('does not wake for a worker waiting on a person', async () => {
      const h = setup({
        workerCommitsAhead: async () => 0,
        sessionNeedsInput: () => 'question',
      });
      const manager = await briefed(h);
      const a = worker(h, manager);
      addMessage(a.sessionId);
      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });

    it('does not wake once the worker closed its card', async () => {
      const h = setup({ workerCommitsAhead: async () => 0 });
      const manager = await briefed(h);
      const a = worker(h, manager, 'Done');
      addMessage(a.sessionId);
      h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: a.sessionId });
      await settle();
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });
  });

  it('drops a queued turn-end row instead of waking with it', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    getDb()
      .prepare(
        `INSERT INTO epic_manager_wake_queue (epic_id, kind, card_id, session_id, created_at)
         VALUES (?, 'turn_finished', ?, ?, 1)`,
      )
      .run(h.epic().id, a.card.id, a.sessionId);
    h.manager.noteBroadcast({ type: 'error', sessionId: a.sessionId, error: 'CLI exited 1' });
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`error: \`${a.card.id}\``);
    expect(content).not.toContain('turn finished');
    expect(content).not.toContain('undefined');
  });

  it('queues the wake while the manager turn runs and sends it when the turn ends', async () => {
    const h = setup();
    const manager = await briefed(h);
    const a = worker(h, manager);
    h.busy.add(manager.id);
    h.manager.noteBroadcast({ type: 'error', sessionId: a.sessionId, error: 'CLI exited 1' });
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();

    h.busy.delete(manager.id);
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: manager.id });
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect((h.dispatchChat.mock.calls[0][0] as { sessionId: string }).sessionId).toBe(manager.id);
  });

  it("waits for the manager's offline machine and delivers one current wake on reconnect", async () => {
    const machine = { offline: null as string | null };
    const h = setup({ managerMachineWait: () => machine.offline });
    const manager = await briefed(h);
    getDb()
      .prepare('UPDATE kanban_epics SET autonomous_enabled_by = ? WHERE id = ?')
      .run(OWNER, h.epic().id);
    const a = worker(h, manager);
    const b = worker(h, manager);
    machine.offline = 'Alice MacBook';

    h.manager.noteBroadcast({ type: 'error', sessionId: a.sessionId, error: 'CLI exited 1' });
    await h.runTimers();
    h.manager.noteBroadcast({ type: 'error', sessionId: b.sessionId, error: 'CLI exited 2' });
    await h.runTimers();

    expect(h.dispatchChat).not.toHaveBeenCalled();
    expect(h.manager.machineWaitFor(h.epic().id)).toBe('Alice MacBook');
    const waits = h.persistSystemMessage.mock.calls.filter(
      (c) => (c[2] as { kind: string }).kind === 'epic_manager_waiting_for_machine',
    );
    expect(waits).toHaveLength(1);
    expect(waits[0][0]).toBe(manager.id);
    expect(waits[0][1]).toMatch(/^Waiting for Alice MacBook/);
    expect(h.broadcast).toHaveBeenCalledWith({ type: 'kanban_update', projectId: h.projectId });

    machine.offline = null;
    h.manager.machineConnected();
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const msg = h.dispatchChat.mock.calls[0][0] as {
      content: string;
      _desktopTurnSource: unknown;
    };
    expect(msg.content).toContain(`error: \`${a.card.id}\``);
    expect(msg.content).toContain(`error: \`${b.card.id}\``);
    expect(msg._desktopTurnSource).toEqual({
      kind: 'epic-manager',
      actingForUserId: OWNER,
      ref: h.epic().id,
    });
    expect(h.manager.machineWaitFor(h.epic().id)).toBeNull();
  });

  it('keeps offers live while the manager waits for its machine', async () => {
    const machine = { offline: null as string | null };
    const h = setup({ managerMachineWait: () => machine.offline });
    await briefed(h);
    const card = h.card('Ready');
    machine.offline = 'Alice MacBook';
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();
    expect(h.manager.machineWaitFor(h.epic().id)).toBe('Alice MacBook');
    for (let i = 0; i < 6; i++) {
      h.now.value += 20 * 60_000;
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
      await h.runTimers();
    }
    expect(h.manager.isOffered(card.id)).toBe(true);
    expect(h.manager.isHeld(card.id)).toBe(false);
    expect(h.dispatchChat).not.toHaveBeenCalled();
  });

  it('turns Done and Cancelled moves into events, but not the first look', async () => {
    const h = setup();
    await briefed(h);
    const shipped = h.card('Shipped', 'Review');
    const dropped = h.card('Dropped', 'To Do');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);

    h.moveCard(shipped.id, 'Done');
    h.moveCard(dropped.id, 'Cancelled');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    await h.runTimers();

    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain(`Done: \`${shipped.id}\``);
    expect(content).toContain(`Cancelled: \`${dropped.id}\``);
  });

  it('asks for a readiness re-check on board changes', async () => {
    const h = setup();
    h.manager.noteBroadcast({ type: 'kanban_update', projectId: h.projectId });
    expect(h.requestReevaluation).toHaveBeenCalledWith(h.projectId);
  });

  it('ignores sessions that are not linked to a managed epic', async () => {
    const h = setup();
    await briefed(h);
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: 'random-session' });
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
  });
});

describe('EpicManager inactivity fallback', () => {
  const idleMs = 30 * 60_000;
  const tick = (h: Harness) => h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));

  it('wakes once after 30 quiet minutes even when no card becomes ready', async () => {
    const h = setup();
    await briefed(h);
    h.card('Waiting for review', 'Review');
    tick(h);
    h.now.value += idleMs - 1;
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    h.now.value++;
    tick(h);
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0][0].content).toContain('30 minutes without activity');
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
  });

  it.each(['stream', 'session-event', 'thinking', 'message_added', 'finalize_run_step_state'])(
    '%s from a worker resets the quiet period without waking the manager',
    async (type) => {
      const h = setup();
      await briefed(h);
      const card = h.card('Working', 'In Progress');
      const workerId = uuidv4();
      getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(workerId, card.id);
      tick(h);
      h.now.value += idleMs - 1;
      h.manager.noteBroadcast({ type, sessionId: workerId });
      h.now.value += idleMs - 1;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
      h.now.value++;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    },
  );

  it("the manager's own activity does not extend a delivered offer", async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Ready');
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    await h.runTimers();
    h.now.value += 21 * 60_000;
    expect(h.manager.isOffered(card.id)).toBe(true);
    h.manager.noteBroadcast({ type: 'stream', sessionId: h.managerId });
    h.now.value += idleMs - 21 * 60_000 - 1;
    expect(h.manager.isOffered(card.id)).toBe(true);
    h.now.value++;
    expect(h.manager.isOffered(card.id)).toBe(false);
  });

  it('drops a queued inactivity wake if activity resumes before delivery', async () => {
    const h = setup();
    await briefed(h);
    tick(h);
    h.now.value += idleMs;
    tick(h);
    h.manager.noteBroadcast({ type: 'stream', sessionId: h.managerId });
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
  });

  it('ignores unrelated broadcasts and does not postpone fallback on unchanged ticks', async () => {
    const h = setup();
    await briefed(h);
    tick(h);
    for (let i = 0; i < 30; i++) {
      h.now.value += 60_000;
      h.manager.noteBroadcast({ type: 'stream', sessionId: 'unrelated' });
      h.manager.noteBroadcast({ type: 'kanban_update', projectId: h.projectId });
      tick(h);
    }
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
  });

  it('retries a failed fallback delivery without losing it', async () => {
    const h = setup();
    await briefed(h);
    tick(h);
    h.now.value += idleMs;
    tick(h);
    h.dispatchChat.mockRejectedValueOnce(new Error('temporary failure'));
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(2);
    expect(h.dispatchChat.mock.calls[1][0].content).toContain('30 minutes without activity');
  });

  it('sends worker outcomes even when worker activity has postponed fallback', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Working', 'In Progress');
    const workerId = uuidv4();
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(workerId, card.id);
    h.manager.noteBroadcast({ type: 'stream', sessionId: workerId });
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: workerId });
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
    h.manager.noteBroadcast({ type: 'error', sessionId: workerId, error: 'CLI exited 1' });
    expect(h.timers.filter((t) => t.live).map((t) => t.ms)).toEqual([3_000]);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0][0].content).toContain('error');
    expect(h.dispatchChat.mock.calls[0][0].content).not.toContain('turn finished');
    expect(h.dispatchChat.mock.calls[0][0].content).not.toContain('Fallback check');
  });

  it('cancels fallback on pause and gives resumed epics a fresh quiet period', async () => {
    const h = setup();
    await briefed(h);
    tick(h);
    h.now.value += idleMs;
    tick(h);
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(h.epic().id);
    h.manager.pause(h.epic().id);
    await h.runTimers();
    h.now.value += idleMs;
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    getDb().prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(h.epic().id);
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    h.now.value += idleMs;
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
  });

  describe('while the epic waits on a person', () => {
    const waiting = () => {
      const needs = new Map<string, NeedsInputKind>();
      const h = setup({ sessionNeedsInput: (id) => needs.get(id) ?? null });
      return { h, needs };
    };
    const addWorker = (h: Harness, title: string, column = 'In Progress'): string => {
      const card = h.card(title, column);
      const id = uuidv4();
      getStmts().createSession.run(id, 'dev-1', title, 'claude-code', 'm', 1, 0, 1);
      getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(id, card.id);
      return id;
    };

    it('does not wake while every worker waits on an approval', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      needs.set(addWorker(h, 'Deploy'), 'approval');
      needs.set(addWorker(h, 'Migrate', 'Review'), 'credential');
      tick(h);
      for (let i = 0; i < 4; i++) {
        h.now.value += idleMs;
        tick(h);
        await h.runTimers();
      }
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });

    it('does not wake while the manager waits on its own question', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      needs.set(h.managerId!, 'question');
      tick(h);
      h.now.value += idleMs * 2;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });

    it('treats a disputed run as waiting once the manager took it to the person', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      const workerId = addWorker(h, 'Disputed', 'Review');
      const card = epicCards(h).find((c) => c.session_id === workerId)!;
      const runId = uuidv4();
      getDb()
        .prepare(
          `INSERT INTO finalize_runs (
            id, card_id, session_id, project_id, branch, head_sha, idempotency_key, status, phase,
            trigger_source, triggered_by_user_id, author_name, author_email, started_at
          ) VALUES (?, ?, ?, 'proj', 'b', 'abc', ?, 'disputed', 'review', 'agent_block', 'u', 'T',
            't@x', 1)`,
        )
        .run(runId, card.id, workerId, `idem-${runId}`);
      tick(h);
      h.now.value += idleMs;
      tick(h);
      await h.runTimers();
      // The ruling is the manager's until it asks the person.
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
      h.dispatchChat.mockClear();
      needs.set(h.managerId!, 'question');
      h.now.value += idleMs * 2;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });

    it('does not wake while the only open card is a stalled To Do card', async () => {
      const { h } = waiting();
      await briefed(h);
      const card = h.card('Stuck');
      getDb()
        .prepare(
          `INSERT INTO epic_manager_offers (card_id, epic_id, offered_at, offer_count, attempts, stalled_at)
           VALUES (?, ?, NULL, 3, 0, ?)`,
        )
        .run(card.id, h.epic().id, h.now.value);
      tick(h);
      h.now.value += idleMs * 2;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
    });

    it('still wakes when one worker waits on a person and another has stalled', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      needs.set(addWorker(h, 'Deploy'), 'approval');
      addWorker(h, 'Stalled');
      tick(h);
      h.now.value += idleMs;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
      expect(h.dispatchChat.mock.calls[0][0].content).toContain('30 minutes without activity');
    });

    it('still wakes for an idle third-attempt worker beside one waiting on approval', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      needs.set(addWorker(h, 'Deploy'), 'approval');
      const lastTry = addWorker(h, 'Third try');
      const card = epicCards(h).find((c) => c.session_id === lastTry)!;
      for (let i = 0; i < 3; i++) h.manager.noteWorkerStarted(card.id, h.epic().id);
      expect(h.manager.isAtRetryCap(card.id)).toBe(true);
      tick(h);
      h.now.value += idleMs;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    });

    it('still wakes for a card at the retry cap that was not reported to a person', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      needs.set(addWorker(h, 'Deploy'), 'approval');
      const card = h.card('Capped', 'In Progress');
      for (let i = 0; i < 3; i++) h.manager.noteWorkerStarted(card.id, h.epic().id);
      tick(h);
      h.now.value += idleMs;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    });

    it('still wakes when an open card has no live worker', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      needs.set(addWorker(h, 'Deploy'), 'approval');
      h.card('Orphaned', 'Review');
      tick(h);
      h.now.value += idleMs;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    });

    it('restarts the quiet period once the approval is answered', async () => {
      const { h, needs } = waiting();
      await briefed(h);
      const workerId = addWorker(h, 'Deploy');
      needs.set(workerId, 'approval');
      tick(h);
      h.now.value += idleMs * 3;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
      // Answered: the worker no longer waits, and the answer is activity.
      needs.delete(workerId);
      h.manager.noteBroadcast({
        type: 'session_needs_input',
        sessionId: workerId,
        needsInput: null,
      });
      h.now.value += idleMs - 1;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).not.toHaveBeenCalled();
      h.now.value++;
      tick(h);
      await h.runTimers();
      expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    });
  });

  it('drops a fallback held behind a busy manager when its turn ends', async () => {
    const h = setup();
    await briefed(h);
    tick(h);
    h.now.value += idleMs;
    h.busy.add(h.managerId!);
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    h.busy.delete(h.managerId!);
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: h.managerId });
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
  });

  it.each(['unlinked', 'archived'])('never nudges a %s manager', async (state) => {
    const h = setup();
    await briefed(h);
    tick(h);
    if (state === 'unlinked') getStmts().setEpicManagerSession.run(null, h.epic().id);
    if (state === 'archived') {
      getDb()
        .prepare("UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?")
        .run(h.managerId);
    }
    h.now.value += idleMs;
    tick(h);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
  });
});

describe('EpicManager pause', () => {
  it('cancels pending auto starts and drops queued wakes', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Payment form');
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(h.epic().id);
    h.manager.pause(h.epic().id);
    await h.runTimers();

    expect(h.cancelAutoStarts).toHaveBeenCalledWith(manager.id);
    expect(h.dispatchChat).not.toHaveBeenCalled();
    expect(h.manager.isOffered(card.id)).toBe(false);
  });

  it('still delivers the completion notice', async () => {
    const h = setup();
    await briefed(h);
    h.manager.noteWorkerEvent(h.epic().id, { kind: 'epic_complete', detail: 'all done' });
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(h.epic().id);
    h.manager.pause(h.epic().id);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect((h.dispatchChat.mock.calls[0][0] as { content: string }).content).toContain(
      'epic complete',
    );
  });

  it('asks for manual testing steps covering the shipped cards when the epic completes', async () => {
    const h = setup();
    await briefed(h);
    const shipped = h.card('Payment form', 'Done');
    const open = h.card('Receipt email', 'To Do');
    h.manager.noteWorkerEvent(h.epic().id, { kind: 'epic_complete', detail: 'all done' });
    await h.runTimers();
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).toContain('Epic complete: post manual testing steps');
    expect(content).toContain('How to test this epic');
    expect(content.indexOf('Epic complete: audit the spec first')).toBeGreaterThan(-1);
    expect(content.indexOf('Epic complete: audit the spec first')).toBeLessThan(
      content.indexOf('Epic complete: post manual testing steps'),
    );
    expect(content).toContain(`\`${shipped.id}\` Payment form`);
    expect(content).not.toContain(open.id);
  });

  it('does not ask for testing steps on an ordinary wake', async () => {
    const h = setup();
    await briefed(h);
    h.manager.noteWorkerEvent(h.epic().id, { kind: 'phase_complete', detail: 'phase 1' });
    await h.runTimers();
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    expect(content).not.toContain('manual testing steps');
  });
});

describe('EpicManager wake delivery', () => {
  function workerFor(h: Harness, manager: SessionRow) {
    const card = h.card('Payment form', 'In Progress');
    const id = uuidv4();
    getStmts().createSession.run(id, 'dev-1', card.title, 'claude-code', 'm', 1, 0, 1);
    getDb()
      .prepare('UPDATE sessions SET spawned_from_session_id = ? WHERE id = ?')
      .run(manager.id, id);
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(id, card.id);
    return { card, sessionId: id };
  }

  it('keeps the batch when delivery fails once and delivers it on the retry', async () => {
    const h = setup();
    const manager = await briefed(h);
    const w = workerFor(h, manager);
    const ready = h.card('Ready card');
    h.manager.offerReady({
      projectId: h.projectId,
      epic: h.epic(),
      phase: null,
      ready: [{ card: ready, agentId: 'dev-1', phaseId: null }],
      ownerUserId: OWNER,
    });
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: w.sessionId,
      status: 'failed',
      failure_reason: 'fix_no_progress',
    });
    h.dispatchChat.mockRejectedValueOnce(new Error('CLI spawn failed'));

    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    // A retry is armed with backoff; nothing was lost.
    const retry = h.timers.filter((t) => t.live);
    expect(retry).toHaveLength(1);
    expect(retry[0].ms).toBe(30_000);

    // An event that arrives while the retry waits joins the next wake.
    h.manager.noteBroadcast({ type: 'error', sessionId: w.sessionId, error: 'late error' });
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(2);
    const content = (h.dispatchChat.mock.calls[1][0] as { content: string }).content;
    expect(content).toContain('fix_no_progress');
    expect(content).toContain(`\`${ready.id}\` Ready card`);
    expect(content).toContain('late error');
    // Delivered rows are gone; nothing is sent twice.
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(2);
  });

  it('items queued while a wake is out go in the next wake, not lost or duplicated', async () => {
    const h = setup();
    const manager = await briefed(h);
    const w = workerFor(h, manager);
    let finish: () => void = () => {};
    h.dispatchChat.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    h.manager.noteBroadcast({ type: 'error', sessionId: w.sessionId, error: 'first' });
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);

    h.manager.noteBroadcast({ type: 'error', sessionId: w.sessionId, error: 'second' });
    await h.runTimers(); // in flight: holds
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);

    finish();
    await h.runTimers();
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(2);
    const second = (h.dispatchChat.mock.calls[1][0] as { content: string }).content;
    expect(second).toContain('second');
    expect(second).not.toContain('first');
  });

  it('a restart delivers wakes that were queued but never sent', async () => {
    const h = setup();
    const manager = await briefed(h);
    const w = workerFor(h, manager);
    h.manager.noteBroadcast({ type: 'error', sessionId: w.sessionId, error: 'before restart' });
    // The process dies before the debounce fires.
    h.manager.stopAll();

    const dispatchChat = vi.fn(async () => {});
    const timers: Array<() => void> = [];
    const after = new EpicManager({
      stmts: getStmts(),
      db: getDb(),
      setSessionOwner: () => {},
      cancelAutoStarts: () => {},
      dispatchChat,
      isSessionBusy: () => false,
      persistSystemMessage: () => {},
      broadcast: () => {},
      setTimer: (fn) => {
        timers.push(fn);
        return fn;
      },
      clearTimer: () => {},
    });
    after.resume();
    for (const fn of timers.splice(0)) fn();
    await Promise.resolve();

    // The file shares one database, so other epics' leftovers resume too.
    const mine = dispatchChat.mock.calls.filter(
      (call) => ((call as unknown[])[0] as { sessionId: string }).sessionId === manager.id,
    );
    expect(mine).toHaveLength(1);
    expect(JSON.stringify(mine[0])).toContain('before restart');
  });
});

describe('EpicManager card diff across restarts', () => {
  it('a card that reached Done while the server was down is reported after restart', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Shipped while down', 'Review');
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    h.manager.stopAll();

    h.moveCard(card.id, 'Done');
    // A fresh manager instance, as after a restart, on the same database.
    const dispatchChat = vi.fn(async () => {});
    const timers: Array<() => void> = [];
    const after = new EpicManager({
      stmts: getStmts(),
      db: getDb(),
      setSessionOwner: () => {},
      cancelAutoStarts: () => {},
      dispatchChat,
      isSessionBusy: () => false,
      persistSystemMessage: () => {},
      broadcast: () => {},
      setTimer: (fn) => {
        timers.push(fn);
        return fn;
      },
      clearTimer: () => {},
    });
    after.observeCards(h.epic(), epicCards(h), columnNames(h));
    for (const fn of timers.splice(0)) fn();
    await Promise.resolve();

    const contents = dispatchChat.mock.calls.map(
      (call) => ((call as unknown[])[0] as { content: string }).content,
    );
    expect(contents.some((c) => c.includes(`Done: \`${card.id}\``))).toBe(true);
  });
});

describe('EpicManager phase completions', () => {
  it('keeps every phase completion queued during a busy manager turn', async () => {
    const h = setup();
    const manager = await briefed(h);
    h.busy.add(manager.id);
    // A cascade through already-complete phases while the manager works.
    for (const [id, name] of [
      ['phase-a', 'Data model'],
      ['phase-b', 'API'],
      ['phase-c', 'UI'],
    ]) {
      h.manager.noteWorkerEvent(h.epic().id, {
        kind: 'phase_complete',
        phaseId: id,
        detail: `phase "${name}" is complete`,
      });
    }
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();

    h.busy.delete(manager.id);
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: manager.id });
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const content = (h.dispatchChat.mock.calls[0][0] as { content: string }).content;
    for (const id of ['phase-a', 'phase-b', 'phase-c']) {
      expect(content).toContain(`phase complete: phase \`${id}\``);
    }
    expect(content).toContain('phase "Data model" is complete');
    expect(content).toContain('phase "UI" is complete');
  });
});

describe('EpicManager disputed reviews', () => {
  it('wakes the manager with both sides of each upheld dispute', async () => {
    const h = setup();
    const manager = await briefed(h);
    const card = h.card('Payment form', 'In Progress');
    const workerId = uuidv4();
    getStmts().createSession.run(workerId, 'dev-1', card.title, 'claude-code', 'm', 1, 0, 1);
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(workerId, card.id);
    getStmts().addMessage.run(
      uuidv4(),
      workerId,
      'system',
      'Finalize stopped',
      null,
      null,
      null,
      JSON.stringify({
        kind: 'finalize_review_disputed',
        runId: 'run-d',
        disputes: [
          {
            file_path: 'server/pay.ts',
            line_start: 12,
            line_end: 12,
            reason: 'The null check already runs in validate().',
            finding: 'Missing null check on amount.',
          },
        ],
      }),
      null,
      null,
      null,
    );

    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: workerId,
      run_id: 'run-d',
      status: 'disputed',
      failure_reason: 'review_disputed',
      suppressPush: true,
    });
    await h.runTimers();

    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    const msg = h.dispatchChat.mock.calls[0][0] as { content: string; sessionId: string };
    expect(msg.sessionId).toBe(manager.id);
    expect(msg.content).toContain(`review disputed: \`${card.id}\``);
    expect(msg.content).toContain('### Disputed reviews');
    expect(msg.content).toContain(`Worker session \`${workerId}\`, Finalize run \`run-d\``);
    expect(msg.content).toContain('server/pay.ts:12');
    expect(msg.content).toContain('Worker: The null check already runs in validate().');
    expect(msg.content).toContain('Reviewer: Missing null check on amount.');
    expect(msg.content).toContain('/finalize/dispute-ruling');
    expect(msg.content).toContain('agenthub:ask');
  });

  it('tells the manager a disputed QA result is with the person, and offers no ruling', async () => {
    const h = setup();
    await briefed(h);
    const card = h.card('Payment form', 'In Progress');
    const workerId = uuidv4();
    getStmts().createSession.run(workerId, 'dev-1', card.title, 'claude-code', 'm', 1, 0, 1);
    getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(workerId, card.id);
    h.manager.noteBroadcast({
      type: 'finalize_run_completed',
      session_id: workerId,
      run_id: 'run-q',
      status: 'disputed',
      failure_reason: 'qa_disputed',
    });
    await h.runTimers();
    const msg = h.dispatchChat.mock.calls[0][0] as { content: string };
    expect(msg.content).toContain('the worker and QA disagree on a finding');
    expect(msg.content).not.toContain('/finalize/dispute-ruling');
  });
});

describe('EpicManager on a paused project', () => {
  it('keeps wakes until a tick is allowed again, then delivers them together', async () => {
    const project = { id: 'p', name: 'P', autonomy: PAUSED } as unknown as Project;
    const h = setup({ findProject: () => project });
    project.autonomy = autonomy();
    await briefed(h);
    project.autonomy = PAUSED;

    const card = h.card('Cart', 'In Progress');
    h.manager.noteWorkerEvent(h.epic().id, { kind: 'error', cardId: card.id, detail: 'boom' });
    await h.runTimers();
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();

    project.autonomy = autonomy();
    h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0]![0].content).toContain('boom');
  });

  it('says in the next wake, once, why offers stopped, and sends no wake only for that', async () => {
    const project = { id: 'p', name: 'P', autonomy: autonomy() } as unknown as Project;
    const h = setup({ findProject: () => project });
    await briefed(h);
    const remove = registerAutomaticWorkCheck(
      'cap',
      () => 'cap',
      () => 'The cap was reached: $5.00 of $5.00.',
    );
    h.manager.noteOffersHeld(h.epic().id, 'The cap was reached: $5.00 of $5.00.');
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    const event = (detail: string) =>
      h.manager.noteWorkerEvent(h.epic().id, { kind: 'error', detail });
    event('boom');
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    remove();
    await h.runTimers();
    event('again');
    await h.runTimers();
    const wakes = h.dispatchChat.mock.calls.map((c) => c[0].content as string);
    expect(wakes).toHaveLength(2);
    expect(wakes[0]).toContain('The cap was reached: $5.00 of $5.00.');
    expect(wakes[1]).not.toContain('The cap was reached');
  });

  /** An epic whose completion was queued behind a busy manager, then held by a pause. */
  async function completedWhilePaused(project: Project): Promise<Harness> {
    const h = setup({ findProject: () => project });
    const manager = await briefed(h);
    h.card('Cart', 'Done');
    h.busy.add(manager.id);
    h.manager.noteWorkerEvent(h.epic().id, { kind: 'epic_complete', detail: 'all done' });
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(h.epic().id);
    h.manager.pause(h.epic().id);
    await h.runTimers();

    if (project.autonomy) project.autonomy = { ...project.autonomy, paused: true };
    h.busy.delete(manager.id);
    h.manager.noteBroadcast({ type: 'awaiting_input', sessionId: manager.id });
    return h;
  }

  it('delivers a completion held by a pause once, on resume, though the epic has no more ticks', async () => {
    const project = { id: 'p', name: 'P', autonomy: autonomy() } as unknown as Project;
    const h = await completedWhilePaused(project);
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();

    project.autonomy = autonomy();
    h.manager.releaseHeldWakes('another-project');
    expect(h.timers.filter((t) => t.live && t.ms === 0)).toHaveLength(0);
    h.manager.releaseHeldWakes(h.projectId);
    expect(h.timers.filter((t) => t.live).map((t) => t.ms)).toEqual([0]);
    for (let i = 0; i < 3; i++) await h.runTimers();
    h.manager.releaseHeldWakes(h.projectId);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0]![0].content).toContain('all done');
  });

  it('delivers a completion held because its owner is gone, as whoever took over', async () => {
    const project = { id: 'p', name: 'P', autonomy: autonomy() } as unknown as Project;
    const remove = registerAutomaticWorkCheck('test_owner', (p) =>
      p.autonomy!.ownerUserId === 'gone' ? 'autonomy_owner_missing' : null,
    );
    const h = await completedWhilePaused(project);
    project.autonomy = autonomy({ ownerUserId: 'gone' });
    await h.runTimers();
    expect(h.dispatchChat).not.toHaveBeenCalled();
    project.autonomy = takenOverAutonomy(project.autonomy!, 'new-owner');
    h.manager.releaseHeldWakes(h.projectId);
    await h.runTimers();
    remove();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0]![0].content).toContain('all done');
    expect(session(h.dispatchChat.mock.calls[0]![0].sessionId as string).owner_user_id).toBe(
      'new-owner',
    );
  });

  it('delivers it without a resume too, once whatever held it is gone', async () => {
    const project = { id: 'p', name: 'P', autonomy: autonomy() } as unknown as Project;
    const h = await completedWhilePaused(project);
    await h.runTimers();
    project.autonomy = { ...PAUSED, enabled: false };
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['without the option', undefined],
    ['with it turned off', autonomy({ enabled: false })],
  ])('holds no completion on a project %s', async (_name, option) => {
    const project = { id: 'p', name: 'P', autonomy: option } as unknown as Project;
    const h = await completedWhilePaused(project);
    await h.runTimers();
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
  });
});

describe('who the automatic manager runs as', () => {
  /** Owner of the manager's chat, whose sign-ins the turn uses, when the wake goes out. */
  async function wakeOwner(option: Project['autonomy']) {
    const project = { id: 'p', name: 'P', autonomy: option } as unknown as Project;
    const h = setup({ findProject: () => project });
    const owners: Array<string | null | undefined> = [];
    h.dispatchChat.mockImplementation(async (msg: Record<string, unknown>) => {
      owners.push(session(msg.sessionId as string).owner_user_id);
    });
    h.manager.kickoff(h.projectId, h.epic(), OWNER);
    await h.runTimers();
    return { h, owners };
  }

  it('is the project owner, not the person who started the epic, and the first wake keeps its brief', async () => {
    const { h, owners } = await wakeOwner(autonomy({ ownerUserId: 'creator' }));
    expect(owners).toEqual(['creator']);
    expect(h.persistSystemMessage).toHaveBeenCalledWith(
      h.managerId,
      expect.stringContaining('runs as the person named in its Autonomy settings'),
      expect.objectContaining({ previousOwnerUserId: OWNER, ownerUserId: 'creator' }),
    );
    const plain = await wakeOwner(undefined);
    const brief = (x: Harness) => (x.dispatchChat.mock.calls[0]![0].content as string).length;
    expect(brief(h)).toBe(brief(plain.h));

    h.manager.noteWorkerEvent(h.epic().id, { kind: 'error', detail: 'boom' });
    await h.runTimers();
    expect(owners).toEqual(['creator', 'creator']);
    expect(h.persistSystemMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['without the option', undefined],
    ['with it turned off', autonomy({ enabled: false, ownerUserId: 'creator' })],
  ])('stays the starter on a project %s', async (_name, option) => {
    const { h, owners } = await wakeOwner(option);
    expect(owners).toEqual([OWNER]);
    expect(h.persistSystemMessage).not.toHaveBeenCalled();
  });
});

describe('EpicManager without an engine to run on', () => {
  const START = Date.UTC(2027, 0, 1, 22, 18);
  const RESET = Date.UTC(2027, 1, 1);
  const MINUTE = 60_000;

  function outOfEngines() {
    let codex = false;
    const now = { value: START };
    const h = setup({
      now: () => now.value,
      managerEngineOut: (manager) =>
        sessionEngineOut(manager, (engine) => codex && engine === 'codex-cli', now.value),
    });
    getStmts().updateSessionFailoverExhausted.run(
      serializeExhaustedEngines(recordExhaustedEngine({}, 'claude-code', START, RESET)),
      h.managerId,
    );
    const ready = h.card('Ready card');
    const inProgress = h.card('Worker card', 'In Progress');
    const offer = () =>
      h.manager.offerReady({
        projectId: h.projectId,
        epic: h.epic(),
        phase: null,
        ready: [{ card: ready, agentId: 'dev-1', phaseId: null }],
        ownerUserId: OWNER,
      });
    /** What the autonomous tick does, once a minute. */
    const pass = async (minutes: number) => {
      for (let i = 0; i < minutes; i++) {
        now.value += MINUTE;
        h.manager.observeCards(h.epic(), epicCards(h), columnNames(h));
        offer();
        await h.runTimers();
      }
    };
    return { h, now, ready, inProgress, pass, signInToCodex: () => (codex = true) };
  }

  it('is not woken before access returns, and keeps what happened for then', async () => {
    const { h, now, ready, inProgress, pass } = outOfEngines();
    h.manager.noteWorkerEvent(h.epic().id, { kind: 'finalize_failed', cardId: inProgress.id });
    await pass(24 * 60);
    expect(h.dispatchChat).not.toHaveBeenCalled();
    // Nor is a card given up because offers the manager never saw ran out.
    expect(h.persistSystemMessage).not.toHaveBeenCalled();
    expect(h.manager.isHeld(ready.id)).toBe(false);

    now.value = RESET;
    await pass(1);
    expect(h.dispatchChat).toHaveBeenCalledTimes(1);
    expect(h.dispatchChat.mock.calls[0]![0].content).toContain(inProgress.title);
  });

  it('is woken as soon as another engine can take over', async () => {
    const { h, pass, signInToCodex } = outOfEngines();
    await pass(65);
    expect(h.dispatchChat).not.toHaveBeenCalled();
    signInToCodex();
    await pass(1);
    expect(h.dispatchChat).toHaveBeenCalled();
  });

  it('notifies the owner, and only for a session that manages an epic', () => {
    const { h } = outOfEngines();
    expect(h.manager.noteEngineOut(h.managerId!, 'claude-code')).toBe(true);
    expect(h.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: EPIC_MANAGER_ENGINE_OUT_EVENT,
        sessionId: h.managerId,
        ownerUserId: OWNER,
        engine: 'Claude Code',
      }),
    );
    expect(h.manager.noteEngineOut('some-other-session', 'claude-code')).toBe(false);
  });
});
