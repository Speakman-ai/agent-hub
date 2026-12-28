import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { branchChangedPaths, branchDiffId } from './base-drift.js';
import {
  describeReusedJobs,
  loadBaseDriftRules,
  parseBaseDriftRules,
  reuseUnderConfig,
} from './base-drift-rules.js';
import { expandJobInstances, type CiConfig, type CiJob } from './ci-config-jobs.js';
import { jobInstanceKey } from './job-instance-key.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'base-drift-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('parseBaseDriftRules', () => {
  it('rejects unknown keys and empty job lists, naming where', () => {
    expect(parseBaseDriftRules('version: 1\nregistry: []').ok).toBe(false);
    const empty = parseBaseDriftRules('version: 1\nregistries: [{ path: a.yaml, jobs: [] }]');
    expect(!empty.ok && empty.error).toContain('registries.0.jobs');
  });

  it('treats a missing file as no rules', async () => {
    const warn = vi.fn();
    expect(await loadBaseDriftRules(dir, warn)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('reuseUnderConfig', () => {
  const job = (run: string, shards = 1): CiJob => ({
    runsOn: 'ubuntu-24.04',
    failFast: false,
    warmup: false,
    needs: [],
    retries: 0,
    matrixInclude: shards > 1 ? Array.from({ length: shards }, (_, i) => ({ s: `${i}` })) : [{}],
    steps: [{ name: 'run', run }],
  });
  const config = (jobs: Record<string, CiJob>, timeoutMinutes = 45): CiConfig => ({
    version: 2,
    on: ['finalize'],
    timeoutMinutes,
    jobs,
  });
  const lint = jobInstanceKey('lint', '');
  const build = jobInstanceKey('build', '');
  const reuse = {
    keys: new Set([lint, build]),
    config: config({ lint: job('lint'), build: job('b') }),
  };

  it('keeps results of jobs the ci config change left alone', () => {
    const next = config({ lint: job('lint'), build: job('b2'), added: job('new') });
    expect([...reuseUnderConfig(reuse, next)]).toEqual([lint]);
  });

  it('keeps nothing when the shared settings or the step layout moved', () => {
    const { jobs } = reuse.config;
    expect(reuseUnderConfig(reuse, config(jobs, 30)).size).toBe(0);
    expect(reuseUnderConfig(reuse, config({ first: job('x'), ...jobs })).size).toBe(0);
  });

  it('counts the kept instances of a job kept in part', () => {
    const c = config({ lint: job('lint'), test: job('t', 3) });
    const key = jobInstanceKey('test', expandJobInstances(c, {})[1].matrixKey);
    expect(describeReusedJobs(new Set([lint, key]), c)).toEqual(['lint', 'test (1 of 3)']);
  });
});

describe('branchDiffId', () => {
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  const lines = (over: Record<number, string> = {}): string =>
    Array.from({ length: 40 }, (_, i) => `${over[i] ?? `line ${i}`}\n`).join('');
  const commit = (content: string | Buffer): string => {
    writeFileSync(path.join(dir, 'f'), content);
    git('add', '-A');
    git('commit', '-qm', 'c');
    return git('rev-parse', 'HEAD');
  };
  const id = (baseSha: string, headSha: string) =>
    branchDiffId({ worktreePath: dir, baseSha, headSha });

  beforeEach(() => git('init', '-q'));

  it('is the same when the base changed elsewhere in the file, even moving the lines', async () => {
    const b1 = commit(lines());
    const h1 = commit(lines({ 30: 'mine' }));
    const b2 = commit(lines({ 2: 'theirs\nand more' }));
    const h2 = commit(lines({ 2: 'theirs\nand more', 30: 'mine' }));
    expect(await id(b2, h2)).toBe(await id(b1, h1));
  });

  it('differs when the change, its indentation or its surroundings differ', async () => {
    const b1 = commit(lines());
    const h1 = commit(lines({ 30: 'mine' }));
    const h2 = commit(lines({ 30: '  mine' }));
    const b2 = commit(lines({ 29: 'theirs' }));
    const h3 = commit(lines({ 29: 'theirs', 30: 'mine' }));
    const ids = [await id(b1, h1), await id(b1, h2), await id(b2, h3)];
    expect(new Set(ids).size).toBe(3);
  });

  it('lists both paths of a rename, so a file taken from a job counts for it', async () => {
    const b = commit(lines());
    git('mv', 'f', 'g');
    git('commit', '-qm', 'move');
    const head = git('rev-parse', 'HEAD');
    expect(await branchChangedPaths({ worktreePath: dir, baseSha: b, headSha: head })).toEqual([
      'f',
      'g',
    ]);
  });

  it('sees binary content, and is null when git cannot answer', async () => {
    const b = commit(Buffer.from([0, 1, 2]));
    const h1 = commit(Buffer.from([0, 9, 9]));
    const h2 = commit(Buffer.from([0, 8, 8]));
    expect(await id(b, h1)).not.toBe(await id(b, h2));
    expect(await id(b, 'missing')).toBeNull();
  });
});
