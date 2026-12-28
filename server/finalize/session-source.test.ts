import { mkdtemp, rm, mkdir, utimes } from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  acquireFinalizeSource,
  reapFinalizeSourceCheckouts,
  selectRetainedFinalizeSourceIds,
} from './session-source.js';
import { setSessionWorktreeIoResolver } from '../session-worktree-io.js';
import { FakeWorktreeIo } from '../test/fake-worktree-io.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setSessionWorktreeIoResolver(null);
  await Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => {})));
});

async function tmpDir(tag: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `finalize-src-${tag}-`));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('acquireFinalizeSource', () => {
  it('returns the session worktree directly, with no staging copy', async () => {
    const io = new FakeWorktreeIo({}, '/wt');
    const source = await acquireFinalizeSource({
      runId: 'run-1',
      sessionId: 'sess-1',
      worktreePath: '/wt',
      branch: 'feature/x',
      io,
    });
    expect(source).toEqual({ path: '/wt' });
    // Nothing is materialized: no git, no shell, no file copied out.
    expect(io.gitCalls).toEqual([]);
    expect(io.execCalls).toEqual([]);
    expect(io.downloads).toEqual([]);
  });

  it('uses the worktree the session registry resolves', async () => {
    const io = new FakeWorktreeIo({}, '/resolved-wt');
    setSessionWorktreeIoResolver(async () => io);
    const source = await acquireFinalizeSource({
      runId: 'run-2',
      sessionId: 'sess-2',
      worktreePath: '/recorded-wt',
      branch: 'feature/x',
    });
    expect(source).toEqual({ path: '/resolved-wt' });
    expect(io.gitCalls).toEqual([]);
  });

  it('falls back to the recorded worktree path without a resolver', async () => {
    const source = await acquireFinalizeSource({
      runId: 'run-3',
      sessionId: 'sess-3',
      worktreePath: '/recorded-wt',
      branch: 'feature/x',
    });
    expect(source).toEqual({ path: '/recorded-wt' });
  });
});

describe('reapFinalizeSourceCheckouts', () => {
  const OLD = Date.now() - 60 * 60_000;

  async function checkoutDir(root: string, runId: string, mtimeMs: number): Promise<string> {
    const dir = path.join(root, runId);
    await mkdir(dir, { recursive: true });
    await utimes(dir, new Date(mtimeMs), new Date(mtimeMs));
    return dir;
  }

  it('keeps a parked run checkout and removes an abandoned one', async () => {
    // A run at ready_to_push has `ended_at` set but is not finished until the
    // push happens, so the container reaper's "active" rule is the wrong one.
    const root = await tmpDir('reap');
    const parked = await checkoutDir(root, 'parked', OLD);
    const abandoned = await checkoutDir(root, 'abandoned', OLD);

    const reaped = await reapFinalizeSourceCheckouts({
      retainRunIds: () => new Set(['parked']),
      root,
      ownerOf: () => 'own',
      logger: { warn: () => {} },
    });

    expect(reaped).toEqual(['abandoned']);
    expect(existsSync(parked)).toBe(true);
    expect(existsSync(abandoned)).toBe(false);
  });

  it('spares a checkout younger than the grace window', async () => {
    // Guards the race where a checkout is created a tick before its run row is
    // observable.
    const root = await tmpDir('reap');
    const fresh = await checkoutDir(root, 'fresh', Date.now());

    const reaped = await reapFinalizeSourceCheckouts({
      retainRunIds: () => new Set(),
      root,
      ownerOf: () => 'own',
      logger: { warn: () => {} },
    });

    expect(reaped).toEqual([]);
    expect(existsSync(fresh)).toBe(true);
  });

  it('keeps per-job copies while the parent run is retained', async () => {
    const root = await tmpDir('reap-job');
    const runDir = await checkoutDir(root, 'run-live', OLD);
    const jobCopy = await checkoutDir(root, 'run-live.job.frontend-default', OLD);
    const otherJob = await checkoutDir(root, 'run-dead.job.frontend-default', OLD);

    const reaped = await reapFinalizeSourceCheckouts({
      retainRunIds: () => new Set(['run-live']),
      root,
      ownerOf: () => 'own',
      logger: { warn: () => {} },
    });

    expect(reaped).toEqual(['run-dead.job.frontend-default']); // only the other run's copy
    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(jobCopy)).toBe(true);
    expect(existsSync(otherJob)).toBe(false);
  });

  it('keeps a live deployment job checkout past the grace window', async () => {
    // Local deploys acquire the runner with runId = deploymentId, so their job
    // copy is `<deploymentId>.job.<env>`. Retaining only finalize_runs ids let a
    // long `npm ci` lose its working tree after five minutes.
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE finalize_runs (id TEXT PRIMARY KEY, status TEXT, phase TEXT,
        ended_at TEXT, validated_head_sha TEXT);
      CREATE TABLE deployments (id TEXT PRIMARY KEY, status TEXT);
      INSERT INTO finalize_runs VALUES ('run-live', 'running', 'checks', NULL, NULL);
      INSERT INTO finalize_runs VALUES ('run-done', 'passed', 'checks', '2026-01-01', NULL);
      INSERT INTO deployments VALUES ('dep-running', 'running');
      INSERT INTO deployments VALUES ('dep-pending', 'pending');
      INSERT INTO deployments VALUES ('dep-gated', 'awaiting_approval');
      INSERT INTO deployments VALUES ('dep-ok', 'success');
      INSERT INTO deployments VALUES ('dep-failed', 'error');
    `);

    const retained = selectRetainedFinalizeSourceIds(db);
    expect([...retained].sort()).toEqual(['dep-gated', 'dep-pending', 'dep-running', 'run-live']);

    const root = await tmpDir('reap-deploy');
    const live = await checkoutDir(root, 'dep-running.job.production-deploy', OLD);
    const finished = await checkoutDir(root, 'dep-ok.job.production-deploy', OLD);
    const failed = await checkoutDir(root, 'dep-failed.job.production-deploy', OLD);

    const reaped = await reapFinalizeSourceCheckouts({
      retainRunIds: () => selectRetainedFinalizeSourceIds(db),
      root,
      ownerOf: () => 'own',
      logger: { warn: () => {} },
    });
    db.close();

    expect(reaped.sort()).toEqual([
      'dep-failed.job.production-deploy',
      'dep-ok.job.production-deploy',
    ]);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(finished)).toBe(false);
    expect(existsSync(failed)).toBe(false);
  });

  it('is a no-op when no job has ever run on this host', async () => {
    await expect(
      reapFinalizeSourceCheckouts({
        retainRunIds: () => new Set(),
        root: path.join(os.tmpdir(), 'finalize-source-does-not-exist'),
        logger: { warn: () => {} },
      }),
    ).resolves.toEqual([]);
  });
});
