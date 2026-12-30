import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { branchChangedPaths } from './base-drift.js';
import {
  additivePathsOf,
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

  it('lets a YAML or JSON registry merge additively, with or without jobs', () => {
    const parse = (entry: string) =>
      parseBaseDriftRules(`version: 1\nregistries: [{ ${entry} }]\n`);
    const alone = parse('path: a.yaml, merge: additive');
    expect(alone.ok && additivePathsOf(alone.rules)).toEqual(['a.yaml']);
    const plain = parse('path: a.yaml, jobs: [lint]');
    expect(plain.ok && additivePathsOf(plain.rules)).toEqual([]);
    const source = parse('path: a.ts, merge: additive');
    expect(!source.ok && source.error).toContain('registries.0.merge');
  });

  it('accepts a file that still lists job inputs', () => {
    expect(parseBaseDriftRules('version: 1\njobs: [{ job: test, inputs: [a/**] }]')).toEqual({
      ok: true,
      rules: { version: 1, registries: [], cleanMergeJobs: [] },
    });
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

describe('clean_merge_jobs', () => {
  it('is empty unless declared, and rejects anything but job names', () => {
    const none = parseBaseDriftRules('version: 1\n');
    expect(none).toMatchObject({ ok: true, rules: { cleanMergeJobs: [] } });
    const some = parseBaseDriftRules('version: 1\nclean_merge_jobs: [lists, lists, types]\n');
    expect(some).toMatchObject({ ok: true, rules: { cleanMergeJobs: ['lists', 'types'] } });
    expect(parseBaseDriftRules('version: 1\nclean_merge_jobs: lists\n').ok).toBe(false);
  });
});

describe('branchChangedPaths', () => {
  it('lists both paths of a rename', async () => {
    const git = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
    git('init', '-q');
    writeFileSync(path.join(dir, 'f'), 'one\ntwo\nthree\n');
    git('add', '-A');
    git('commit', '-qm', 'c');
    const baseSha = git('rev-parse', 'HEAD');
    git('mv', 'f', 'g');
    git('commit', '-qm', 'move');
    const headSha = git('rev-parse', 'HEAD');
    expect(await branchChangedPaths({ worktreePath: dir, baseSha, headSha })).toEqual(['f', 'g']);
  });
});
