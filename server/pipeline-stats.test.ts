import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetPipelineStatsCache,
  classifyCommit,
  computePipelineStats,
  normalizeInfraReason,
  normalizePipelineMonths,
  NO_REASON_LABEL,
  reviewFirstRoundStats,
} from './pipeline-stats.js';

let repo: string;

function gitAt(date: string, args: string[], author = { name: 't', email: 't@example.com' }) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
}

function commit(date: string, message: string, author?: { name: string; email: string }) {
  writeFileSync(path.join(repo, 'f.txt'), `${message}\n${date}\n`);
  gitAt(date, ['add', '-A'], author);
  gitAt(date, ['commit', '-q', '-m', message], author);
  return gitAt(date, ['rev-parse', 'HEAD']).trim();
}

// The native merge service authors every squash as this identity, human PR or not.
const NATIVE_MERGE = { name: 'Agent Hub', email: 'agent-hub@localhost' };
let agentSquashSha: string;

beforeAll(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), 'pipeline-stats-'));
  gitAt('2025-01-01T10:00:00Z', ['init', '-q', '-b', 'main']);
  // Before a 4-month window ending 2026-10: not counted.
  commit('2026-01-05T10:00:00Z', 'Old work\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  commit('2026-07-02T10:00:00Z', 'Agent work\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  commit('2026-07-03T10:00:00Z', 'Hand work');
  commit('2026-08-01T10:00:00Z', 'Release 1.2', {
    name: 'release',
    email: 'release-bot@agent-hub.local',
  });
  commit(
    '2026-08-02T10:00:00Z',
    'Fix a typo by hand (#7)\n\nMerged-by: Agent Hub (ryan)',
    NATIVE_MERGE,
  );
  agentSquashSha = commit(
    '2026-08-03T10:00:00Z',
    'Add a feature (#8)\n\nMerged-by: Agent Hub (ryan)',
    NATIVE_MERGE,
  );
  // A merged side branch: only the merge commit is first-parent.
  gitAt('2026-09-01T10:00:00Z', ['checkout', '-q', '-b', 'side']);
  commit('2026-09-01T11:00:00Z', 'Side commit');
  gitAt('2026-09-02T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-09-02T10:00:00Z', [
    'merge',
    '-q',
    '--no-ff',
    '-m',
    "Merge branch 'agent-hub/agent-hub-dev/session-ab12cd'",
    'side',
  ]);
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  __resetPipelineStatsCache();
});

describe('classifyCommit', () => {
  it('marks bot and mirror authors as automation', () => {
    expect(
      classifyCommit('dependabot[bot]', '49699333+dependabot[bot]@users.noreply.github.com', ''),
    ).toBe('automation');
    expect(classifyCommit('Mirror', 'mirror@agent-hub.local', '')).toBe('automation');
    expect(classifyCommit('Release', 'release-bot@agent-hub.local', 'Co-Authored-By: Claude')).toBe(
      'automation',
    );
  });

  it('marks agent commits by email, trailer, footer or session branch', () => {
    expect(
      classifyCommit('R', 'r@x.com', 'Fix\n\nCo-authored-by: Cursor Agent <c@cursor.com>'),
    ).toBe('agent');
    expect(classifyCommit('R', 'r@x.com', 'Fix\n\nCo-Authored-By: Copilot <x@github.com>')).toBe(
      'agent',
    );
    expect(classifyCommit('R', 'r@x.com', 'Fix\n\nGenerated with [Codex](https://x)')).toBe(
      'agent',
    );
    expect(
      classifyCommit('R', 'r@x.com', "Merge branch 'agent-hub/agent-hub-dev/session-0a1b2c'"),
    ).toBe('agent');
  });

  it('leaves everything else unmarked', () => {
    // The native merge identity is not evidence of agent work.
    expect(
      classifyCommit('Agent Hub', 'agent-hub@localhost', 'Fix (#7)\n\nMerged-by: Agent Hub (ryan)'),
    ).toBe('unmarked');
    expect(
      classifyCommit('Agent Hub', 'agent-hub@localhost', 'Merge pull request #9 from fix-typo'),
    ).toBe('unmarked');
    expect(classifyCommit('R', 'r@x.com', 'Fix\n\nCo-Authored-By: Alice <a@x.com>')).toBe(
      'unmarked',
    );
    expect(classifyCommit('R', 'r@x.com', 'Mention claude in the subject')).toBe('unmarked');
  });
});

describe('normalizeInfraReason', () => {
  it('groups the superseded interruption with the plain one', () => {
    const plain = 'Finalize run interrupted (server restart or crash)';
    expect(normalizeInfraReason(`${plain} — superseded by an automatic re-run`)).toBe(plain);
    expect(normalizeInfraReason(plain)).toBe(plain);
    expect(normalizeInfraReason(null)).toBe(NO_REASON_LABEL);
    expect(normalizeInfraReason('  ')).toBe(NO_REASON_LABEL);
  });
});

describe('normalizePipelineMonths', () => {
  it('defaults to 12 and caps at 24', () => {
    expect(normalizePipelineMonths(undefined)).toBe(12);
    expect(normalizePipelineMonths(99)).toBe(24);
    expect(normalizePipelineMonths(0)).toBe(1);
  });
});

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pull_requests (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
    head_branch TEXT NOT NULL DEFAULT 'b', merged_sha TEXT,
    merged_at INTEGER, closed_at INTEGER)`);
  db.exec(`CREATE TABLE finalize_review_rounds (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, project_id TEXT NOT NULL, session_id TEXT,
    round INTEGER NOT NULL, verdict TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE finalize_runs (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
    failure_reason TEXT, started_at INTEGER NOT NULL)`);
  return db;
}

const NOW = new Date('2026-10-15T00:00:00Z');
const IN = Date.parse('2026-08-10T00:00:00Z');
const BEFORE = Date.parse('2026-05-10T00:00:00Z');

describe('reviewFirstRoundStats', () => {
  it('judges each session by its earliest round and keys sessionless rounds by run', () => {
    const db = freshDb();
    const ins = db.prepare(
      `INSERT INTO finalize_review_rounds (id, run_id, project_id, session_id, round, verdict, created_at)
       VALUES (?, ?, 'p', ?, ?, ?, ?)`,
    );
    // s1: changes requested first, approved on a later run.
    ins.run('a', 'r1', 's1', 1, 'changes_requested', IN);
    ins.run('b', 'r2', 's1', 1, 'approved', IN + 1000);
    // s2: same timestamp, round order breaks the tie.
    ins.run('c', 'r3', 's2', 2, 'changes_requested', IN);
    ins.run('d', 'r3', 's2', 1, 'approved', IN);
    // Sessionless run approved on round 1.
    ins.run('e', 'r4', null, 1, 'approved', IN);
    // s3 started before the window: its in-window approval is not a first round.
    ins.run('f', 'r5', 's3', 1, 'changes_requested', BEFORE);
    ins.run('g', 'r6', 's3', 1, 'approved', IN);
    ins.run('h', 'r7', 's9', 1, 'approved', IN);
    db.prepare(`UPDATE finalize_review_rounds SET project_id = 'other' WHERE id = 'h'`).run();

    const since = Date.parse('2026-07-01T00:00:00Z');
    expect(reviewFirstRoundStats(db, 'p', since)).toEqual({
      sessions: 3,
      first_round_approved: 2,
    });
  });
});

describe('computePipelineStats', () => {
  it('counts authorship, PR outcomes, review rounds and infra failures in the window', async () => {
    const db = freshDb();
    const pr = db.prepare(
      `INSERT INTO pull_requests (id, project_id, status, merged_at, closed_at) VALUES (?, 'p', ?, ?, ?)`,
    );
    pr.run('m1', 'merged', IN, IN);
    pr.run('m2', 'merged', IN, IN);
    pr.run('m-old', 'merged', BEFORE, BEFORE);
    pr.run('c1', 'closed', null, IN);
    pr.run('o1', 'open', null, null);
    // Native squash merges: provenance comes from the PR's head branch.
    const native = db.prepare(
      `INSERT INTO pull_requests (id, project_id, status, head_branch, merged_sha, merged_at)
       VALUES (?, 'p', 'merged', ?, ?, ?)`,
    );
    native.run('n-agent', 'agent-hub/agent-hub-dev/session-ab12cd34', agentSquashSha, BEFORE);
    native.run('n-human', 'fix-typo', 'not-on-main', BEFORE);

    const round = db.prepare(
      `INSERT INTO finalize_review_rounds (id, run_id, project_id, session_id, round, verdict, created_at)
       VALUES (?, ?, 'p', ?, ?, ?, ?)`,
    );
    round.run('a', 'r1', 's1', 1, 'approved', IN);
    round.run('b', 'r2', 's2', 1, 'changes_requested', IN);
    round.run('c', 'r2', 's2', 2, 'approved', IN + 1);

    const run = db.prepare(
      `INSERT INTO finalize_runs (id, project_id, status, failure_reason, started_at) VALUES (?, 'p', ?, ?, ?)`,
    );
    const interrupted = 'Finalize run interrupted (server restart or crash)';
    run.run('f1', 'infra_error', interrupted, IN);
    run.run('f2', 'infra_error', `${interrupted} — superseded by an automatic re-run`, IN);
    run.run('f3', 'infra_error', 'container_unavailable', IN);
    run.run('f4', 'timed_out', null, IN);
    run.run('f5', 'pushed', null, IN);
    run.run('f6', 'infra_error', 'spot_reclaimed', BEFORE);

    const stats = await computePipelineStats(db, {
      project: { id: 'p', cwd: repo },
      months: 4,
      now: NOW,
    });
    expect(stats.since).toBe('2026-07-01');
    expect(stats.commits).toEqual({
      default_branch: 'main',
      history_available: true,
      total: 6,
      agent: 3,
      unmarked: 2,
      automation: 1,
    });
    expect(stats.pull_requests).toEqual({ merged: 2, closed_unmerged: 1 });
    expect(stats.review).toEqual({
      sessions: 2,
      first_round_approved: 1,
      rounds: 3,
      changes_requested_rounds: 1,
    });
    expect(stats.finalize).toEqual({
      runs: 5,
      infra_error: 3,
      timed_out: 1,
      top_infra_reasons: [
        { reason: interrupted, count: 2 },
        { reason: 'container_unavailable', count: 1 },
      ],
    });
  });

  it('reports no history when the project has no repo', async () => {
    const stats = await computePipelineStats(freshDb(), {
      project: { id: 'none', cwd: path.join(os.tmpdir(), 'pipeline-stats-missing') },
      months: 12,
      now: NOW,
    });
    expect(stats.commits.history_available).toBe(false);
    expect(stats.commits.total).toBe(0);
    expect(stats.finalize.top_infra_reasons).toEqual([]);
  });
});
