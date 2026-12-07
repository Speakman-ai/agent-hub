import './test/setup.js';
import { describe, it, expect, beforeAll } from 'vitest';
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { handleGithubCardOnMerge } from './github-card-on-merge.js';
import { getOrCreateBoard } from './routes/board.js';
import type { KanbanCardRow, KanbanColumnRow, Stmts } from './types.js';

let stmts: Stmts;
let db: Database.Database;

beforeAll(async () => {
  const helpers = await import('./test/helpers.js');
  await helpers.getRequest();
  const dbModule = await import('./db.js');
  stmts = dbModule.stmts!;
  db = dbModule.getDb();
});

describe('handleGithubCardOnMerge', () => {
  it('links an unlinked session card and moves it to a renamed Done column', () => {
    const projectId = `gh-merge-${uuidv4().slice(0, 8)}`;
    const board = getOrCreateBoard(stmts, projectId);
    const done = (board.columns as KanbanColumnRow[]).find((c) => c.name.toLowerCase() === 'done')!;
    db.prepare('UPDATE kanban_columns SET name = ? WHERE id = ?').run('Merged / Done', done.id);
    const refreshed = getOrCreateBoard(stmts, projectId);
    const renamedDone = refreshed.columns.find((c) => c.id === done.id)!;
    const start = refreshed.columns.find((c) => c.id !== done.id)!;

    const cardId = uuidv4();
    const sessionId = 'abcdef12-1111-4222-8333-444444444444';
    const prUrl = 'https://github.com/acme/repo/pull/123';
    stmts.createKanbanCard.run(
      cardId,
      start.id,
      refreshed.board.id,
      'GitHub merge card',
      '',
      'medium',
      null,
      null,
      sessionId,
      null,
      'test',
      null,
      0,
    );

    const events: Array<Record<string, unknown>> = [];
    handleGithubCardOnMerge(
      {
        stmts,
        broadcast: (e) => {
          events.push(e as Record<string, unknown>);
        },
      },
      {
        projectId,
        prUrl,
        prNumber: 123,
        prTitle: 'Different PR title',
        headRef: 'agent-hub/dev/session-abcdef12',
        mergedBy: 'tester',
        mergeMethod: 'squash',
      },
    );

    const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow;
    expect(card.pr_url).toBe(prUrl);
    expect(card.column_id).toBe(done.id);
    expect(events.find((e) => e.type === 'card_moved')).toMatchObject({
      cardId,
      columnName: renamedDone.name,
      prUrl,
      sessionId,
    });
    expect(events.find((e) => e.type === 'webhook_pr_merged')).toMatchObject({
      prNumber: 123,
      cardId,
      prUrl,
    });
  });

  it('records the merge so a session without a card can tell its PR merged', () => {
    const projectId = `gh-merge-${uuidv4().slice(0, 8)}`;
    const prUrl = 'https://github.com/acme/repo/pull/777';
    handleGithubCardOnMerge(
      { stmts, broadcast: () => undefined },
      { projectId, prUrl, prNumber: 777, headRef: 'agent-hub/dev/session-x', mergedBy: 'me' },
    );
    const row = db
      .prepare('SELECT pr_number, head_ref, merged_at FROM github_pr_merges WHERE pr_url = ?')
      .get(prUrl) as { pr_number: number; head_ref: string; merged_at: number };
    expect(row).toMatchObject({ pr_number: 777, head_ref: 'agent-hub/dev/session-x' });
    expect(row.merged_at).toBeGreaterThan(0);
  });

  it('names a worktree left on the old commit in the one merge comment', () => {
    const projectId = `local-merge-${uuidv4().slice(0, 8)}`;
    const board = getOrCreateBoard(stmts, projectId);
    const start = board.columns.find((c) => c.name.toLowerCase() !== 'done')!;
    const prUrl = 'local-branch:epic/target...agent-hub/dev/session-abc';
    const cardId = uuidv4();
    stmts.createKanbanCard.run(
      cardId,
      start.id,
      board.board.id,
      'Local merge card',
      '',
      'medium',
      null,
      null,
      null,
      null,
      'test',
      null,
      0,
    );
    db.prepare('UPDATE kanban_cards SET pr_url = ? WHERE id = ?').run(prUrl, cardId);

    const comments = (id: string) =>
      (stmts.getKanbanCardComments.all(id) as Array<{ content: string }>).map((c) => c.content);

    handleGithubCardOnMerge(
      { stmts, broadcast: () => undefined },
      {
        projectId,
        prUrl,
        mergedBy: 'finalize-automation',
        mergeMethod: 'squash',
        staleWorktrees: [{ path: '/work/early', command: 'git read-tree -m -u abc123 HEAD' }],
      },
    );
    const posted = comments(cardId);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('Merged agent-hub/dev/session-abc into epic/target locally');
    expect(posted[0]).toContain(
      '/work/early still has the old epic/target files. Run `git read-tree -m -u abc123 HEAD` in that folder',
    );
    expect(posted[0]).not.toMatch(/[\u2013\u2014]/);
  });

  it('says nothing about worktrees when none is behind', () => {
    const projectId = `local-merge-${uuidv4().slice(0, 8)}`;
    const board = getOrCreateBoard(stmts, projectId);
    const start = board.columns.find((c) => c.name.toLowerCase() !== 'done')!;
    const prUrl = 'local-branch:epic/target...agent-hub/dev/session-def';
    const cardId = uuidv4();
    stmts.createKanbanCard.run(
      cardId,
      start.id,
      board.board.id,
      'Local merge card',
      '',
      'medium',
      null,
      null,
      null,
      null,
      'test',
      null,
      0,
    );
    db.prepare('UPDATE kanban_cards SET pr_url = ? WHERE id = ?').run(prUrl, cardId);
    handleGithubCardOnMerge(
      { stmts, broadcast: () => undefined },
      { projectId, prUrl, mergedBy: 'finalize-automation', staleWorktrees: [] },
    );
    const rows = stmts.getKanbanCardComments.all(cardId) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain('read-tree');
  });
});
