import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetQualityStatsCache,
  computeQualityStats,
  isRevertCommit,
  revertedShas,
  revertedTitle,
  walkDefaultBranch,
} from './agent-quality-stats.js';
import { CORRECTION_CHECKS_SCHEMA } from './correction-checks-schema.js';

let repo: string;

function gitAt(date: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
}

function commit(date: string, file: string, message: string): string {
  writeFileSync(path.join(repo, file), `${message}\n${date}\n`);
  gitAt(date, ['add', '-A']);
  gitAt(date, ['commit', '-q', '-m', message]);
  return gitAt(date, ['rev-parse', 'HEAD']).trim();
}

beforeAll(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), 'quality-stats-'));
  gitAt('2026-07-01T10:00:00Z', ['init', '-q', '-b', 'main']);
  const a = commit('2026-07-02T10:00:00Z', 'a.txt', 'Add a');
  const b = commit(
    '2026-07-03T10:00:00Z',
    'b.txt',
    'Add b\n\nMentions Revert "x" only in the body.',
  );
  // `git revert` style: subject and body both match.
  commit('2026-08-05T10:00:00Z', 'a.txt', `Revert "Add a"\n\nThis reverts commit ${a}.`);
  // Body-only revert, e.g. a squash merge that kept the revert body.
  commit('2026-08-20T10:00:00Z', 'c.txt', `Undo the a change (#12)\n\nThis reverts commit ${a}.`);
  commit('2026-09-01T10:00:00Z', 'd.txt', 'Reverted nothing, just a normal commit');
  // A side branch merged with a merge commit: the merge-count fallback sees it.
  gitAt('2026-09-02T10:00:00Z', ['checkout', '-q', '-b', 'feature']);
  commit('2026-09-02T11:00:00Z', 'e.txt', 'Feature work');
  gitAt('2026-09-03T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-09-03T10:00:00Z', ['merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature']);
  // Feature-local revert: added and reverted on the branch, never shipped.
  gitAt('2026-09-04T10:00:00Z', ['checkout', '-q', '-b', 'local']);
  const f = commit('2026-09-04T11:00:00Z', 'f.txt', 'Add f');
  commit('2026-09-05T10:00:00Z', 'f.txt', `Revert "Add f"\n\nThis reverts commit ${f}.`);
  gitAt('2026-09-06T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-09-06T10:00:00Z', ['merge', '-q', '--no-ff', '-m', 'Merge local', 'local']);
  // Revert PR written in September, merged in October: dated by the merge.
  gitAt('2026-09-07T10:00:00Z', ['checkout', '-q', '-b', 'revert-b']);
  commit('2026-09-07T11:00:00Z', 'b.txt', `Revert "Add b"\n\nThis reverts commit ${b}.`);
  gitAt('2026-10-02T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-10-02T10:00:00Z', ['merge', '-q', '--no-ff', '-m', 'Merge revert-b', 'revert-b']);
  // Squash commit whose body lists a revert of a commit main never had.
  commit(
    '2026-10-03T10:00:00Z',
    'g.txt',
    'Feature g (#20)\n\n* Add g\n\n* Revert "Add g"\n\nThis reverts commit deadbeefdeadbeef.',
  );
  const h = commit('2026-10-04T10:00:00Z', 'h.txt', 'Add h');
  const i = commit('2026-10-04T11:00:00Z', 'i.txt', 'Add i');
  commit('2026-10-04T12:00:00Z', 'j.txt', 'Add j');
  // Revert PR whose merge message repeats the revert: one rollback, not two.
  gitAt('2026-10-05T10:00:00Z', ['checkout', '-q', '-b', 'revert-h']);
  commit('2026-10-05T11:00:00Z', 'h.txt', `Revert "Add h"\n\nThis reverts commit ${h}.`);
  gitAt('2026-10-06T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-10-06T10:00:00Z', [
    'merge',
    '-q',
    '--no-ff',
    '-m',
    'Revert "Add h"',
    '-m',
    `This reverts commit ${h.slice(0, 7)}.`,
    'revert-h',
  ]);
  // One PR with two distinct rollbacks, one of them a hand-written subject.
  gitAt('2026-10-07T10:00:00Z', ['checkout', '-q', '-b', 'two']);
  commit('2026-10-07T11:00:00Z', 'i.txt', `Revert "Add i"\n\nThis reverts commit ${i}.`);
  commit('2026-10-07T12:00:00Z', 'j.txt', 'Revert "Add j"');
  gitAt('2026-10-08T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-10-08T10:00:00Z', ['merge', '-q', '--no-ff', '-m', 'Merge two', 'two']);
  // Hand-written subject-only revert of branch-only work.
  gitAt('2026-10-09T10:00:00Z', ['checkout', '-q', '-b', 'local2']);
  commit('2026-10-09T11:00:00Z', 'k.txt', 'Add k');
  commit('2026-10-09T12:00:00Z', 'k.txt', 'Revert "Add k"');
  gitAt('2026-10-10T10:00:00Z', ['checkout', '-q', 'main']);
  gitAt('2026-10-10T10:00:00Z', ['merge', '-q', '--no-ff', '-m', 'Merge local2', 'local2']);
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  __resetQualityStatsCache();
});

describe('isRevertCommit', () => {
  it('matches the revert subject or the revert body line', () => {
    expect(isRevertCommit('Revert "Add a"', '')).toBe(true);
    expect(isRevertCommit('Undo', 'This reverts commit abc1234.')).toBe(true);
    expect(isRevertCommit('Reverted nothing', '')).toBe(false);
    expect(isRevertCommit('Add b', 'Mentions Revert "x" only in the body.')).toBe(false);
    expect(isRevertCommit('Fix', 'This reverts commit later.')).toBe(false);
  });

  it('reads the reverted title from a subject', () => {
    expect(revertedTitle('Revert "Add a"')).toBe('Add a');
    expect(revertedTitle('Revert "Add a" (#12)')).toBe('Add a');
    expect(revertedTitle('Revert "Revert "Add a""')).toBe('Revert "Add a"');
    expect(revertedTitle('Add a')).toBeNull();
  });

  it('extracts every reverted sha from a body', () => {
    expect(revertedShas('This reverts commit abc1234.\nThis reverts commit def5678.')).toEqual([
      'abc1234',
      'def5678',
    ]);
  });
});

describe('walkDefaultBranch on a fixture repo', () => {
  it('counts shipped reverts by integration date and skips feature-local ones', async () => {
    const walk = await walkDefaultBranch(repo, 'refs/heads/main');
    const days = walk.revertTimes.map((s) => new Date(s * 1000).toISOString().slice(0, 10));
    // Two direct reverts in August; revert PRs at their October merges, the
    // Oct 6 one once despite its revert-shaped merge message, Oct 8 twice for
    // two distinct targets. Branch-only reverts (Sep 5, Oct 9) and the squash
    // body naming an unknown sha are not counted.
    expect(days.sort()).toEqual([
      '2026-08-05',
      '2026-08-20',
      '2026-10-02',
      '2026-10-06',
      '2026-10-08',
      '2026-10-08',
    ]);
    expect(walk.mergeTimes).toHaveLength(6);
  });
});

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pull_requests (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, base_branch TEXT NOT NULL,
    status TEXT NOT NULL, merged_at INTEGER)`);
  db.exec(CORRECTION_CHECKS_SCHEMA);
  return db;
}

const NOW = new Date('2026-10-15T00:00:00Z');

describe('computeQualityStats', () => {
  it('uses native PR rows for the denominator when the project has any', async () => {
    const db = freshDb();
    const insert = db.prepare(
      `INSERT INTO pull_requests (id, project_id, base_branch, status, merged_at) VALUES (?, 'p', ?, ?, ?)`,
    );
    for (let i = 0; i < 4; i++) insert.run(`m${i}`, 'main', 'merged', Date.parse('2026-08-10'));
    insert.run('other-base', 'release', 'merged', Date.parse('2026-08-10'));
    insert.run('open', 'main', 'open', null);

    const stats = await computeQualityStats(db, {
      project: { id: 'p', cwd: repo },
      months: 4,
      now: NOW,
    });
    expect(stats.buckets.map((b) => b.label)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10']);
    expect(stats.reverts.default_branch).toBe('main');
    expect(stats.reverts.merged_source).toBe('native_prs');
    expect(stats.reverts.reverts).toEqual([0, 2, 0, 4]);
    expect(stats.reverts.merged_prs).toEqual([0, 4, 0, 0]);
    expect(stats.reverts.revert_rate).toEqual([null, 0.5, null, null]);
  });

  it('falls back to first-parent merge commits when there are no native PR rows', async () => {
    const stats = await computeQualityStats(freshDb(), {
      project: { id: 'p2', cwd: repo },
      months: 4,
      now: NOW,
    });
    expect(stats.reverts.merged_source).toBe('merge_commits');
    expect(stats.reverts.merged_prs).toEqual([0, 0, 2, 4]);
    expect(stats.reverts.history_available).toBe(true);
  });

  it('returns no rate when native PRs merged but no history could be read', async () => {
    const db = freshDb();
    db.prepare(
      `INSERT INTO pull_requests (id, project_id, base_branch, status, merged_at) VALUES ('m', 'p4', 'main', 'merged', ?)`,
    ).run(Date.parse('2026-10-05'));
    const stats = await computeQualityStats(db, {
      project: { id: 'p4', cwd: path.join(repo, 'nope') },
      months: 2,
      now: NOW,
    });
    expect(stats.reverts.history_available).toBe(false);
    expect(stats.reverts.merged_source).toBe('native_prs');
    expect(stats.reverts.merged_prs).toEqual([0, 1]);
    expect(stats.reverts.revert_rate).toEqual([null, null]);
  });

  it('reports no history when the checkout is missing', async () => {
    const stats = await computeQualityStats(freshDb(), {
      project: { id: 'p3', cwd: path.join(repo, 'nope') },
      months: 2,
      now: NOW,
    });
    expect(stats.reverts.history_available).toBe(false);
    expect(stats.reverts.merged_source).toBe('none');
    expect(stats.reverts.reverts).toEqual([0, 0]);
  });

  it('counts correction checks cumulatively, shipped and started', async () => {
    const db = freshDb();
    const insert = db.prepare(
      `INSERT INTO correction_checks (id, project_id, source_type, source_id, session_id, rule_name, status, created_at, shipped_at)
       VALUES (?, 'p', 'message', ?, ?, ?, ?, ?, ?)`,
    );
    const t = (d: string) => Date.parse(d);
    insert.run('c0', 's0', 'x0', 'rule-a', 'shipped', t('2026-05-01'), t('2026-05-02'));
    insert.run('c1', 's1', 'x1', null, 'shipped', t('2026-07-10'), t('2026-08-01'));
    insert.run('c2', 's2', 'x2', 'rule-b', 'started', t('2026-08-03'), null);
    insert.run('c3', 's3', 'x3', 'rule-c', 'shipped', t('2026-09-01'), t('2026-09-02'));

    const stats = await computeQualityStats(db, {
      project: { id: 'p', cwd: repo },
      months: 4,
      now: NOW,
    });
    expect(stats.corrections.shipped_cumulative).toEqual([1, 2, 3, 3]);
    expect(stats.corrections.started_cumulative).toEqual([2, 3, 4, 4]);
    expect(stats.corrections.shipped_total).toBe(3);
    expect(stats.corrections.started_total).toBe(4);
    expect(stats.corrections.shipped_without_rule_name).toBe(1);
  });
});
