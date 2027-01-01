/** The clocks the check runs the tests under, and how a process gets one. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), 'clock-shift.c');
const DAY_MS = 24 * 60 * 60 * 1000;

export const CLOCKS = {
  '60 days ahead': (now) => now + 60 * DAY_MS,
  '13 months ahead': (now) => {
    const then = new Date(now);
    const day = then.getUTCDate();
    then.setUTCDate(1);
    then.setUTCMonth(then.getUTCMonth() + 13);
    const lastDay = new Date(
      Date.UTC(then.getUTCFullYear(), then.getUTCMonth() + 1, 0),
    ).getUTCDate();
    then.setUTCDate(Math.min(day, lastDay));
    return then.getTime();
  },
  // Just after midnight, when "an hour ago" and "yesterday" are in another year.
  'start of next year': (now) => Date.UTC(new Date(now).getUTCFullYear() + 1, 0, 1, 0, 0, 30),
};

/** Seconds from `now` to the named clock. */
export function shiftSeconds(name, now = Date.now()) {
  return Math.round((CLOCKS[name](now) - now) / 1000);
}

/** Compiles the preload library and returns its path. Linux with a C compiler only. */
export function buildClockLibrary() {
  if (process.platform !== 'linux') {
    throw new Error('The future clock check needs Linux: it preloads a C library.');
  }
  const library = join(mkdtempSync(join(tmpdir(), 'clock-shift-')), 'clock-shift.so');
  const built = spawnSync('cc', ['-shared', '-fPIC', '-O2', '-o', library, SOURCE, '-ldl'], {
    encoding: 'utf8',
  });
  if (built.status !== 0) {
    throw new Error(`Could not build clock-shift.c: ${built.error?.message ?? built.stderr}`);
  }
  return library;
}

/** `env` with the clock `seconds` ahead of this process, which can be ahead itself. */
export function shiftedEnv(env, library, seconds) {
  const shift = seconds + Number(env.CLOCK_SHIFT_SECONDS ?? 0);
  return { ...env, LD_PRELOAD: library, CLOCK_SHIFT_SECONDS: String(shift) };
}

/** Throws unless JavaScript, SQLite and file times all moved. A check that did not move the clock would always pass. */
export function assertClockMoves(library, sqliteFrom) {
  const seconds = 400 * 24 * 60 * 60;
  const probe = `
    const fs = require('node:fs');
    const Database = require('node:module').createRequire(process.argv[1])('better-sqlite3');
    const file = process.argv[2];
    fs.writeFileSync(file, '');
    const row = new Database(':memory:').prepare("SELECT unixepoch('now') AS t").get();
    console.log(JSON.stringify([Date.now() / 1000, row.t, fs.statSync(file).mtimeMs / 1000]));`;
  const run = spawnSync(
    process.execPath,
    ['-e', probe, sqliteFrom, join(dirname(library), 'probe')],
    { encoding: 'utf8', env: shiftedEnv(process.env, library, seconds) },
  );
  if (run.status !== 0) throw new Error(`The clock probe failed: ${run.stderr}`);
  const wanted = Date.now() / 1000 + seconds;
  const seen = JSON.parse(run.stdout);
  const names = ['JavaScript', 'SQLite', 'file times'];
  const still = names.filter((_, i) => Math.abs(seen[i] - wanted) > 60);
  if (still.length > 0) throw new Error(`The clock did not move for ${still.join(', ')}.`);
}
