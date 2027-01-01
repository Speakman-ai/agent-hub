#!/usr/bin/env node
/**
 * Runs a package's unit tests with the clock moved forward and names the tests
 * that fail only then.
 *
 *   node scripts/future-clock/check.mjs server [--shard=1/6] [test files]
 *
 * A test counts when it fails under the moved clock twice and passes today, so
 * flaky tests and tests that are broken anyway are left out (they are printed).
 * Each one is also printed as a `::failed-test::` line, which the Hub puts on the
 * card of a scheduled check (server/scheduled-checks/).
 *
 * Exit 1: such tests exist. Exit 2: the check could not do its work.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLOCKS, assertClockMoves, buildClockLibrary, shiftSeconds, shiftedEnv } from './clock.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Packages without vitest of their own run the one of the repo root. */
const SUITES = [
  'server',
  'client',
  'mobile',
  'shared',
  'electron',
  'chrome-extension',
  'eslint-rules',
];
const MESSAGE_CHARS = 300;

/**
 * The failed tests of a vitest JSON report by `file > test`, and the keys of those that
 * ran and passed. A file that did not load is one failed entry under its path; its path
 * passes once it loads and a test in it passes. Skipped tests are in neither.
 */
export function testResults(report, root = ROOT) {
  const failed = new Map();
  const passed = new Set();
  for (const file of report.testResults) {
    const path = relative(root, file.name);
    const tests = file.assertionResults.filter((t) => t.status === 'failed');
    for (const t of tests) {
      failed.set(`${path} > ${t.fullName}`, {
        file: path,
        test: t.fullName,
        message: firstLine(t.failureMessages?.[0]),
      });
    }
    const loaded = tests.length > 0 || file.status !== 'failed';
    if (!loaded) failed.set(path, { file: path, test: '', message: firstLine(file.message) });
    for (const t of file.assertionResults.filter((t) => t.status === 'passed')) {
      passed.add(`${path} > ${t.fullName}`);
      if (loaded) passed.add(path);
    }
  }
  // Two tests can have the same name.
  for (const key of failed.keys()) passed.delete(key);
  return { failed, passed };
}

const firstLine = (text) => (text ?? '').split('\n')[0].slice(0, MESSAGE_CHARS);

/**
 * `run(clock, files)` runs the suite under a clock (null is today) and returns its
 * {@link testResults}; no files means all of them. A test that did not run today, for
 * example because its file does not load, says nothing about the clock.
 */
export function findClockFailures(clocks, run, log = () => {}) {
  const found = new Map();
  for (const clock of clocks) {
    const first = run(clock, null).failed;
    log(`${clock}: ${first.size} failed`);
    if (first.size === 0) continue;
    const files = [...new Set([...first.values()].map((t) => t.file))];
    const again = run(clock, files).failed;
    const today = run(null, files).passed;
    for (const [key, test] of first) {
      if (!again.has(key)) log(`  flaky, left out: ${key}`);
      else if (!today.has(key)) log(`  does not pass today, left out: ${key}`);
      else if (found.has(key)) found.get(key).clocks.push(clock);
      else found.set(key, { ...test, clocks: [clock] });
    }
  }
  return [...found.values()];
}

/** The `run` of {@link findClockFailures} for the tests in `cwd`. Throws when vitest itself fails. */
export function vitestRunner(cwd, extraArgs, library) {
  const own = join(cwd, 'node_modules/vitest/vitest.mjs');
  const vitest = existsSync(own) ? own : join(ROOT, 'node_modules/vitest/vitest.mjs');
  const runOnce = (clock, files) => {
    const dir = mkdtempSync(join(tmpdir(), 'future-clock-'));
    const out = join(dir, 'report.json');
    const seconds = clock === null ? 0 : shiftSeconds(clock);
    const args = files ? files.map((f) => relative(cwd, join(ROOT, f))) : extraArgs;
    const run = spawnSync(
      process.execPath,
      [
        vitest,
        'run',
        ...args,
        '--silent',
        '--reporter=dot',
        '--reporter=json',
        `--outputFile.json=${out}`,
      ],
      {
        cwd,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: clock === null ? process.env : shiftedEnv(process.env, library, seconds),
      },
    );
    if (!existsSync(out)) throw new Error(`vitest wrote no report (exit ${run.status})`);
    const results = testResults(JSON.parse(readFileSync(out, 'utf8')));
    rmSync(dir, { recursive: true, force: true });
    return run.status !== 0 && results.failed.size === 0 ? null : results;
  };
  // An error outside any test ends vitest without naming one. Once can be a race.
  return (clock, files) => {
    const results = runOnce(clock, files) ?? runOnce(clock, files);
    if (results) return results;
    throw new Error(`vitest failed twice under "${clock ?? 'today'}" without naming a failed test`);
  };
}

/** In ASCII: a runner can cut its output inside a longer character, which damages it. */
export const failedTestMark = (failure) =>
  `::failed-test::${JSON.stringify(failure).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )}`;

function main(argv) {
  const [suite, ...rest] = argv;
  if (!SUITES.includes(suite)) throw new Error(`Name a suite: ${SUITES.join(', ')}`);
  const library = buildClockLibrary();
  assertClockMoves(
    library,
    join(ROOT, existsSync(join(ROOT, 'server/node_modules')) ? 'server/' : '', 'package.json'),
  );
  const found = findClockFailures(
    Object.keys(CLOCKS),
    vitestRunner(join(ROOT, suite), rest, library),
    (line) => console.log(`[future-clock] ${line}`),
  );
  for (const { file, test, clocks, message } of found) {
    const detail = `${clocks.join(', ')}: ${message}`;
    console.log(failedTestMark({ file, test, detail }));
  }
  console.log(`[future-clock] ${suite}: ${found.length} test(s) fail only with the clock ahead`);
  return found.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`[future-clock] ${err.message}`);
    process.exitCode = 2;
  }
}
