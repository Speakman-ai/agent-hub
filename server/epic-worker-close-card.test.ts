import { describe, expect, it, vi } from 'vitest';
import { buildEnrichedPrompt } from './chat.js';
import { EPIC_WORKER_NO_CODE_CLOSE_NOTE } from './epic-manager.js';
import { epicWorkerCommitsAhead } from './epic-worker-commits.js';
import { parseCloseCardBlock } from './card-auto-close.js';
import type { SessionWorktreeIo } from './session-env/worktree-io.js';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from './db.js';
import { getOrCreateBoard } from './routes/board.js';
import type { SessionRow } from './types.js';

type PromptArgs = Parameters<typeof buildEnrichedPrompt>;
const project = { id: 'p', name: 'P', cwd: '/tmp', ahw: '/tmp' } as PromptArgs[0];
const agent = { id: 'a', name: 'A' } as PromptArgs[1];

describe('epic worker brief: closing a ticket with no code change', () => {
  it('tells epic workers to close a non-code ticket with an already-done block', () => {
    const prompt = buildEnrichedPrompt(project, agent, { epicWorker: true });
    expect(prompt).toContain(EPIC_WORKER_NO_CODE_CLOSE_NOTE);
    expect(prompt).toContain('<agenthub:close-card>');
    expect(prompt).toContain('"reason":"already-done"');
    expect(buildEnrichedPrompt(project, agent, { epicWorker: false })).not.toContain(
      EPIC_WORKER_NO_CODE_CLOSE_NOTE,
    );
  });

  it('shows a block the close-card parser accepts', () => {
    const block = EPIC_WORKER_NO_CODE_CLOSE_NOTE.split('\n').find((l) =>
      l.startsWith('<agenthub:close-card>'),
    );
    const parsed = parseCloseCardBlock(`Done.\n\n${block}`);
    expect(parsed?.reason).toBe('already-done');
  });
});

describe('epicWorkerCommitsAhead', () => {
  /** A git that knows only the given rev-list ranges; records what was asked. */
  function io(counts: Record<string, string>): SessionWorktreeIo & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      git: vi.fn(async (args: string[]) => {
        const key = args.join(' ');
        asked.push(key);
        return key in counts
          ? { stdout: `${counts[key]}\n`, exitCode: 0 }
          : { stdout: '', exitCode: 1 };
      }),
    } as unknown as SessionWorktreeIo & { asked: string[] };
  }

  /** A worker session on an epic card, with base overrides at each level. */
  function workerOnEpic(bases: {
    session?: string | null;
    card?: string | null;
    epic?: string | null;
  }): SessionRow {
    const stmts = getStmts();
    const db = getDb();
    const { board } = getOrCreateBoard(stmts, `proj-${uuidv4()}`);
    const epicId = uuidv4();
    stmts.createKanbanEpic.run(epicId, board.id, 'E', '', '#000000', 0, null);
    db.prepare('UPDATE kanban_epics SET pr_base_branch = ? WHERE id = ?').run(
      bases.epic ?? null,
      epicId,
    );
    const sessionId = uuidv4();
    stmts.createSession.run(sessionId, 'dev-1', 'w', 'claude-code', 'm', 1, 0, 1);
    db.prepare('UPDATE sessions SET worktree_path = ?, pr_base_branch = ? WHERE id = ?').run(
      '/w',
      bases.session ?? null,
      sessionId,
    );
    const columns = stmts.getKanbanColumns.all(board.id) as Array<{ id: string }>;
    const cardId = uuidv4();
    stmts.createKanbanCard.run(
      cardId,
      columns[0].id,
      board.id,
      'Survey',
      '',
      'medium',
      null,
      null,
      null,
      null,
      null,
      null,
      0,
    );
    db.prepare(
      'UPDATE kanban_cards SET epic_id = ?, session_id = ?, pr_base_branch = ? WHERE id = ?',
    ).run(epicId, sessionId, bases.card ?? null, cardId);
    return stmts.getSession.get(sessionId) as SessionRow;
  }

  it('counts a worker with no worktree as having nothing to merge', async () => {
    const ioFor = vi.fn();
    const n = await epicWorkerCommitsAhead(
      getStmts(),
      { id: 's', worktree_path: null, pr_base_branch: null },
      ioFor,
    );
    expect(n).toBe(0);
    expect(ioFor).not.toHaveBeenCalled();
  });

  it("counts against the epic's base when neither session nor card names one", async () => {
    const worker = workerOnEpic({ epic: 'integration' });
    const w = io({
      'rev-list --count origin/integration..HEAD': '0',
      'rev-list --count origin/main..HEAD': '7',
    });
    expect(await epicWorkerCommitsAhead(getStmts(), worker, async () => w)).toBe(0);
    expect(w.asked).not.toContain('rev-list --count origin/main..HEAD');
  });

  it("prefers the card's base over the epic's", async () => {
    const worker = workerOnEpic({ card: 'card-base', epic: 'integration' });
    const w = io({ 'rev-list --count origin/card-base..HEAD': '2' });
    expect(await epicWorkerCommitsAhead(getStmts(), worker, async () => w)).toBe(2);
  });

  it("prefers the session's base over the card's and the epic's", async () => {
    const worker = workerOnEpic({ session: 'release', card: 'card-base', epic: 'integration' });
    const w = io({ 'rev-list --count origin/release..HEAD': '3' });
    expect(await epicWorkerCommitsAhead(getStmts(), worker, async () => w)).toBe(3);
  });

  it('returns null when git cannot answer', async () => {
    const worker = workerOnEpic({ session: 'main' });
    expect(await epicWorkerCommitsAhead(getStmts(), worker, async () => io({}))).toBeNull();
  });
});
