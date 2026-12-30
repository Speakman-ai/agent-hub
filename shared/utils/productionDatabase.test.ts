import { describe, expect, it } from 'vitest';
import {
  databaseBytes,
  databaseCopyText,
  databaseFields,
  parseRestoreTime,
} from './productionDatabase.js';
import {
  PRODUCTION_DATABASE_EXAMPLE_FIELDS,
  productionDatabaseExample,
} from './productionDatabase.testkit.js';

describe('the fields of a production database', () => {
  it('are the same words for both clients', () => {
    const fields = databaseFields(productionDatabaseExample());
    expect(Object.fromEntries(fields.map((f) => [f.key, f.text]))).toEqual(
      PRODUCTION_DATABASE_EXAMPLE_FIELDS,
    );
    expect(fields.some((f) => f.bad)).toBe(false);
  });

  it('stand out when nearly full or when the backup could not be restored', () => {
    const bad = databaseFields(
      productionDatabaseExample({
        sizeBytes: 4 * 1024 ** 3,
        drill: { ok: false, detail: 'It is empty.', at: '2026-12-28T03:00:00.000Z' },
      }),
    ).filter((f) => f.bad);
    expect(bad.map((f) => f.key)).toEqual(['size', 'drill']);
  });

  it('are only the status before there is a database', () => {
    const fields = databaseFields(
      productionDatabaseExample({ state: 'failed', detail: 'No answer.' }),
    );
    expect(fields.map((f) => f.text)).toEqual(['Failed. No answer.']);
  });
});

it('tells the database in use from the one selected for the next start', () => {
  const at = { id: 'd', restoredTo: null, createdAt: '2026-12-01T00:00:00.000Z' };
  const text = (active: boolean, inUse: boolean) => databaseCopyText({ ...at, active, inUse });
  expect(text(true, true)).toMatch(/Used by the app\.$/);
  expect(text(true, false)).toMatch(/Used from the next start on\.$/);
  expect(text(false, true)).toMatch(/Used until the app is started again\.$/);
  expect(text(false, false)).toMatch(/UTC$/);
});

it('reads a typed time as UTC, and refuses what is none', () => {
  expect(parseRestoreTime(' 2026-12-30 14:05:09 ')).toBe('2026-12-30T14:05:09.000Z');
  expect(parseRestoreTime('2026-12-30T14:05')).toBe('2026-12-30T14:05:00.000Z');
  for (const text of ['', 'yesterday', '2026-02-30 10:00', '2026-12-30 25:00', '2026-12-30']) {
    expect(parseRestoreTime(text), text).toBeNull();
  }
});

it('writes sizes in the largest unit that fits', () => {
  expect([0, 1023, 1536, 212 * 1024 ** 2, 4.3 * 1024 ** 3].map(databaseBytes)).toEqual([
    '0 B',
    '1023 B',
    '1.5 KiB',
    '212 MiB',
    '4.3 GiB',
  ]);
});
