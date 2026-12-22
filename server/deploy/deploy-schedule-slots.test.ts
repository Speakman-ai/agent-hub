import cron from 'node-cron';
import { describe, expect, it } from 'vitest';
import { latestDueSlot, parseCronFields } from './deploy-schedule-slots.js';

const NY = 'America/New_York';
const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const latest = (expr: string, tz: string | null, after: string, before: string): string | null =>
  iso(latestDueSlot(expr, tz, at(after), at(before)));

describe('parseCronFields', () => {
  // node-cron does not export its parser, so read it off a task. A failure here
  // after an upgrade means recovery and the cron task disagree on due times.
  it.each([
    '35 23 * * *',
    '*/15 9-17 * * 1-5',
    '0 3 1,15 * *',
    '0 0 13 * 5',
    '0 3 * jan-mar mon,Wed,friday',
    '0 3 * * 7',
    '0 3 * * 1-7',
    '0 3 * * 5-1',
    '10-50/20 */6 */2 */3 *',
    '*/10 * * * * *',
    '5/10 * * * *',
    '0 3/6 1/2 1/3 1/2',
    '1-5/2/3,40 1-2-4 * * *',
    '7x 3 * * 0,7',
    '30 0 3 * September sun',
  ])('expands %s exactly like node-cron', (expr) => {
    expect(cron.validate(expr)).toBe(true);
    const task = cron.createTask(expr, () => {}) as unknown as {
      runner: { timeMatcher: { expressions: number[][] } };
    };
    const theirs = task.runner.timeMatcher.expressions.map((v) =>
      [...new Set(v)].sort((a, b) => a - b),
    );
    const f = parseCronFields(expr);
    const sorted = (s: Set<number>): number[] => [...s].sort((a, b) => a - b);
    expect([
      f.seconds,
      f.minutes,
      f.hours,
      sorted(f.daysOfMonth),
      sorted(f.months),
      sorted(f.weekdays),
    ]).toEqual(theirs);
  });
});

describe('latestDueSlot', () => {
  it('finds the slot in the schedule timezone', () => {
    expect(latest('35 23 * * *', NY, '2026-12-22T01:16:00Z', '2026-12-22T04:35:09Z')).toBe(
      '2026-12-22T04:35:00.000Z',
    );
  });

  it('finds slots for a stepped single value the store accepts', () => {
    expect(latest('5/10 * * * *', 'UTC', '2026-12-22T04:00:00Z', '2026-12-22T04:59:00Z')).toBe(
      '2026-12-22T04:05:00.000Z',
    );
  });

  it('treats the window as (after, atOrBefore]', () => {
    const slot = '2026-12-22T04:35:00Z';
    expect(latest('35 23 * * *', NY, slot, '2026-12-23T04:34:59Z')).toBeNull();
    expect(latest('35 23 * * *', NY, '2026-12-22T04:34:59Z', slot)).toBe(
      '2026-12-22T04:35:00.000Z',
    );
  });

  it('requires both day fields to match, like node-cron', () => {
    // The 13th on a Friday only: the latest before 2026-12-22 is in November.
    expect(latest('0 0 13 * 5', 'UTC', '2026-01-01T00:00:00Z', '2026-12-22T00:00:00Z')).toBe(
      '2026-11-13T00:00:00.000Z',
    );
  });

  it('finds a yearly slot across a long window', () => {
    expect(latest('0 0 29 2 *', 'UTC', '2020-01-01T00:00:00Z', '2026-12-22T00:00:00Z')).toBe(
      '2024-02-29T00:00:00.000Z',
    );
  });

  it('has no slot at a wall time skipped when clocks go forward', () => {
    expect(
      latest('30 2 * * *', NY, '2026-03-08T00:00:00-05:00', '2026-03-08T23:00:00-04:00'),
    ).toBeNull();
  });

  it('counts a fixed hour once when clocks go back', () => {
    // 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
    expect(latest('30 1 * * *', NY, '2026-11-01T04:00:00Z', '2026-11-01T12:00:00Z')).toBe(
      '2026-11-01T05:30:00.000Z',
    );
    expect(latest('30 1 * * *', NY, '2026-11-01T05:30:00Z', '2026-11-01T12:00:00Z')).toBeNull();
  });

  it('keeps an hourly schedule running through the repeated hour', () => {
    expect(latest('30 * * * *', NY, '2026-11-01T05:30:00Z', '2026-11-01T06:45:00Z')).toBe(
      '2026-11-01T06:30:00.000Z',
    );
  });
});
