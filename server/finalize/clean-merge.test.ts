/** Which jobs a clean base movement asks for, and which landed change a failure names. Real git. */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinalizeRunRow } from '../types.js';
import { inspectBaseDrift } from './base-drift.js';
import {
  CLEAN_MERGE_LIMIT_HOLDS_MS,
  MAX_CLEAN_MERGE_ROUNDS,
  cleanMergeJobsDueAtPush,
  planCleanMergeJobs,
  resultsToContinueFrom,
  splitInstances,
} from './clean-merge.js';
import { parseCiConfig } from './ci-config.js';
import { composeCleanMergeClash, findLandedChanges } from './landed-changes.js';

const ciYaml = (test: string, extra = ''): string => `version: 2
on: [finalize]
jobs:
  test:
    runs-on: ubuntu-24.04
    steps: [{ run: ${test} }]
  lists:
    runs-on: ubuntu-24.04
    steps: [{ run: npm run lists }]
${extra}`;
const RULES = 'version: 1\nclean_merge_jobs: [lists]\n';

let root: string;
let work: string;
let baseSha: string;
let headSha: string;
const warn = vi.fn();

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();

function commit(dir: string, files: Record<string, string>, subject = 'change'): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', subject);
  return git(dir, 'rev-parse', 'HEAD');
}

function mainGains(files: Record<string, string>, subject?: string): string {
  const seed = path.join(root, 'seed');
  const sha = commit(seed, files, subject);
  git(path.join(root, 'origin.git'), 'fetch', '-q', seed, 'HEAD:main');
  return sha;
}

/** A session's depth-1 clone of main with one commit on top. */
function branch(files: Record<string, string>): void {
  git(root, 'clone', '-q', '--depth', '1', `file://${root}/origin.git`, 'work');
  work = path.join(root, 'work');
  baseSha = git(work, 'rev-parse', 'HEAD');
  headSha = commit(work, files);
}

const drift = () =>
  inspectBaseDrift({
    ...{ worktreePath: work, baseBranch: 'main', validatedBaseSha: baseSha, headSha },
    hazardPaths: ['**/migrations/**'],
  });

beforeEach(() => {
  warn.mockReset();
  root = mkdtempSync(path.join(os.tmpdir(), 'clean-merge-'));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'seed');
  mainGains({
    '.agent-hub/ci.yaml': ciYaml('npm test'),
    '.agent-hub/base-drift.yaml': RULES,
    'jobs.txt': 'first-job\n',
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('planCleanMergeJobs', () => {
  const plan = async () => {
    const parsed = parseCiConfig(ciYaml('npm test'));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const { config } = parsed;
    return planCleanMergeJobs({ worktreePath: work, drift: await drift(), config, onWarn: warn });
  };

  it('names the declared jobs once main gained something that merges cleanly', async () => {
    branch({ 'a.ts': 'a\n' });
    expect(await plan()).toBeNull();
    mainGains({ 'b.ts': 'b\n' });
    expect(await plan()).toEqual(['lists']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a real conflict to the base-drift gate', async () => {
    branch({ 'jobs.txt': 'mine\n' });
    mainGains({ 'jobs.txt': 'theirs\n' });
    expect(await plan()).toBeNull();
  });

  it.each([
    ['nothing is declared', { '.agent-hub/base-drift.yaml': 'version: 1\n' }],
    [
      'only unknown jobs are',
      { '.agent-hub/base-drift.yaml': 'version: 1\nclean_merge_jobs: [x]\n' },
    ],
  ])('has nothing to run when %s', async (_name, files) => {
    branch(files);
    mainGains({ 'b.ts': 'b\n' });
    expect(await plan()).toBeNull();
  });

  it.each([
    ['main changed another job', { 'a.ts': 'a\n' }],
    ['both sides changed the CI config', { '.agent-hub/ci.yaml': `# mine\n${ciYaml('npm test')}` }],
  ])('still names them when %s', async (_name, files) => {
    branch(files);
    const extra = '  extra:\n    runs-on: ubuntu-24.04\n    steps: [{ run: extra }]\n';
    mainGains({ '.agent-hub/ci.yaml': ciYaml('npm test', extra) });
    expect(await plan()).toEqual(['lists']);
  });
});

describe('splitInstances', () => {
  it('picks a job with everything it needs, and leaves the rest', () => {
    const job = (id: string, more = '') =>
      `  ${id}:\n    runs-on: ubuntu-24.04\n${more}    steps: [{ run: ${id} }]\n`;
    const parsed = parseCiConfig(
      'version: 2\non: [finalize]\njobs:\n' +
        job('warm', '    warmup: true\n') +
        job('build') +
        job('lists', '    needs: [build]\n') +
        job('test', '    needs: [build]\n'),
    );
    if (!parsed.ok) throw new Error(parsed.error.message);
    const ids = (keys: Set<string>) => [...keys].map((key) => key.split('\u0000')[0]);
    const split = splitInstances(parsed.config, (id) => id === 'lists');
    expect(ids(split.picked)).toEqual(['warm', 'build', 'lists']);
    expect(ids(split.others)).toEqual(['test']);
    expect(splitInstances(parsed.config, () => false).picked.size).toBe(0);
  });
});

describe('cleanMergeJobsDueAtPush', () => {
  const READY_AT = 1_700_000_000_000;
  const row = (over: Partial<FinalizeRunRow> = {}) =>
    ({
      ...{ id: 'r', status: 'ready_to_push', mode: 'full', reviewer_verdict: 'approved' },
      ...{ validated_head_sha: headSha, validated_base_sha: baseSha, ended_at: READY_AT },
      ...over,
    }) as FinalizeRunRow;
  const due = async (waitedMs: number, over: Partial<FinalizeRunRow> = {}) =>
    cleanMergeJobsDueAtPush({
      ...{ run: row(over), worktreePath: work, drift: await drift(), now: READY_AT + waitedMs },
      // As a server-stored config: nothing is read from the worktree.
      loadConfig: async () => parseCiConfig(ciYaml('npm test')),
    });

  it('holds a push as soon as main moved, however recent the run is', async () => {
    branch({ 'a.ts': 'a\n' });
    expect(await due(0)).toBeNull();
    mainGains({ 'b.ts': 'b\n' });
    expect(await due(0)).toEqual(['lists']);
    expect(await due(0, { clean_merge_rounds: MAX_CLEAN_MERGE_ROUNDS - 1 })).toEqual(['lists']);
  });

  it('lets a run go that just used up its rounds, but not one that then waited', async () => {
    branch({ 'a.ts': 'a\n' });
    mainGains({ 'b.ts': 'b\n' });
    const spent = { clean_merge_rounds: MAX_CLEAN_MERGE_ROUNDS };
    expect(await due(CLEAN_MERGE_LIMIT_HOLDS_MS - 1, spent)).toBeNull();
    expect(await due(CLEAN_MERGE_LIMIT_HOLDS_MS, spent)).toEqual(['lists']);
  });

  it('holds a run whose results cannot carry over too', async () => {
    branch({ 'a.ts': 'a\n' });
    mainGains({ 'b.ts': 'b\n' });
    expect(await due(0, { mode: 'checks' })).toEqual(['lists']);
    expect(await due(0, { flake_recovered_jobs: 'unreadable' })).toEqual(['lists']);
  });

  it('goes on counting in the run that follows, until the streak is over', async () => {
    branch({ 'a.ts': 'a\n' });
    const next = (waitedMs: number, over: Partial<FinalizeRunRow> = {}) =>
      resultsToContinueFrom(row(over), headSha, READY_AT + waitedMs);
    expect(next(0)).toMatchObject({ runId: 'r', round: 1, flakeGate: null });
    expect(next(0, { clean_merge_rounds: 1 })?.round).toBe(2);
    expect(next(CLEAN_MERGE_LIMIT_HOLDS_MS, { clean_merge_rounds: 2 })?.round).toBe(1);
    expect(next(0, { flake_recovered_jobs: 'unreadable' })?.flakeGate?.status).toBe('blocked');
    expect(next(0, { status: 'infra_error' })?.runId).toBe('r');
    expect(next(0, { mode: 'review' })).toBeNull();
    expect(next(0, { validated_head_sha: 'other' })).toBeNull();
  });
});

describe('findLandedChanges', () => {
  const find = (failureOutput: string) =>
    findLandedChanges({
      ...{ worktreePath: work, baseBranch: 'main', fromSha: baseSha, failureOutput },
      toSha: git(work, 'rev-parse', 'FETCH_HEAD'),
    });

  it('names the change whose new entry the failure prints', async () => {
    branch({ 'a.ts': 'a\n' });
    mainGains({ 'jobs.txt': 'first-job\nsecond-job\n' }, 'Add second-job');
    mainGains({ 'docs.md': 'about first-job\n' }, 'Write docs');
    await drift();
    // first-job was there before, so mentioning it says nothing.
    const landed = await find('AssertionError: second-job is not classified (first-job is)');
    expect(landed!.changes.map((c) => [c.subject, c.mentioned])).toEqual([
      ['Write docs', []],
      ['Add second-job', ['second-job']],
    ]);
    const message = composeCleanMergeClash(landed!);
    expect(message).toContain('"Add second-job"');
    expect(message).not.toContain('Write docs');
  });

  it('lists every landed change when the output names none', async () => {
    branch({ 'a.ts': 'a\n' });
    mainGains({ 'b.ts': 'b\n' }, 'One');
    mainGains({ 'c.ts': 'c\n' }, 'Two');
    await drift();
    const message = composeCleanMergeClash((await find('exit 1'))!);
    expect(message).toContain('clashes with one of these');
    expect(message).toContain('"One"');
    expect(message).toContain('"Two"');
  });

  it('is certain when only one change landed', async () => {
    branch({ 'a.ts': 'a\n' });
    mainGains({ 'b.ts': 'b\n' }, 'One');
    await drift();
    expect(composeCleanMergeClash((await find('exit 1'))!)).toContain(
      'It clashes with this newly landed change:\n- "One"',
    );
  });
});
