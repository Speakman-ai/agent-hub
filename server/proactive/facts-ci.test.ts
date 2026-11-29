/**
 * Push/PR CI failures as proactive facts. These runs log under an ownerless
 * sentinel session, so the session-owner Finalize collector never saw them;
 * they are credited to the PR author instead.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { Project, Stmts } from '../types.js';

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { initDb, getStmts, getDb } = await import('../db.js');
const { collectDevFacts } = await import('./facts.js');
const events = await import('./events.js');

let userId = '';
let otherId = '';
const now = new Date('2026-11-27T12:00:00Z');
let project: Project;

function ciRun(
  id: string,
  opts: { branch: string; sha: string; status: string; trigger: string; ago: number },
): void {
  getStmts().createSession.run(`s-${id}`, 'ci-push', `CI ${id}`, 'claude-code', 'none', 0, 0, 1);
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
         idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email,
         started_at)
       VALUES (?, 'ci-push', ?, 'proj', ?, ?, ?, ?, ?, 'system', 'Agent Hub CI', 'ci@x', ?)`,
    )
    .run(
      id,
      `s-${id}`,
      opts.branch,
      opts.sha,
      `idem-${id}`,
      opts.status,
      opts.trigger,
      now.getTime() - opts.ago,
    );
}

let prNumber = 0;
function pr(opts: {
  author: string;
  head: string;
  status: 'open' | 'merged';
  mergedSha?: string;
}): void {
  prNumber += 1;
  getDb()
    .prepare(
      `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch,
         head_sha, status, author, merged_sha, merged_by, created_at, updated_at, merged_at)
       VALUES (?, 'proj', ?, 't', ?, 'main', 'h', ?, ?, ?, 'finalize-automation', 1, 1, ?)`,
    )
    .run(
      `pr-${prNumber}`,
      prNumber,
      opts.head,
      opts.status,
      opts.author,
      opts.mergedSha ?? null,
      opts.mergedSha ? 1 : null,
    );
}

function ciFacts(uid: string) {
  return collectDevFacts({
    userId: uid,
    caller: { userId: uid, localBypass: true },
    getProjects: () => [project],
    stmts: getStmts() as Stmts,
    now,
  }).filter((f) => f.kind === 'ci_failed');
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'proactive-ci-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userId = createUser({
    username: `c-${Math.random().toString(36).slice(2)}`,
    passwordHash: 'x',
  }).id;
  otherId = createUser({
    username: `d-${Math.random().toString(36).slice(2)}`,
    passwordHash: 'x',
  }).id;
  project = { id: 'proj', name: 'Proj' } as Project;
});

describe('CI failure facts', () => {
  it('credits a red default-branch run to the author of the merged PR', () => {
    pr({ author: userId, head: 'feat', status: 'merged', mergedSha: 'abc12345ff' });
    ciRun('r1', {
      branch: 'main',
      sha: 'abc12345ff',
      status: 'failed',
      trigger: 'git_push',
      ago: 60_000,
    });

    const mine = ciFacts(userId);
    expect(mine.map((f) => f.id)).toEqual(['ci_failed:r1']);
    expect(mine[0].target).toEqual({ projectId: 'proj', finalizeRunId: 'r1' });
    expect(mine[0].summary).toContain('main after your merge');
    expect(ciFacts(otherId)).toEqual([]);
  });

  it('credits PR-level and merge-check runs to the open PR author', () => {
    pr({ author: otherId, head: 'feat-x', status: 'open' });
    ciRun('p1', {
      branch: 'feat-x',
      sha: 's1',
      status: 'failed',
      trigger: 'pr_push',
      ago: 120_000,
    });
    ciRun('m1', {
      branch: 'merge-check/feat-x',
      sha: 's2',
      status: 'failed',
      trigger: 'merge_check',
      ago: 60_000,
    });
    expect(
      ciFacts(otherId)
        .map((f) => f.id)
        .sort(),
    ).toEqual(['ci_failed:m1', 'ci_failed:p1']);
    expect(ciFacts(userId)).toEqual([]);
  });

  it('falls back to the project owner when no PR matches', () => {
    project = { id: 'proj', name: 'Proj', ownerUserId: userId } as Project;
    ciRun('r1', {
      branch: 'main',
      sha: 'direct',
      status: 'failed',
      trigger: 'git_push',
      ago: 60_000,
    });
    expect(ciFacts(userId).map((f) => f.id)).toEqual(['ci_failed:r1']);
  });

  it('falls back to the project owner when the branch only has a closed or merged PR', () => {
    project = { id: 'proj', name: 'Proj', ownerUserId: userId } as Project;
    pr({ author: otherId, head: 'reused', status: 'merged', mergedSha: 'old' });
    getDb().prepare(`UPDATE pull_requests SET status = 'closed' WHERE number = ?`).run(prNumber);
    pr({ author: otherId, head: 'reused', status: 'merged', mergedSha: 'older' });
    ciRun('p1', { branch: 'reused', sha: 's1', status: 'failed', trigger: 'pr_push', ago: 60_000 });
    expect(ciFacts(userId).map((f) => f.id)).toEqual(['ci_failed:p1']);
    expect(ciFacts(otherId)).toEqual([]);
  });

  it('drops a failure once a newer non-cancelled run exists on the branch', () => {
    project = { id: 'proj', name: 'Proj', ownerUserId: userId } as Project;
    ciRun('old', { branch: 'main', sha: 'a', status: 'failed', trigger: 'git_push', ago: 120_000 });
    ciRun('superseded', {
      branch: 'main',
      sha: 'b',
      status: 'cancelled',
      trigger: 'git_push',
      ago: 90_000,
    });
    expect(ciFacts(userId).map((f) => f.id)).toEqual(['ci_failed:old']);
    ciRun('green', {
      branch: 'main',
      sha: 'c',
      status: 'succeeded',
      trigger: 'git_push',
      ago: 60_000,
    });
    expect(ciFacts(userId)).toEqual([]);
  });

  it('ignores session Finalize runs and passing CI', () => {
    project = { id: 'proj', name: 'Proj', ownerUserId: userId } as Project;
    ciRun('f1', { branch: 'b1', sha: 'a', status: 'failed', trigger: 'agent_block', ago: 60_000 });
    ciRun('ok', {
      branch: 'main',
      sha: 'b',
      status: 'succeeded',
      trigger: 'git_push',
      ago: 60_000,
    });
    expect(ciFacts(userId)).toEqual([]);
  });
});

describe('CI failure events', () => {
  it('maps a failed CI phase broadcast to a check for the PR author', () => {
    pr({ author: userId, head: 'feat', status: 'merged', mergedSha: 'sha9' });
    ciRun('r1', { branch: 'main', sha: 'sha9', status: 'failed', trigger: 'git_push', ago: 1000 });
    const triggers = events.mapBroadcastToProactiveTriggers({
      type: 'finalize_run_phase_changed',
      run_id: 'r1',
      session_id: 's-r1',
      phase: null,
      status: 'failed',
    });
    expect(triggers).toHaveLength(1);
    expect(triggers[0].userId).toBe(userId);
    expect(triggers[0].area).toBe('dev');
    const [fact] = ciFacts(userId);
    expect(triggers[0].matches(fact)).toBe(true);
  });

  it('ignores phase transitions, green runs, and session Finalize runs', () => {
    pr({ author: userId, head: 'feat', status: 'merged', mergedSha: 'sha9' });
    ciRun('r1', { branch: 'main', sha: 'sha9', status: 'failed', trigger: 'git_push', ago: 1000 });
    ciRun('f1', { branch: 'b', sha: 'sha9', status: 'failed', trigger: 'agent_block', ago: 1000 });
    const map = (data: Record<string, unknown>) =>
      events.mapBroadcastToProactiveTriggers({ type: 'finalize_run_phase_changed', ...data });
    expect(map({ run_id: 'r1', phase: 'checks', status: 'failed' })).toEqual([]);
    expect(map({ run_id: 'r1', phase: null, status: 'succeeded' })).toEqual([]);
    expect(map({ run_id: 'f1', phase: null, status: 'failed' })).toEqual([]);
  });
});
