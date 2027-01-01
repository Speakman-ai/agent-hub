/** Run by server/future-clock-check.test.ts, under today's clock and under later ones. */
import { statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const DAY_MS = 24 * 60 * 60 * 1000;
const Database = createRequire(process.env.FUTURE_CLOCK_SQLITE_FROM)('better-sqlite3');
const sqliteNow = () =>
  new Database(':memory:').prepare("SELECT unixepoch('now') * 1000 AS t").get().t;

it('expires: a date fixed 30 days after the day it was written', () => {
  const written = Number(process.env.FUTURE_CLOCK_WRITTEN_AT);
  expect(Date.now()).toBeLessThan(written + 30 * DAY_MS);
});

it('expires in SQLite too', () => {
  const written = Number(process.env.FUTURE_CLOCK_WRITTEN_AT);
  expect(sqliteNow()).toBeLessThan(written + 30 * DAY_MS);
});

it('keeps working: dates relative to now', () => {
  const file = join(tmpdir(), `future-clock-sample-${process.pid}`);
  writeFileSync(file, '');
  expect(Math.abs(Date.now() - sqliteNow())).toBeLessThan(5000);
  expect(Math.abs(Date.now() - statSync(file).mtimeMs)).toBeLessThan(5000);
});

it('is broken under every clock', () => {
  expect(process.env.FUTURE_CLOCK_BROKEN).toBeUndefined();
});
