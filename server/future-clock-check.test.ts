/** The check that runs the tests under a later clock: scripts/future-clock/check.mjs. */
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JavaScript, run without a build step
import * as check from '../scripts/future-clock/check.mjs';
// @ts-expect-error plain JavaScript, run without a build step
import * as clock from '../scripts/future-clock/clock.mjs';

const SERVER = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(SERVER, '../scripts/future-clock/fixtures/sample');
const canShift =
  process.platform === 'linux' && spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0;

interface Failure {
  file: string;
  test: string;
  message: string;
  clocks?: string[];
}
/** The results of a run in which these fail and `passed` pass. */
const failures = (
  tests: string[],
  passed: string[] = [],
): { failed: Map<string, Failure>; passed: Set<string> } => ({
  passed: new Set(passed.map((test) => `a.test.ts > ${test}`)),
  failed: new Map(
    tests.map((test) => [`a.test.ts > ${test}`, { file: 'a.test.ts', test, message: 'x' }]),
  ),
});

describe('clocks', () => {
  const at = (name: string, now: string): string => {
    const ms = Date.parse(now);
    return new Date(ms + clock.shiftSeconds(name, ms) * 1000).toISOString();
  };

  it('moves 60 days, 13 months and to the start of next year', () => {
    expect(at('60 days ahead', '2030-01-10T08:00:00.000Z')).toBe('2030-03-11T08:00:00.000Z');
    expect(at('13 months ahead', '2030-01-10T08:00:00.000Z')).toBe('2031-02-10T08:00:00.000Z');
    expect(at('start of next year', '2030-01-10T08:00:00.000Z')).toBe('2031-01-01T00:00:30.000Z');
  });

  it('does not run over the end of a shorter month', () => {
    expect(at('13 months ahead', '2030-01-31T08:00:00.000Z')).toBe('2031-02-28T08:00:00.000Z');
  });
});

describe('what counts as a clock failure', () => {
  it('leaves out flaky tests and tests that fail today, and merges the clocks', () => {
    const calls: Array<[string | null, string[] | null]> = [];
    let flaky = true;
    const found = check.findClockFailures(
      ['later', 'much later'],
      (name: string | null, files: string[] | null) => {
        calls.push([name, files]);
        if (name === null) return failures(['broken'], ['expires', 'flaky']);
        const first = flaky;
        flaky = false;
        return first ? failures(['expires', 'broken', 'flaky']) : failures(['expires', 'broken']);
      },
    );
    expect(found).toEqual([
      { file: 'a.test.ts', test: 'expires', message: 'x', clocks: ['later', 'much later'] },
    ]);
    expect(calls.slice(0, 3)).toEqual([
      ['later', null],
      ['later', ['a.test.ts']],
      [null, ['a.test.ts']],
    ]);
  });

  it('runs the suite once per clock when nothing fails', () => {
    const run = vi.fn(() => failures([]));
    expect(check.findClockFailures(['a', 'b'], run)).toEqual([]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  const report = (status: string, ...tests: Array<[string, string]>) => ({
    testResults: [
      {
        name: '/r/a.test.ts',
        status,
        message: 'boom',
        assertionResults: tests.map(([fullName, s]) => ({ fullName, status: s })),
      },
    ],
  });
  const found = (later: object, today: object): string[] =>
    check
      .findClockFailures(['later'], (name: string | null) =>
        check.testResults(name === null ? today : later, '/r'),
      )
      .map((f: Failure) => `${f.file} > ${f.test}`);

  it('counts a test only when it ran and passed today', () => {
    const later = report('failed', ['expires', 'failed']);
    expect(found(later, report('passed', ['expires', 'passed']))).toEqual(['a.test.ts > expires']);
    expect(found(later, report('failed'))).toEqual([]);
    expect(found(later, report('passed', ['expires', 'skipped']))).toEqual([]);
    expect(found(later, report('passed', ['other', 'passed']))).toEqual([]);
    expect(found(later, report('failed', ['expires', 'passed'], ['expires', 'failed']))).toEqual(
      [],
    );
  });

  it('counts a file that does not load later only when it loads and passes today', () => {
    const later = report('failed');
    expect(found(later, report('passed', ['a', 'passed']))).toEqual(['a.test.ts > ']);
    expect(found(later, report('failed'))).toEqual([]);
    expect(found(later, report('passed', ['a', 'skipped']))).toEqual([]);
  });

  it('names a file that did not load', () => {
    const report = {
      testResults: [
        {
          name: '/r/server/a.test.ts',
          status: 'failed',
          message: 'boom\nat x',
          assertionResults: [],
        },
      ],
    };
    expect([...check.testResults(report, '/r').failed.values()]).toEqual([
      { file: 'server/a.test.ts', test: '', message: 'boom' },
    ]);
  });
});

// Needs a C compiler, which the Finalize runner image has.
describe.skipIf(!canShift)('with the clock moved', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('moves JavaScript, SQLite and file times', () => {
    expect(() =>
      clock.assertClockMoves(clock.buildClockLibrary(), path.join(SERVER, 'package.json')),
    ).not.toThrow();
  });

  it('moves for a child that is started with an environment of its own', () => {
    const child = `require('child_process').execFileSync(process.execPath, ['-p', 'Date.now()'], { env: {} })`;
    const day = 24 * 60 * 60;
    const run = spawnSync(process.execPath, ['-p', `String(${child})`], {
      encoding: 'utf8',
      env: clock.shiftedEnv(process.env, clock.buildClockLibrary(), day),
    });
    expect(Math.abs(Number(run.stdout) - Date.now() - day * 1000)).toBeLessThan(60_000);
  });

  it('reports the sample test that expires and not the one that keeps working', () => {
    vi.stubEnv('FUTURE_CLOCK_WRITTEN_AT', String(Date.now()));
    vi.stubEnv('FUTURE_CLOCK_BROKEN', '1');
    vi.stubEnv('FUTURE_CLOCK_SQLITE_FROM', path.join(SERVER, 'package.json'));
    const run = check.vitestRunner(SAMPLE, [], clock.buildClockLibrary());
    const found: Failure[] = check.findClockFailures(['60 days ahead'], run);
    expect(found.map((f) => f.test)).toEqual([
      'expires: a date fixed 30 days after the day it was written',
      'expires in SQLite too',
    ]);
  }, 60_000);
});
