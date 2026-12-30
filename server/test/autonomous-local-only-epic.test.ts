/**
 * An epic on a project that lives only in the desktop app (local bundled
 * server, no Hub link), run through the real dispatcher with the worker turns
 * mocked: phases run in order, each worker gets its own worktree even though
 * the project works in place, the run needs no signed-in account, and a
 * worker's branch is pushed into and merged into the epic's target branch in
 * the project folder's own repo.
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type {
  AppConfig,
  ChatMessage,
  KanbanCardRow,
  KanbanEpicRow,
  KanbanPhaseRow,
  Project,
  SessionRow,
} from '../types.js';
import type { EpicManagerPort, ReadyCardOffer } from '../autonomous.js';

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
  schedule: vi.fn(() => ({ stop: vi.fn() })),
}));
vi.mock('../replays/replay-context-loader.js', () => ({
  loadCardReplayContext: vi.fn(async () => null),
}));
vi.mock('../card-attachments.js', () => ({
  loadCardUploadAttachments: vi.fn(async () => []),
}));

type AutonomousModule = typeof import('../autonomous.js');
type DbModule = typeof import('../db.js');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

let db: DbModule;
let autonomous: AutonomousModule;
let chats: ChatMessage[] = [];
let prepared: string[] = [];
let offers: Array<{ ready: ReadyCardOffer[]; ownerUserId: string }> = [];
let kickoffs: string[] = [];
const projects: Project[] = [];
let root: string;

const manager: EpicManagerPort = {
  async offerReady({ ready, ownerUserId }) {
    offers.push({ ready, ownerUserId });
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
  kickoff: (_projectId, _epic, ownerUserId) => {
    kickoffs.push(ownerUserId);
    return null;
  },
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
    prepareSessionEnv: async (sessionId: string) => {
      prepared.push(sessionId);
    },
    handleCancel: () => {},
    getActiveProcesses: () => new Map(),
    getProjects: () => projects,
    getConfig: () => ({ engineValidModels: {}, engineDefaultModels: {} }) as unknown as AppConfig,
    getGhAuthenticatedUser: () => null,
    getDb: () => db.getDb(),
    epicManager: manager,
  });
  root = mkdtempSync(path.join(os.tmpdir(), 'local-epic-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  chats = [];
  prepared = [];
  offers = [];
  kickoffs = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

interface Board {
  project: Project;
  boardId: string;
  cols: Record<string, string>;
  folder: string;
}

/** A local-only project whose folder is a git repo with no remote. */
function buildBoard(): Board {
  const stmts = db.getStmts();
  const projectId = `lo-${uuidv4().slice(0, 8)}`;
  const folder = path.join(root, projectId);
  execFileSync('git', ['init', '-q', '-b', 'main', folder]);
  writeFileSync(path.join(folder, 'README.md'), 'hello\n');
  git(folder, 'add', 'README.md');
  git(folder, 'commit', '-q', '-m', 'init');
  const project = {
    id: projectId,
    name: 'Local only',
    cwd: folder,
    ahw: '',
    workInPlace: true,
    agents: [{ id: `${projectId}-dev`, name: 'Dev', role: 'dev', engine: 'claude-code' }],
  } as unknown as Project;
  projects.push(project);
  const boardId = uuidv4();
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'LO');
  const cols: Record<string, string> = {};
  ['To Do', 'In Progress', 'Review', 'Done'].forEach((name, i) => {
    const id = uuidv4();
    stmts.createKanbanColumn.run(id, boardId, name, i, '#888888');
    cols[name] = id;
  });
  return { project, boardId, cols, folder };
}

function addEpic(board: Board, targetBranch: string | null): string {
  const epicId = uuidv4();
  db.getStmts().createKanbanEpic.run(epicId, board.boardId, 'Epic', '', '#888888', 0, null);
  db.getDb()
    .prepare('UPDATE kanban_epics SET pr_base_branch = ? WHERE id = ?')
    .run(targetBranch, epicId);
  return epicId;
}

function addPhase(board: Board, epicId: string, name: string, position: number): string {
  const phaseId = uuidv4();
  db.getStmts().createKanbanPhase.run(phaseId, epicId, board.boardId, name, '', position);
  db.getDb()
    .prepare('UPDATE kanban_phases SET autonomous_max_concurrent = 3 WHERE id = ?')
    .run(phaseId);
  return phaseId;
}

function addCard(board: Board, epicId: string, phaseId: string, title: string): string {
  const cardId = uuidv4();
  db.getStmts().createKanbanCard.run(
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
    .prepare("UPDATE kanban_cards SET epic_id = ?, phase_id = ?, card_kind = 'task' WHERE id = ?")
    .run(epicId, phaseId, cardId);
  return cardId;
}

const card = (id: string) => db.getStmts().getKanbanCard.get(id) as KanbanCardRow;
const phase = (id: string) => db.getStmts().getKanbanPhase.get(id) as KanbanPhaseRow;
const session = (id: string) => db.getStmts().getSession.get(id) as SessionRow;
// Starting a phase ticks at once as well, so a card can be offered twice; the
// real manager keeps one offer per card.
const offeredIds = () => [...new Set(offers.flatMap((o) => o.ready.map((r) => r.card.id)))];

/** What the manager's forward cards do: start a worker for each offered card. */
function startOffered(board: Board): string[] {
  const sessionIds: string[] = [];
  const seen = new Set<string>();
  for (const offer of offers) {
    for (const { card: c } of offer.ready) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const started = autonomous.spawnEpicWorkerForCard({
        projectId: board.project.id,
        cardId: c.id,
        ownerUserId: offer.ownerUserId,
      });
      expect(started.status).toBe('started');
      if (started.status === 'started') sessionIds.push(started.sessionId);
    }
  }
  offers = [];
  return sessionIds;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The worker's turn and Finalize at Auto Merge: a worktree cloned from the
 * project folder on the card's base, one commit, then the real push and merge
 * steps, then the card side effects a merge has.
 */
async function finishWorker(board: Board, cardId: string, sessionId: string, file: string) {
  const { resolveFinalizeBaseBranchForCard } = await import('../finalize/resolve-base-branch.js');
  const { createPushAndCreatePr } = await import('../finalize/push-and-create-pr.js');
  const { autoMergeReadyPr } = await import('../finalize/auto-merge-ready-pr.js');
  const { handleGithubCardOnMerge } = await import('../github-card-on-merge.js');
  const stmts = db.getStmts();
  const wt = path.join(root, `wt-${sessionId}`);
  execFileSync('git', ['clone', '-q', board.folder, wt]);
  const row = card(cardId);
  const base = await resolveFinalizeBaseBranchForCard({
    card: row,
    session: session(sessionId),
    worktreePath: wt,
    getEpic: (id) => stmts.getKanbanEpic.get(id) as KanbanEpicRow | undefined,
  });
  const branch = `agent-hub/dev/session-${sessionId.slice(0, 8)}`;
  git(wt, 'checkout', '-q', '-b', branch, `origin/${base}`);
  writeFileSync(path.join(wt, file), `${file}\n`);
  git(wt, 'add', file);
  git(wt, 'commit', '-q', '-m', `add ${file}`);

  const push = createPushAndCreatePr({ config: {} as AppConfig });
  const { prUrl } = await push({
    runId: uuidv4(),
    worktreePath: wt,
    branch,
    baseBranch: base,
    headSha: git(wt, 'rev-parse', 'HEAD'),
    card: row,
    project: board.project,
    sessionId,
  });
  db.getDb().prepare('UPDATE kanban_cards SET pr_url = ? WHERE id = ?').run(prUrl, cardId);
  db.getStmts().moveKanbanCard.run(board.cols.Review, 0, cardId);
  const merged = await autoMergeReadyPr({
    prUrl,
    project: board.project,
    nativePr: null,
    runGh: async () => {
      throw new Error('gh must not run for a local project');
    },
    title: row.title,
  });
  expect(merged).toMatchObject({ source: 'local', merged: true });
  handleGithubCardOnMerge(
    { stmts, broadcast: () => {} },
    { projectId: board.project.id, prUrl, mergedBy: 'finalize-automation' },
  );
  return { base, prUrl };
}

describe('epics on a project with no Hub', () => {
  it('runs phase 1 cards in parallel worktrees and holds phase 2 until phase 1 is done', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, null);
    const p1 = addPhase(board, epicId, 'Phase 1', 0);
    const p2 = addPhase(board, epicId, 'Phase 2', 1);
    const a = addCard(board, epicId, p1, 'A');
    const b = addCard(board, epicId, p1, 'B');
    const c = addCard(board, epicId, p2, 'C');
    const { localAutomationOwner } = await import('../session-ownership.js');
    // Auto Merge only moves a branch nobody has checked out; the person is
    // not on main while the epic runs.
    git(board.folder, 'checkout', '-q', '--detach');

    // Nobody is signed in to the desktop app: the start still has an owner.
    const owner = localAutomationOwner();
    expect(owner).toBe('local');
    await autonomous.startAutonomousPhase(board.project.id, p1, owner);
    expect(kickoffs).toEqual(['local']);
    await expect(autonomous.startAutonomousPhase(board.project.id, p2, owner)).rejects.toThrow(
      /must complete before/,
    );

    await autonomous.runAutonomousLoopForPhase(board.project.id, p1);
    expect(offeredIds().sort()).toEqual([a, b].sort());
    expect(offers[0].ownerUserId).toBe('local');
    const workers = startOffered(board);
    expect(workers).toHaveLength(2);
    await flush();

    for (const id of workers) {
      const row = session(id);
      // The project works in place, but parallel workers each get a worktree.
      expect(Number(row.use_worktree)).toBe(1);
      expect(row.runner_kind ?? null).toBeNull();
      expect(row.owner_user_id).toBe('local');
      expect(prepared).toContain(id);
      expect(chats.some((m) => m.sessionId === id)).toBe(true);
    }
    expect(card(a).column_id).toBe(board.cols['In Progress']);
    expect(card(c).column_id).toBe(board.cols['To Do']);

    // Phase 2 is not offered while phase 1 has live cards.
    await autonomous.runAutonomousLoopForPhase(board.project.id, p2);
    expect(offeredIds()).not.toContain(c);

    await finishWorker(board, a, workers[0], 'a.txt');
    await autonomous.runAutonomousLoopForPhase(board.project.id, p1);
    expect(phase(p2).autonomous_running).toBeFalsy();
    await finishWorker(board, b, workers[1], 'b.txt');
    expect(card(a).column_id).toBe(board.cols.Done);
    expect(card(b).column_id).toBe(board.cols.Done);

    // The tick that sees phase 1 complete starts phase 2, which offers C.
    offers = [];
    await autonomous.runAutonomousLoopForPhase(board.project.id, p1);
    expect(phase(p1).autonomous_running).toBeFalsy();
    expect(phase(p2).autonomous_running).toBeTruthy();
    await autonomous.runAutonomousLoopForPhase(board.project.id, p2);
    expect(offeredIds()).toEqual([c]);
    // With no target branch, work lands on the folder's default branch.
    expect(git(board.folder, 'show', 'main:a.txt')).toBe('a.txt');
    expect(git(board.folder, 'show', 'main:b.txt')).toBe('b.txt');
  });

  it('branches workers from the epic target branch and merges into it', async () => {
    const board = buildBoard();
    const epicId = addEpic(board, 'epic/local-run');
    const p1 = addPhase(board, epicId, 'Phase 1', 0);
    const p2 = addPhase(board, epicId, 'Phase 2', 1);
    const a = addCard(board, epicId, p1, 'A');
    const c = addCard(board, epicId, p2, 'C');
    git(board.folder, 'branch', 'epic/local-run');
    const mainBefore = git(board.folder, 'rev-parse', 'main');

    await autonomous.startAutonomousPhase(board.project.id, p1, 'local');
    await autonomous.runAutonomousLoopForPhase(board.project.id, p1);
    const [workerA] = startOffered(board);
    const { resolveSessionPrBaseBranch } = await import('../kanban-pr-base.js');
    expect(resolveSessionPrBaseBranch(db.getStmts(), session(workerA))).toBe('epic/local-run');

    const shipped = await finishWorker(board, a, workerA, 'a.txt');
    expect(shipped.base).toBe('epic/local-run');
    expect(shipped.prUrl).toMatch(/^local-branch:epic\/local-run\.\.\./);
    expect(git(board.folder, 'show', 'epic/local-run:a.txt')).toBe('a.txt');
    // The person's default branch and working tree are left alone.
    expect(git(board.folder, 'rev-parse', 'main')).toBe(mainBefore);
    expect(card(a).column_id).toBe(board.cols.Done);

    await autonomous.runAutonomousLoopForPhase(board.project.id, p1);
    await autonomous.runAutonomousLoopForPhase(board.project.id, p2);
    const [workerC] = startOffered(board);
    const { base } = await finishWorker(board, c, workerC, 'c.txt');
    expect(base).toBe('epic/local-run');
    // Phase 2's worker started from the target branch with phase 1's work.
    expect(git(board.folder, 'show', 'epic/local-run:a.txt')).toBe('a.txt');
    expect(git(board.folder, 'show', 'epic/local-run:c.txt')).toBe('c.txt');
  });
});
