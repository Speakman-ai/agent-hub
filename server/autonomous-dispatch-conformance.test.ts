/**
 * Conformance test for formal/autonomous-dispatch: drives the real dispatch
 * code in `autonomous.ts` (tick, manager forward, the `BEGIN IMMEDIATE` slot
 * claim, the guarded worker-start rollback, phase completion and advance)
 * against a real SQLite board, and checks the TLA+ model's invariants after
 * every step. A code change that breaks a rule fails here even when TLC on the
 * model still passes, because the model never sees the code.
 *
 * better-sqlite3 is synchronous, so the only interleavings are at await
 * points: a tick suspended on its offer, and a worker start suspended on its
 * environment setup. Both are handed to fast-check's scheduler, which picks
 * the order they resume in. Everything else is a generated command run
 * between those resumptions: ticks, manager forwards of any card (the model's
 * `ManagerForwardsAny`), people moving cards, Finalize moves, blockers, spec
 * locks, Run/Stop phase, and workers ending or failing.
 *
 * Invariants use the model's names. The claim-time rules (PhaseOrder,
 * NoDispatchWithUnresolvedBlockers, NoBuildDispatchWithOpenSpec) are checked
 * at the moment a claim commits, against the board, not against what the code
 * checked. Column semantics are spelled out here from the column names rather
 * than reusing the code's helpers, so a change to those helpers is caught too.
 *
 * Reproduce a failure with FC_SEED=<seed> (and FC_PATH=<path> to replay the
 * shrunk case); FC_RUNS raises the run count for a local soak.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fc from 'fast-check';
import { v4 as uuidv4 } from 'uuid';
import type { AppConfig, ChatMessage, Project, Stmts } from './types.js';

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
  schedule: vi.fn(() => ({ stop: vi.fn() })),
}));

vi.mock('./session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./session-ownership.js')>();
  return {
    ...real,
    setSessionOwner: vi.fn(),
    resolveAutonomousOwnerUserId: vi.fn(() => 'fc-operator'),
  };
});

// The first turn's context loaders read replays and uploads from disk. They
// stay async, so the turn still awaits before environment setup.
vi.mock('./replays/replay-context-loader.js', () => ({
  loadCardReplayContext: vi.fn(async () => null),
}));
vi.mock('./card-attachments.js', () => ({
  loadCardUploadAttachments: vi.fn(async () => []),
}));

const { getDb, getStmts } = await import('./db.js');
const {
  initAutonomous,
  spawnEpicWorkerForCard,
  runAutonomousLoop,
  runAutonomousLoopForEpic,
  runAutonomousLoopForPhase,
  startAutonomousPhase,
  stopAutonomousPhase,
} = await import('./autonomous.js');
type EpicManagerPort = import('./autonomous.js').EpicManagerPort;

const CARD_COUNT = 4;
const DONE = 'Done';
const CANCELLED = 'Cancelled';
const SETTLED = new Set([DONE, CANCELLED]);
const IN_FLIGHT = new Set(['In Progress', 'Review']);
const COLUMNS = ['To Do', 'In Progress', 'Review', DONE, CANCELLED] as const;
type ColumnName = (typeof COLUMNS)[number];

/**
 * Board layout, the same as the model's four-card configs: phase 1 holds cards
 * 0 to 2 (card 0 is the spike), phase 2 holds card 3, and card 2 starts
 * blocked by card 1. One epic-wide spec decision is open and linked to the
 * spike. A Cancelled card 1 settles phase 1 but leaves card 2's blocker
 * unresolved, so the blocker gate is not implied by phase order.
 *
 * Modes: `epic` dispatches at epic scope; `phases` runs phase 1 with both
 * phases armed; `mixed` does both at once and, like the model's mixed config,
 * does not let people move cards out of Done or Cancelled.
 */
type Mode = 'epic' | 'phases' | 'mixed';
interface RunConfig {
  mode: Mode;
  cap: 1 | 2;
  /** Every phase's cap; may sit above the epic's `cap`, which still bounds the epic. */
  phaseCap: 1 | 2 | 3;
  /** The model starts with the spec open; starting locked reaches build claims in fewer steps. */
  specOpen: boolean;
}

type Command =
  | { k: 'tick'; entry: TickEntry; alsoEntry: TickEntry | null }
  /** `offer` set: forward that live offer (index taken modulo the offer count), else `card`. */
  | { k: 'forward'; card: number; offer: number | null; ok: boolean }
  | { k: 'step' }
  | { k: 'move'; card: number; to: 'To Do' | 'Done' | 'Cancelled' }
  | { k: 'finalize'; card: number }
  /** `toDo`: the person also drags the card back to To Do, the usual way to retry it. */
  | { k: 'unassign'; card: number; toDo: boolean }
  | { k: 'blocker'; card: number; by: number; add: boolean }
  | { k: 'lockSpec' }
  | { k: 'phase'; phase: 0 | 1; run: boolean }
  | { k: 'endWorker'; pick: number; ok: boolean };
type TickEntry = 'board' | 'epic' | 'phase0' | 'phase1';

type WorkerState = 'starting' | 'running' | 'dead';
interface Worker {
  sessionId: string;
  cardId: string;
  ok: boolean;
  state: WorkerState;
  finish?: { resolve: () => void; reject: (err: Error) => void };
}

/** One generated run: its board and the fakes standing in for the manager and the CLI. */
interface Run {
  cfg: RunConfig;
  sched: fc.Scheduler;
  project: Project;
  boardId: string;
  epicId: string;
  phaseIds: [string, string];
  cardIds: string[];
  colIdByName: Record<ColumnName, string>;
  offers: string[];
  /** The card the manager forwarded last; commands with card -1 act on it. */
  lastForwarded: string | null;
  workers: Map<string, Worker>;
  active: Map<string, unknown>;
  violations: string[];
  errors: string[];
}

let run: Run | null = null;
let runCounter = 0;

function current(): Run {
  if (!run) throw new Error('no active run');
  return run;
}

/**
 * The epic manager thread. Offers land after a scheduler-controlled delay, so
 * the tick's snapshot and its offer are separate steps and an offer can be
 * stale by the time it is forwarded. Forwards are commands (any card, offered
 * or not), so the manager itself never forwards here.
 */
const manager: EpicManagerPort = {
  async offerReady({ ready }) {
    const r = current();
    await r.sched.schedule(Promise.resolve(), `offer ${ready.map((o) => cardLabel(o.card.id))}`);
    for (const offer of ready) if (!r.offers.includes(offer.card.id)) r.offers.push(offer.card.id);
  },
  hasLiveManager: () => true,
  liveOffers: () => [...current().offers],
  withdrawOffer: (cardId) => {
    const r = current();
    r.offers = r.offers.filter((id) => id !== cardId);
  },
  isOffered: (cardId) => current().offers.includes(cardId),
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

function cardLabel(cardId: string): string {
  const idx = run?.cardIds.indexOf(cardId) ?? -1;
  return idx >= 0 ? `card ${idx}` : cardId;
}

function pickCard(r: Run, card: number): string {
  return card < 0 ? (r.lastForwarded ?? r.cardIds[0]) : r.cardIds[card];
}

/** The card a forward command acts on: a live offer when it names one, else `card`. */
function forwardTarget(r: Run, cmd: Extract<Command, { k: 'forward' }>): string {
  const cardId =
    cmd.offer !== null && r.offers.length > 0
      ? r.offers[cmd.offer % r.offers.length]
      : pickCard(r, cmd.card);
  if (!cardId) throw new Error(`forward resolved to no card: ${JSON.stringify(cmd)}`);
  return cardId;
}

function cardName(card: number): string {
  return card < 0 ? 'the last forwarded card' : `card ${card}`;
}

function liveWorkers(r: Run): Worker[] {
  return [...r.workers.values()].filter((w) => w.state !== 'dead');
}

/** Worker environment setup: resolves or fails when the scheduler releases it. */
function prepareSessionEnv(sessionId: string): Promise<void> {
  const r = current();
  const worker = r.workers.get(sessionId);
  if (!worker) return Promise.reject(new Error(`unknown worker session ${sessionId}`));
  const label = `${worker.ok ? 'start' : 'fail start'} ${cardLabel(worker.cardId)}`;
  return r.sched.schedule(Promise.resolve(), label).then(() => {
    if (!worker.ok) {
      worker.state = 'dead';
      throw new Error('worker environment failed');
    }
  });
}

/** The worker's CLI turn: runs until an `endWorker` command ends or fails it. */
function handleChat(msg: ChatMessage): Promise<void> {
  const r = current();
  const worker = msg.sessionId ? r.workers.get(msg.sessionId) : undefined;
  if (!worker) return Promise.reject(new Error('handleChat for an unknown session'));
  worker.state = 'running';
  r.active.set(worker.sessionId, {});
  return new Promise<void>((resolve, reject) => {
    worker.finish = { resolve, reject };
  });
}

interface CardView {
  id: string;
  phase_id: string | null;
  card_kind: string | null;
  title: string;
  assignee: string | null;
  col: string;
}

function readCards(r: Run): Map<string, CardView> {
  const rows = getDb()
    .prepare(
      `SELECT c.id, c.phase_id, c.card_kind, c.title, c.assignee, col.name AS col
         FROM kanban_cards c JOIN kanban_columns col ON col.id = c.column_id
        WHERE c.epic_id = ?`,
    )
    .all(r.epicId) as CardView[];
  return new Map(rows.map((row) => [row.id, row]));
}

function isSpike(card: CardView): boolean {
  return card.card_kind === 'spike' || card.title.toLowerCase().startsWith('spike:');
}

/**
 * Claim-time rules, run inside the claim transaction just before the card is
 * stamped, so the board read here is the board the claim commits against.
 */
function checkClaim(cardId: string): void {
  const r = run;
  if (!r || !r.cardIds.includes(cardId)) return;
  const db = getDb();
  const cards = readCards(r);
  const card = cards.get(cardId);
  if (!card) return;
  const who = cardLabel(cardId);

  const phaseIdx = r.phaseIds.indexOf(card.phase_id ?? '');
  for (let p = 0; p < phaseIdx; p++) {
    const open = [...cards.values()].filter(
      (c) => c.phase_id === r.phaseIds[p] && !SETTLED.has(c.col),
    );
    if (open.length > 0) {
      r.violations.push(
        `PhaseOrder: ${who} claimed while phase ${p + 1} holds ${open.map((c) => `${cardLabel(c.id)} (${c.col})`).join(', ')}`,
      );
    }
  }

  const blockers = db
    .prepare(
      `SELECT b.blocked_by_card_id AS id, col.name AS col
         FROM kanban_card_blockers b
         JOIN kanban_cards bc ON bc.id = b.blocked_by_card_id
         JOIN kanban_columns col ON col.id = bc.column_id
        WHERE b.card_id = ?`,
    )
    .all(cardId) as Array<{ id: string; col: string }>;
  const unresolved = blockers.filter((b) => b.col !== DONE);
  if (unresolved.length > 0) {
    r.violations.push(
      `NoDispatchWithUnresolvedBlockers: ${who} claimed while blocked by ${unresolved.map((b) => `${cardLabel(b.id)} (${b.col})`).join(', ')}`,
    );
  }

  if (!isSpike(card)) {
    const open = db
      .prepare(
        "SELECT COUNT(*) AS n FROM kanban_epic_spec_items WHERE epic_id = ? AND status = 'open'",
      )
      .get(r.epicId) as { n: number };
    if (open.n > 0) {
      r.violations.push(
        `NoBuildDispatchWithOpenSpec: build ${who} claimed with ${open.n} open spec decision(s)`,
      );
    }
  }
}

/** State invariants, checked after every step. */
function checkState(
  r: Run,
  before: Map<string, CardView>,
  humanMove: { cardId: string; to: string } | null,
): void {
  const db = getDb();
  const cards = readCards(r);

  const scopes: Array<{ label: string; cap: number; cards: CardView[] }> = [];
  const epic = db
    .prepare('SELECT autonomous, autonomous_max_concurrent FROM kanban_epics WHERE id = ?')
    .get(r.epicId) as { autonomous: number; autonomous_max_concurrent: number };
  if (epic.autonomous) {
    scopes.push({ label: 'epic', cap: epic.autonomous_max_concurrent, cards: [...cards.values()] });
  }
  r.phaseIds.forEach((phaseId, p) => {
    const phase = db
      .prepare(
        'SELECT autonomous_running, autonomous_max_concurrent FROM kanban_phases WHERE id = ?',
      )
      .get(phaseId) as { autonomous_running: number; autonomous_max_concurrent: number };
    if (!phase.autonomous_running) return;
    scopes.push({
      label: `phase ${p + 1}`,
      cap: phase.autonomous_max_concurrent,
      cards: [...cards.values()].filter((c) => c.phase_id === phaseId),
    });
  });
  for (const scope of scopes) {
    const inFlight = scope.cards.filter((c) => IN_FLIGHT.has(c.col));
    if (inFlight.length > scope.cap) {
      r.violations.push(
        `InFlightWithinCap: ${scope.label} has ${inFlight.length} cards in flight (${inFlight.map((c) => cardLabel(c.id)).join(', ')}), cap ${scope.cap}`,
      );
    }
  }

  const liveByCard = new Map<string, number>();
  for (const w of liveWorkers(r)) liveByCard.set(w.cardId, (liveByCard.get(w.cardId) ?? 0) + 1);
  for (const [cardId, n] of liveByCard) {
    if (n > 1) {
      r.violations.push(`OneLiveWorkerPerCard: ${cardLabel(cardId)} has ${n} live workers`);
    }
  }

  for (const [cardId, was] of before) {
    if (!SETTLED.has(was.col)) continue;
    const now = cards.get(cardId);
    if (!now || now.col === was.col) continue;
    if (humanMove && humanMove.cardId === cardId && humanMove.to === now.col) continue;
    r.violations.push(
      `SystemNeverReopensSettled: ${cardLabel(cardId)} moved from ${was.col} to ${now.col} without a person moving it`,
    );
  }
}

/** Run every continuation that is ready, without releasing scheduled tasks. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

function buildBoard(cfg: RunConfig, sched: fc.Scheduler): Run {
  const stmts = getStmts();
  const db = getDb();
  runCounter += 1;
  const projectId = `fc-dispatch-${runCounter}-${uuidv4().slice(0, 8)}`;
  const project = {
    id: projectId,
    name: 'Dispatch conformance',
    cwd: '/tmp',
    ahw: '',
    // Three agents, each allowed `cap` workers, so per-agent capacity (which
    // can only refuse a start) never hides the scope cap from the claim.
    agents: [
      { id: 'fc-lead', name: 'Lead', role: 'lead', engine: 'claude-code' },
      { id: 'fc-dev-1', name: 'Dev 1', role: 'dev', engine: 'claude-code' },
      { id: 'fc-dev-2', name: 'Dev 2', role: 'dev', engine: 'claude-code' },
    ],
  } as unknown as Project;

  const boardId = uuidv4();
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'FC');
  const colIdByName = {} as Record<ColumnName, string>;
  COLUMNS.forEach((name, i) => {
    const id = uuidv4();
    stmts.createKanbanColumn.run(id, boardId, name, i, '#888888');
    colIdByName[name] = id;
  });

  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, boardId, 'Conformance epic', '', '#888888', 0, null);
  db.prepare(
    'UPDATE kanban_epics SET autonomous = ?, autonomous_max_concurrent = ?, autonomous_enabled_by = ? WHERE id = ?',
  ).run(cfg.mode === 'phases' ? 0 : 1, cfg.cap, 'fc-operator', epicId);

  const phaseIds: [string, string] = [uuidv4(), uuidv4()];
  phaseIds.forEach((phaseId, p) => {
    stmts.createKanbanPhase.run(phaseId, epicId, boardId, `Phase ${p + 1}`, '', p);
    db.prepare(
      'UPDATE kanban_phases SET autonomous_max_concurrent = ?, autonomous_running = ?, autonomous_enabled_by = ? WHERE id = ?',
    ).run(cfg.phaseCap, p === 0 && cfg.mode !== 'epic' ? 1 : 0, 'fc-operator', phaseId);
  });

  const cardIds: string[] = [];
  for (let i = 0; i < CARD_COUNT; i++) {
    const id = uuidv4();
    stmts.createKanbanCard.run(
      id,
      colIdByName['To Do'],
      boardId,
      i === 0 ? 'Spike: pick the approach' : `Build ${i}`,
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
    db.prepare('UPDATE kanban_cards SET epic_id = ?, phase_id = ?, card_kind = ? WHERE id = ?').run(
      epicId,
      phaseIds[i < 3 ? 0 : 1],
      i === 0 ? 'spike' : 'task',
      id,
    );
    cardIds.push(id);
  }
  stmts.createBlocker.run(uuidv4(), cardIds[2], cardIds[1]);

  const specId = uuidv4();
  stmts.createKanbanSpecItem.run(
    specId,
    epicId,
    boardId,
    null,
    'APPROACH',
    'Approach',
    cfg.specOpen ? null : 'Use the plain approach',
    cfg.specOpen ? 'open' : 'chosen',
    0,
  );
  db.prepare('UPDATE kanban_epic_spec_items SET spike_card_id = ? WHERE id = ?').run(
    cardIds[0],
    specId,
  );

  return {
    cfg,
    sched,
    project,
    boardId,
    epicId,
    phaseIds,
    cardIds,
    colIdByName,
    offers: [],
    lastForwarded: null,
    workers: new Map(),
    active: new Map(),
    violations: [],
    errors: [],
  };
}

function fireTick(r: Run, entry: TickEntry): void {
  const projectId = r.project.id;
  const p =
    entry === 'board'
      ? runAutonomousLoop(projectId)
      : entry === 'epic'
        ? runAutonomousLoopForEpic(projectId, r.epicId)
        : runAutonomousLoopForPhase(projectId, r.phaseIds[entry === 'phase0' ? 0 : 1]);
  p.catch((err: unknown) => r.errors.push(`tick ${entry} threw: ${String(err)}`));
}

/** Apply one command. Returns the person's move, if it was one, for SystemNeverReopensSettled. */
async function apply(r: Run, cmd: Command): Promise<{ cardId: string; to: string } | null> {
  const stmts = getStmts();
  const db = getDb();
  const cards = readCards(r);
  switch (cmd.k) {
    case 'tick':
      fireTick(r, cmd.entry);
      if (cmd.alsoEntry) fireTick(r, cmd.alsoEntry);
      return null;
    case 'step':
      if (r.sched.count() > 0) await r.sched.waitOne();
      return null;
    case 'forward': {
      const cardId = forwardTarget(r, cmd);
      r.lastForwarded = cardId;
      r.offers = r.offers.filter((id) => id !== cardId);
      const sessionsBefore = new Set(r.workers.keys());
      // The session id is only known once the synchronous part returns, and the
      // first turn reads the worker on its next await, so register it now.
      const result = spawnEpicWorkerForCard({
        projectId: r.project.id,
        cardId,
        ownerUserId: 'fc-operator',
      });
      if (result.status === 'started' && !sessionsBefore.has(result.sessionId)) {
        r.workers.set(result.sessionId, {
          sessionId: result.sessionId,
          cardId,
          ok: cmd.ok,
          state: 'starting',
        });
        result.turn.catch((err: unknown) => r.errors.push(`worker turn threw: ${String(err)}`));
      }
      return null;
    }
    case 'move': {
      const cardId = pickCard(r, cmd.card);
      const card = cards.get(cardId);
      if (!card || card.col === cmd.to) return null;
      if (r.cfg.mode === 'mixed' && SETTLED.has(card.col)) return null;
      stmts.moveKanbanCard.run(r.colIdByName[cmd.to], 0, cardId);
      return { cardId, to: cmd.to };
    }
    case 'finalize': {
      const cardId = pickCard(r, cmd.card);
      const col = cards.get(cardId)?.col;
      if (col === 'In Progress') stmts.moveKanbanCard.run(r.colIdByName.Review, 0, cardId);
      else if (col === 'Review') stmts.moveKanbanCard.run(r.colIdByName[DONE], 0, cardId);
      return null;
    }
    case 'unassign': {
      // As the unassign route does: clear the assignee and the session link,
      // whether or not a worker still runs on the card.
      const cardId = pickCard(r, cmd.card);
      db.prepare('UPDATE kanban_cards SET assignee = NULL, session_id = NULL WHERE id = ?').run(
        cardId,
      );
      const col = cards.get(cardId)?.col;
      if (!cmd.toDo || !col || col === 'To Do') return null;
      if (r.cfg.mode === 'mixed' && SETTLED.has(col)) return null;
      stmts.moveKanbanCard.run(r.colIdByName['To Do'], 0, cardId);
      return { cardId, to: 'To Do' };
    }
    case 'blocker': {
      // Edges only point from a lower card to a higher one, so no cycles.
      const [lo, hi] = cmd.card < cmd.by ? [cmd.card, cmd.by] : [cmd.by, cmd.card];
      if (lo === hi) return null;
      const blocked = r.cardIds[hi];
      const blocker = r.cardIds[lo];
      const exists = stmts.getBlocker.get(blocked, blocker);
      if (cmd.add && !exists) stmts.createBlocker.run(uuidv4(), blocked, blocker);
      if (!cmd.add && exists) stmts.deleteBlocker.run(blocked, blocker);
      return null;
    }
    case 'lockSpec':
      db.prepare(
        "UPDATE kanban_epic_spec_items SET status = 'chosen', decision = 'Use the plain approach' WHERE epic_id = ?",
      ).run(r.epicId);
      return null;
    case 'phase': {
      if (r.cfg.mode === 'epic') return null;
      const phaseId = r.phaseIds[cmd.phase];
      if (cmd.run) {
        // Refused while an earlier phase is open, exactly as the route refuses.
        await startAutonomousPhase(r.project.id, phaseId, 'fc-operator').catch(() => {});
      } else {
        stopAutonomousPhase(r.project.id, phaseId);
      }
      return null;
    }
    case 'endWorker': {
      const running = [...r.workers.values()].filter((w) => w.state === 'running');
      if (running.length === 0) return null;
      const worker = running[cmd.pick % running.length];
      worker.state = 'dead';
      r.active.delete(worker.sessionId);
      if (cmd.ok) worker.finish?.resolve();
      else worker.finish?.reject(new Error('worker turn failed'));
      return null;
    }
  }
}

function describeCommand(cmd: Command): string {
  switch (cmd.k) {
    case 'tick':
      return `tick ${cmd.entry}${cmd.alsoEntry ? ` + ${cmd.alsoEntry}` : ''}`;
    case 'forward':
      return `forward ${cmd.offer !== null ? `offer ${cmd.offer}` : cardName(cmd.card)} (start ${cmd.ok ? 'succeeds' : 'fails'})`;
    case 'step':
      return 'scheduler releases one pending task';
    case 'move':
      return `person moves ${cardName(cmd.card)} to ${cmd.to}`;
    case 'finalize':
      return `Finalize advances ${cardName(cmd.card)}`;
    case 'unassign':
      return `person unassigns ${cardName(cmd.card)}${cmd.toDo ? ' and drags it to To Do' : ''}`;
    case 'blocker':
      return `${cmd.add ? 'add' : 'remove'} blocker between cards ${cmd.card} and ${cmd.by}`;
    case 'lockSpec':
      return 'lock spec decisions';
    case 'phase':
      return `${cmd.run ? 'run' : 'stop'} phase ${cmd.phase + 1}`;
    case 'endWorker':
      return `worker ${cmd.pick} ${cmd.ok ? 'ends' : 'fails'}`;
  }
}

/**
 * A card index, or -1 for the card the manager forwarded last. Races need a
 * person and the manager acting on the same card back to back, which uniform
 * picks rarely produce.
 */
const cardArb = fc.oneof(
  { weight: 2, arbitrary: fc.constant(-1) },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: CARD_COUNT - 1 }) },
);
const blockerCardArb = fc.integer({ min: 0, max: CARD_COUNT - 1 });
const tickEntryArb = fc.constantFrom<TickEntry>('board', 'epic', 'phase0', 'phase1');
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('tick' as const),
      entry: tickEntryArb,
      alsoEntry: fc.option(tickEntryArb, { nil: null }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      k: fc.constant('forward' as const),
      card: cardArb,
      offer: fc.option(fc.nat({ max: 3 }), { nil: null }),
      ok: fc.boolean(),
    }),
  },
  { weight: 5, arbitrary: fc.constant({ k: 'step' as const }) },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('move' as const),
      card: cardArb,
      to: fc.constantFrom('To Do' as const, 'Done' as const, 'Cancelled' as const),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('finalize' as const), card: cardArb }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('unassign' as const),
      card: cardArb,
      toDo: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('blocker' as const),
      card: blockerCardArb,
      by: blockerCardArb,
      add: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ k: 'lockSpec' as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('phase' as const),
      phase: fc.constantFrom(0 as const, 1 as const),
      run: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('endWorker' as const),
      pick: fc.nat({ max: 3 }),
      ok: fc.boolean(),
    }),
  },
);
const configArb: fc.Arbitrary<RunConfig> = fc
  .record({
    mode: fc.constantFrom<Mode>('epic', 'phases', 'mixed'),
    cap: fc.constantFrom<1 | 2>(1, 2),
    phaseCapAbove: fc.boolean(),
    specOpen: fc.boolean(),
  })
  .map(({ phaseCapAbove, ...cfg }) => ({
    ...cfg,
    phaseCap: (phaseCapAbove ? cfg.cap + 1 : cfg.cap) as 1 | 2 | 3,
  }));

/** Runs one generated scenario; throws on the first step that breaks an invariant. */
async function runScenario(cfg: RunConfig, commands: Command[], sched: fc.Scheduler): Promise<Run> {
  const r = buildBoard(cfg, sched);
  run = r;
  const trace: string[] = [];
  const fail = (): never => {
    throw new Error(
      `${r.violations.join('\n')}${r.errors.join('\n')}\n` +
        `mode ${cfg.mode}, cap ${cfg.cap}, phase cap ${cfg.phaseCap}, spec ${cfg.specOpen ? 'open' : 'locked'}; steps:\n${trace.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`,
    );
  };
  const step = async (label: string, cmd: Command | null): Promise<void> => {
    const before = readCards(r);
    const humanMove = cmd ? await apply(r, cmd) : (await r.sched.waitOne(), null);
    await settle();
    trace.push(label);
    checkState(r, before, humanMove);
    if (r.violations.length > 0 || r.errors.length > 0) fail();
  };
  try {
    for (const cmd of commands) await step(describeCommand(cmd), cmd);
    // Drain: let every pending offer and worker start resolve, then check again.
    for (let i = 0; i < 40 && r.sched.count() > 0; i++) {
      await step('drain: scheduler releases one pending task', null);
    }
  } finally {
    for (const w of r.workers.values()) {
      if (w.state === 'running') {
        w.state = 'dead';
        w.finish?.resolve();
      }
    }
    await settle();
    run = null;
  }
  return r;
}

const SEED = Number(process.env.FC_SEED ?? 20261201);
const NUM_RUNS = Number(process.env.FC_RUNS ?? 1000);

describe('autonomous dispatch conformance (formal/autonomous-dispatch)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stmts = getStmts();
    const markCardDispatchedByAutonomous = stmts.markCardDispatchedByAutonomous;
    const wrapped = {
      ...stmts,
      markCardDispatchedByAutonomous: {
        run: (cardId: string) => {
          checkClaim(cardId);
          return markCardDispatchedByAutonomous.run(cardId);
        },
      },
    } as unknown as Stmts;
    initAutonomous({
      stmts: wrapped,
      broadcast: () => {},
      findProject: (id: string) => (run && run.project.id === id ? run.project : undefined),
      findAgent: () => null,
      handleChat: (_ws: unknown, msg: ChatMessage) => handleChat(msg),
      prepareSessionEnv,
      handleCancel: () => {},
      getActiveProcesses: () => run?.active ?? new Map(),
      getProjects: () => (run ? [run.project] : []),
      getConfig: () => ({ engineValidModels: {}, engineDefaultModels: {} }) as unknown as AppConfig,
      getGhAuthenticatedUser: () => null,
      getDb: () => getDb(),
      epicManager: manager,
    });
  });

  afterAll(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('holds InFlightWithinCap, OneLiveWorkerPerCard, PhaseOrder, NoDispatchWithUnresolvedBlockers, NoBuildDispatchWithOpenSpec and SystemNeverReopensSettled across generated interleavings', async () => {
    await fc.assert(
      fc.asyncProperty(
        configArb,
        fc.array(commandArb, { minLength: 1, maxLength: 30 }),
        fc.scheduler(),
        async (cfg, commands, sched) => {
          await runScenario(cfg, commands, sched);
        },
      ),
      {
        seed: SEED,
        numRuns: NUM_RUNS,
        ...(process.env.FC_PATH ? { path: process.env.FC_PATH } : {}),
      },
    );
  }, 60_000);

  it('forwards a live offer when the card index is -1 and several offers are pending', async () => {
    // Epic scope, cap 2, spec locked: the tick offers the spike (card 0) and
    // build card 1 (card 2 is blocked, card 3 waits on phase 1).
    const sched = fc.sample(fc.scheduler(), { numRuns: 1, seed: 1 })[0];
    for (const offer of [0, 1, 5]) {
      const r = await runScenario(
        { mode: 'epic', cap: 2, phaseCap: 2, specOpen: false },
        [
          { k: 'tick', entry: 'board', alsoEntry: null },
          { k: 'step' },
          { k: 'forward', card: -1, offer, ok: true },
        ],
        sched,
      );
      const forwarded = r.lastForwarded;
      expect(forwarded, `offer ${offer}`).toBeDefined();
      expect([r.cardIds[0], r.cardIds[1]]).toContain(forwarded);
      // The other offer is still live, so two were pending when it forwarded.
      expect(r.offers).toHaveLength(1);
      const col = (
        getDb()
          .prepare(
            'SELECT col.name AS col FROM kanban_cards c JOIN kanban_columns col ON col.id = c.column_id WHERE c.id = ?',
          )
          .get(forwarded) as { col: string }
      ).col;
      expect(col).toBe('In Progress');
    }
  });

  it('refuses a second worker on a card a person unassigned while its worker runs', async () => {
    // The unassign route clears the assignee and the session link but leaves the
    // worker running; dragged back to To Do, the card passes the column and
    // assignee checks, so only a live-worker check keeps a second start off it.
    const sched = fc.sample(fc.scheduler(), { numRuns: 1, seed: 1 })[0];
    for (const running of [false, true]) {
      const r = await runScenario(
        { mode: 'epic', cap: 2, phaseCap: 2, specOpen: false },
        [
          { k: 'forward', card: 1, offer: null, ok: true },
          ...(running ? [{ k: 'step' as const }] : []),
          { k: 'unassign', card: 1, toDo: false },
          { k: 'move', card: 1, to: 'To Do' },
          { k: 'forward', card: 1, offer: null, ok: true },
        ],
        sched,
      );
      expect(r.workers.size, running ? 'worker running' : 'worker starting').toBe(1);
    }
  });

  it('holds the autonomous epic to its cap when a running phase has a higher cap', async () => {
    const sched = fc.sample(fc.scheduler(), { numRuns: 1, seed: 1 })[0];
    const r = await runScenario(
      { mode: 'mixed', cap: 1, phaseCap: 2, specOpen: false },
      [
        { k: 'forward', card: 0, offer: null, ok: true },
        { k: 'forward', card: 1, offer: null, ok: true },
      ],
      sched,
    );
    expect(r.workers.size).toBe(1);
  });

  it('reaches claims in every mode, so the run is not vacuous', async () => {
    // A failed start rolls the claim back, a person settles the spike, then
    // the build cards dispatch in phase order once the spec is locked.
    for (const mode of ['epic', 'phases', 'mixed'] as const) {
      const claims: string[] = [];
      const sched = fc.sample(fc.scheduler(), { numRuns: 1, seed: 1 })[0];
      const commands: Command[] = [
        { k: 'tick', entry: 'board', alsoEntry: null },
        { k: 'forward', card: 0, offer: null, ok: true },
        { k: 'step' },
        { k: 'step' },
        { k: 'finalize', card: 0 },
        { k: 'finalize', card: 0 },
        { k: 'lockSpec' },
        { k: 'forward', card: 1, offer: null, ok: true },
        { k: 'step' },
      ];
      await runScenario({ mode, cap: 2, phaseCap: 2, specOpen: true }, commands, sched);
      const cards = getDb()
        .prepare(
          `SELECT c.title, col.name AS col FROM kanban_cards c
             JOIN kanban_columns col ON col.id = c.column_id
             JOIN kanban_epics e ON e.id = c.epic_id
            WHERE e.board_id = (SELECT id FROM kanban_boards ORDER BY rowid DESC LIMIT 1)
            ORDER BY c.position`,
        )
        .all() as Array<{ title: string; col: string }>;
      for (const c of cards) claims.push(`${c.title}: ${c.col}`);
      expect(claims, mode).toEqual([
        'Spike: pick the approach: Done',
        'Build 1: In Progress',
        'Build 2: To Do',
        'Build 3: To Do',
      ]);
    }
  });
});
