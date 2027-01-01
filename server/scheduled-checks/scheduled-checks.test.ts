/**
 * Scheduled checks against a real hosted repo, test database and log store. Only
 * the runner is a stub.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable } from 'stream';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript, run without a build step
import { failedTestMark } from '../../scripts/future-clock/check.mjs';
import { runJobPhase } from '../finalize/job-runner.js';
import type { RunnerBackend } from '../finalize/runner-backend.js';
import type { SpawnStepFn, SpawnedStep } from '../finalize/step-runner.js';
import type { FinalizeRunRow, Project } from '../types.js';
import { SCHEDULED_CHECKS_PATH, parseScheduledChecks } from './config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** A Sunday, just after the check's time. */
const NOW = Date.parse('2026-06-07T08:05:00Z');

const FILE = `
version: 1
checks:
  expiry:
    title: Tests that expire
    schedule: '0 8 * * 0'
    help: Use a fixed clock.
    jobs:
      unit:
        runs-on: ubuntu-24.04
        steps:
          - name: run it
            run: ./check.sh
`;

let db: typeof import('../db.js');
let scheduler: typeof import('./scheduler.js');
let createHostedRepo: typeof import('../git-host/repo-store.js').createHostedRepo;

beforeAll(async () => {
  db = await import('../db.js');
  (await import('../orgs.js')).initOrgsDb();
  db.initDb((await import('../config.js')).default.dataDir);
  scheduler = await import('./scheduler.js');
  ({ createHostedRepo } = await import('../git-host/repo-store.js'));
});
beforeEach(() => scheduler.__resetScheduledChecks());

async function hostedProject(file: string | null = FILE): Promise<Project> {
  const id = `sched-${randomUUID().slice(0, 8)}`;
  const work = path.join(os.tmpdir(), id);
  mkdirSync(path.join(work, '.agent-hub'), { recursive: true });
  writeFileSync(path.join(work, 'a.txt'), 'a');
  if (file !== null) writeFileSync(path.join(work, SCHEDULED_CHECKS_PATH), file);
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: work });
  git('init', '-q', '--initial-branch=main');
  git('add', '-A');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first');
  await createHostedRepo({ id, cwd: work, repoUrl: null }, {});
  return { id, name: id, cwd: '', ahw: '', gitHost: 'agenthub' } as Project;
}

type Outcome =
  | {
      tests?: string[];
      log?: string;
      infra?: boolean;
      /** Output in pieces of this length. */ cut?: number;
    }
  | 'passes';

/** A runner whose steps print what `outcome` says, in chunks as the fleet sends them. */
function runner(outcome: Outcome, during: () => void): RunnerBackend {
  const out =
    outcome === 'passes'
      ? 'fine\n'
      : [
          ...(outcome.tests ?? []).map((test) =>
            failedTestMark({ file: 'server/a.test.ts', test, detail: '60 days ahead: no' }),
          ),
          ...(outcome.log ? [outcome.log] : []),
        ]
          .map((line) => `${line}\n`)
          .join('');
  const size = (outcome !== 'passes' && outcome.cut) || out.length;
  const chunks = Array.from({ length: Math.ceil(out.length / size) }, (_, i) =>
    out.slice(i * size, (i + 1) * size),
  );
  const spawnStep = (() => {
    during();
    const stdout = Readable.from(chunks);
    const child: SpawnedStep = {
      stdout,
      stderr: null,
      on(event: string, listener: (arg: never) => void) {
        if (event === 'close') {
          stdout.on('end', () =>
            (listener as (code: number) => void)(outcome === 'passes' ? 0 : 1),
          );
        }
        return child;
      },
      kill: () => true,
    };
    return child;
  }) as unknown as SpawnStepFn;
  const acquire = async () => {
    if (outcome !== 'passes' && outcome.infra) throw new Error('no runner');
    return { spawnStep, release: async () => {} };
  };
  return { kind: 'fake', acquire } as unknown as RunnerBackend;
}

/** Runs one pass of the scheduler in which every started run ends as `outcome` says. */
async function pass(
  project: Project,
  outcome: Outcome,
  now = NOW,
  during: () => void = () => {},
): Promise<number> {
  let runs = 0;
  await scheduler.runDueScheduledChecks({
    broadcast: () => {},
    getProjects: () => [project],
    now: () => now,
    runJobPhase: (deps, opts) => {
      runs += 1;
      return runJobPhase({ ...deps, runnerBackend: runner(outcome, during) }, opts);
    },
    mergeSecrets: () => {},
  });
  return runs;
}

interface Card {
  id: string;
  title: string;
  description: string;
}
const cards = (project: Project): Card[] =>
  db
    .getDb()
    .prepare(
      `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
        WHERE b.project_id = ? ORDER BY c.rowid`,
    )
    .all(project.id) as Card[];
const comments = (card: Card): string[] =>
  db
    .getDb()
    .prepare('SELECT content FROM kanban_card_comments WHERE card_id = ? ORDER BY rowid')
    .pluck()
    .all(card.id) as string[];
const moveTo = (card: Card, column: string): void => {
  db.getDb()
    .prepare(
      `UPDATE kanban_cards SET column_id = (SELECT id FROM kanban_columns
         WHERE board_id = kanban_cards.board_id AND name = ?) WHERE id = ?`,
    )
    .run(column, card.id);
};

describe('the card of a failed check', () => {
  it('names the tests, and a repeated failure updates it instead of filing another', async () => {
    const project = await hostedProject();
    expect(await pass(project, { tests: ['keeps state'] })).toBe(1);
    const [card, ...others] = cards(project);
    expect(others).toEqual([]);
    expect(card!.title).toBe('Scheduled check failed: Tests that expire');
    expect(card!.description).toContain('Use a fixed clock.');
    expect(card!.description).toContain(
      '- `server/a.test.ts` > `keeps state`: `60 days ahead: no`',
    );

    await pass(project, { tests: ['keeps state', 'token is valid'] }, NOW + WEEK_MS);
    await pass(project, { tests: ['token is valid'] }, NOW + 2 * WEEK_MS);
    expect(cards(project).map((c) => c.id)).toEqual([card!.id]);
    const said = comments(card!);
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/^Failed again/);
    expect(said[0]).toContain('token is valid');
    expect(said[1]).not.toContain('keeps state');
  });

  it('names every test however the runner cuts its output', async () => {
    const tests = Array.from({ length: 60 }, (_, i) => `test ${i} keeps “état”`);
    for (const cut of [1, 7, 100]) {
      const project = await hostedProject();
      await pass(project, { tests, cut, log: '·'.repeat(6000) });
      const { description } = cards(project)[0]!;
      expect(description).toContain('Failed tests (60)');
      for (const test of tests) expect(description).toContain(`\`${test}\``);
    }
  }, 60_000);

  it('is filed anew only after the earlier one is done', async () => {
    const project = await hostedProject();
    await pass(project, { tests: ['a'] });
    moveTo(cards(project)[0]!, 'Done');
    await pass(project, { tests: ['b'] }, NOW + WEEK_MS);
    expect(cards(project)).toHaveLength(2);
    expect(cards(project)[1]!.description).toContain('`b`');
  });

  it('hears once that the check passes again', async () => {
    const project = await hostedProject();
    await pass(project, { tests: ['a'] });
    await pass(project, 'passes', NOW + WEEK_MS);
    await pass(project, 'passes', NOW + 2 * WEEK_MS);
    expect(comments(cards(project)[0]!)).toEqual([expect.stringMatching(/^Passes now/)]);
  });

  it('stays in its organization when another becomes active while the check runs', async () => {
    const project = await hostedProject();
    await pass(project, { tests: ['a'] });
    const home = (await import('../config.js')).default.dataDir;
    const other = mkdtempSync(path.join(os.tmpdir(), 'other-org-'));
    try {
      await pass(project, { tests: ['b'] }, NOW + WEEK_MS, () => void db.initDb(other));
      expect(db.getDb().name).toContain(other);
      expect(cards(project)).toEqual([]);
    } finally {
      db.initDb(home);
    }
    expect(cards(project)).toHaveLength(1);
    expect(comments(cards(project)[0]!)).toEqual([expect.stringContaining('`b`')]);
  });

  it('shows the log of a step that named no test', async () => {
    const project = await hostedProject();
    await pass(project, { log: 'could not build clock-shift.c' });
    expect(cards(project)[0]!.description).toContain('could not build clock-shift.c');
  });
});

describe('when a check runs', () => {
  it('once per due time, also after a restart, and not before', async () => {
    const project = await hostedProject();
    expect(await pass(project, 'passes', NOW - 10 * 60_000)).toBe(0);
    expect(await pass(project, { tests: ['a'] })).toBe(1);
    expect(await pass(project, { tests: ['a'] }, NOW + 600_000)).toBe(0);
    scheduler.__resetScheduledChecks();
    expect(await pass(project, { tests: ['a'] }, NOW + 1_200_000)).toBe(0);
    expect(cards(project)).toHaveLength(1);
    expect(comments(cards(project)[0]!)).toEqual([]);
  });

  it('tries again after a run that gave no result, and says so after the third', async () => {
    const project = await hostedProject();
    for (const expected of [1, 1]) {
      expect(await pass(project, { infra: true })).toBe(expected);
      expect(cards(project)).toEqual([]);
    }
    expect(await pass(project, { infra: true })).toBe(1);
    expect(cards(project)[0]!.description).toContain('infra_error');
    expect(await pass(project, { infra: true })).toBe(0);
  });

  it('records its run as scheduled, apart from the branch', async () => {
    const project = await hostedProject();
    await pass(project, 'passes');
    const run = db
      .getDb()
      .prepare('SELECT * FROM finalize_runs WHERE project_id = ?')
      .get(project.id) as FinalizeRunRow;
    expect(run).toMatchObject({
      trigger_source: 'scheduled',
      branch: 'scheduled/expiry',
      status: 'succeeded',
    });
    const { listFinalizeRunsForSha, getLatestFinalizeRunForSha } = db.getStmts();
    const ofCommit = [project.id, run.head_sha, run.head_sha];
    expect(listFinalizeRunsForSha.all(...ofCommit)).toEqual([]);
    expect(getLatestFinalizeRunForSha.get(...ofCommit)).toBeUndefined();
  });

  it('does nothing for a repo without the file or hosted elsewhere', async () => {
    expect(await pass(await hostedProject(null), 'passes')).toBe(0);
    const elsewhere = { ...(await hostedProject()), gitHost: undefined } as Project;
    expect(await pass(elsewhere, 'passes')).toBe(0);
  });
});

describe('scheduled-checks.yaml', () => {
  it('says what is wrong with a file', () => {
    expect(() => parseScheduledChecks(FILE.replace('0 8 * * 0', 'sundays'))).toThrow(/cron/);
    expect(() => parseScheduledChecks(FILE.replace('steps:', 'stepz:'))).toThrow(/checks\.expiry/);
    expect(() => parseScheduledChecks(FILE.replace('help:', 'hlep:'))).toThrow(/hlep/);
  });

  it('of this repo runs every unit suite under the later clocks', () => {
    const checks = parseScheduledChecks(
      readFileSync(path.join(REPO_ROOT, SCHEDULED_CHECKS_PATH), 'utf8'),
    );
    const clock = checks.find((c) => c.id === 'future-clock')!;
    const suites = (yaml: string): string[] => [
      ...new Set([...yaml.matchAll(/suite: ([a-z-]+)/g)].map((m) => m[1]!)),
    ];
    const ci = readFileSync(path.join(REPO_ROOT, '.agent-hub/ci.yaml'), 'utf8');
    const scheduled = JSON.stringify(clock.config.jobs);
    for (const suite of suites(ci)) expect(scheduled).toContain(`"suite":"${suite}"`);
  });
});
