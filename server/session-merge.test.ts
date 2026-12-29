import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from './db.js';
import { getOrCreateBoard } from './routes/board.js';
import { __testResetGithubMergeReconcile, recordGithubPrMerge } from './github-pr-merges.js';
import { reconcileSessionMerge, sessionMergedAt } from './session-merge.js';
import type { Project, SessionRow } from './types.js';

const PROJECT = 'session-merge-proj';
const project = { id: PROJECT, name: 'Proj' } as Project;
const hosted = { ...project, gitHost: 'agenthub' } as Project;
const github = { ...project, githubRepo: 'acme/web' } as Project;

beforeAll(() => initDb(mkdtempSync(path.join(tmpdir(), 'ah-session-merge-'))));

beforeEach(() => {
  __testResetGithubMergeReconcile();
  for (const table of ['pull_requests', 'github_pr_merges', 'pr_creation_logs', 'kanban_cards']) {
    getDb().exec(`DELETE FROM ${table}`);
  }
});

/** A session on its own branch, whose card a person already dragged to Done. */
function branchSession(): SessionRow {
  const s = getStmts();
  const id = randomUUID();
  s.createSession.run(id, 'dev-agent', 'Work', 'claude-code', 'sonnet', 1, 0, 1);
  getDb()
    .prepare('UPDATE sessions SET worktree_branch = ? WHERE id = ?')
    .run(`agent-hub/dev-agent/session-${id.slice(0, 8)}`, id);
  const { board, columns } = getOrCreateBoard(s, PROJECT);
  const done = columns.find((c) => c.name === 'Done')!.id;
  const card = randomUUID();
  s.createKanbanCard.run(
    ...[card, done, board.id, 'Card', '', 'medium', null, null, null, null, null, id, 0],
  );
  getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(id, card);
  return s.getSession.get(id) as SessionRow;
}

function pr(session: SessionRow, status: 'open' | 'merged', mergedAt: number | null = null) {
  getDb()
    .prepare(
      `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch, head_sha,
         status, author, created_at, updated_at, merged_at)
       VALUES (?, ?, 1, 'PR', ?, 'main', 'abc', ?, 'dev', 1, 1, ?)`,
    )
    .run(randomUUID(), PROJECT, session.worktree_branch, status, mergedAt);
}

describe('sessionMergedAt', () => {
  it('goes by the pull request, never by the card', () => {
    const session = branchSession();
    for (const p of [hosted, project]) expect(sessionMergedAt(session, p)).toBeNull();
    pr(session, 'open');
    for (const p of [hosted, project]) expect(sessionMergedAt(session, p)).toBeNull();
    getDb().exec('DELETE FROM pull_requests');
    pr(session, 'merged', 1_700_000_000_000);
    for (const p of [hosted, project]) {
      expect(sessionMergedAt(session, p)).toBe(1_700_000_000_000);
    }
  });

  it('finds a github.com merge by the branch', () => {
    const session = branchSession();
    const prUrl = 'https://github.com/acme/web/pull/7';
    recordGithubPrMerge({
      projectId: PROJECT,
      prUrl,
      headRef: session.worktree_branch,
      mergedAt: 1_700_000_000_000,
    });
    expect(sessionMergedAt(session, github)).toBe(1_700_000_000_000);
    expect(sessionMergedAt(session, hosted)).toBeNull();
  });

  it('finds a github.com merge through the PR the Hub opened for the session', () => {
    const session = branchSession();
    const prUrl = 'https://github.com/acme/web/pull/42';
    getDb()
      .prepare(
        `INSERT INTO pr_creation_logs (id, project_id, session_id, pr_url, pr_title, author_agent)
         VALUES (?, ?, ?, ?, 'PR', 'dev')`,
      )
      .run(randomUUID(), PROJECT, session.id, prUrl);
    recordGithubPrMerge({ projectId: PROJECT, prUrl, mergedAt: 1_700_000_000_123 });
    expect(sessionMergedAt(session, github)).toBe(1_700_000_000_123);
  });
});

describe('reconcileSessionMerge', () => {
  const deps = (githubFetch: unknown, token: string | null = 'tok') =>
    ({ config: {}, resolveGithubToken: async () => token, githubFetch }) as never;

  it('records a merge made on github.com', async () => {
    const session = branchSession();
    const pulls = [
      {
        number: 9,
        html_url: 'https://github.com/acme/web/pull/9',
        merged_at: '2026-01-02T03:04:05Z',
        head: { ref: session.worktree_branch },
      },
      { number: 8, html_url: 'https://github.com/acme/web/pull/8', merged_at: null },
    ];
    const githubFetch = vi.fn(async (_url: string) => new Response(JSON.stringify(pulls)));
    await reconcileSessionMerge(deps(githubFetch), session, github);
    const url = String(githubFetch.mock.calls[0]![0]);
    expect(url).toContain('/repos/acme/web/pulls?state=closed');
    expect(url).toContain(encodeURIComponent(`acme:${session.worktree_branch}`));
    expect(sessionMergedAt(session, github)).toBe(Date.parse('2026-01-02T03:04:05Z'));
  });

  it('asks once per branch within the throttle time', async () => {
    const session = branchSession();
    const githubFetch = vi.fn(async () => new Response('[]'));
    await reconcileSessionMerge(deps(githubFetch), session, github);
    await reconcileSessionMerge(deps(githubFetch), session, github);
    expect(githubFetch).toHaveBeenCalledTimes(1);
    expect(sessionMergedAt(session, github)).toBeNull();
  });

  it('never asks GitHub for a Hub-hosted repo or without a token', async () => {
    const session = branchSession();
    const githubFetch = vi.fn();
    await reconcileSessionMerge(deps(githubFetch), session, { ...github, gitHost: 'agenthub' });
    await reconcileSessionMerge(deps(githubFetch, null), session, github);
    expect(githubFetch).not.toHaveBeenCalled();
  });
});
