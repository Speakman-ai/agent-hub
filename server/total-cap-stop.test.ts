import './test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import { deleteTotalCapStops, totalCapCleared, totalCapReached } from './total-cap-stop.js';

const MONTH = '2026-05-01T00:00:00.000Z';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'total-cap-stop-'));
  initDb(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One day on which the app had `share` of a database service that cost `poolUsd`. */
function reached(
  share: number,
  poolUsd: number,
  { capUsd = 40, billed = true, provisional = false, modelUsd = 0, rateUsd = 0 } = {},
): boolean {
  const usd = share * poolUsd;
  const basis = provisional ? 'aws_estimate' : billed ? 'aws_bill' : 'configured_rate';
  return totalCapReached('a', MONTH, capUsd, {
    modelUsd,
    totalUsd: modelUsd + usd,
    productionDays: [
      {
        day: '2026-05-02',
        hosting: { usd: 0, basis: null, share: 0, poolUsd: 0, rateUsd: 0 },
        database: {
          ...{ usd, basis: share === 0 ? null : basis },
          ...{ share, poolUsd, rateUsd: billed ? rateUsd : poolUsd },
        },
      },
    ],
  });
}
const estimate = { billed: false };
const provisional = { provisional: true };

describe('a stop reached by an estimate', () => {
  it.each([110, 100, 85])('holds when the first bill is $%d and the share fell', (bill) => {
    expect(reached(0.5, 100, estimate)).toBe(true);
    expect(reached(0.1, bill)).toBe(true);
    expect(reached(0.1, bill)).toBe(true);
  });

  it('holds when the share fell some checks before the first bill', () => {
    expect(reached(0.5, 100, estimate)).toBe(true);
    expect(reached(0.1, 100, estimate)).toBe(true);
    expect(reached(0.1, 110)).toBe(true);
  });

  it('holds when the rate changes, up or down, before the first bill', () => {
    for (const rate of [120, 30]) {
      expect(reached(0.5, 100, estimate)).toBe(true);
      expect(reached(0.1, rate, estimate)).toBe(true);
      expect(reached(0.1, 100)).toBe(true);
    }
  });

  it('is ended by a first bill low enough at the share it had', () => {
    expect(reached(0.5, 100, estimate)).toBe(true);
    expect(reached(0.1, 70)).toBe(false);
    expect(totalCapCleared('a', MONTH)).toBe(true);
  });

  it('goes on holding through a day that gets dearer as it goes on', () => {
    expect(reached(1, 50, estimate)).toBe(true);
    expect(reached(0.5, 100, estimate)).toBe(true);
    expect(reached(0.5, 50)).toBe(true);
    expect(reached(0.5, 39)).toBe(false);
  });

  it('holds when the figure for model runs falls', () => {
    expect(reached(0, 0, { modelUsd: 41 })).toBe(true);
    expect(reached(0, 0, { modelUsd: 30 })).toBe(true);
  });
});

describe('a figure AWS has not called final', () => {
  it.each([0, -20, 70])('of $%d does not end the stop, and the same one settled does', (usd) => {
    expect(reached(0.5, 100, estimate)).toBe(true);
    for (let i = 0; i < 2; i++) expect(reached(0.5, usd, provisional)).toBe(true);
    expect(totalCapCleared('a', MONTH)).toBe(false);
    expect(reached(0.5, usd)).toBe(false);
    expect(totalCapCleared('a', MONTH)).toBe(true);
  });

  it('makes a stop', () => {
    expect(reached(0.5, 70, provisional)).toBe(false);
    expect(reached(0.5, 90, provisional)).toBe(true);
  });
});

describe('a stop after a correction that was too small to end it', () => {
  it('is not ended by a smaller share of the same bill, only by a lower bill', () => {
    expect(reached(0.5, 100)).toBe(true);
    expect(reached(0.5, 90)).toBe(true);
    // Another database grew.
    expect(reached(0.1, 90)).toBe(true);
    expect(totalCapCleared('a', MONTH)).toBe(false);
    expect(reached(0.1, 70)).toBe(false);
    expect(totalCapCleared('a', MONTH)).toBe(true);
  });

  it('is not ended when the share falls together with the correction', () => {
    expect(reached(0.5, 100)).toBe(true);
    expect(reached(0.1, 90)).toBe(true);
  });

  it('keeps the correction and the share while a person has the cap raised', () => {
    expect(reached(0.5, 100)).toBe(true);
    expect(reached(0.5, 90, { capUsd: 60 })).toBe(false);
    expect(reached(0.1, 90)).toBe(true);
  });
});

it('is ended by a bill of zero and by a credit', () => {
  for (const bill of [0, -20]) {
    expect(reached(0.5, 100)).toBe(true);
    expect(reached(0.5, bill)).toBe(false);
  }
});

describe('a credit', () => {
  const credit = { modelUsd: 100, capUsd: 60 };

  it('of which the app gets a larger share does not end the stop, a larger credit does', () => {
    expect(reached(0.5, -50, credit)).toBe(true);
    expect(reached(0.9, -50, credit)).toBe(true);
    expect(totalCapCleared('a', MONTH)).toBe(false);
    // A smaller credit and the larger share.
    expect(reached(0.9, -45, credit)).toBe(true);
    expect(reached(0.9, -90, credit)).toBe(false);
  });

  it('counts in full when it is booked on the day the stop was made', () => {
    expect(reached(1, 5, { ...credit, ...estimate })).toBe(true);
    expect(reached(1, -45, credit)).toBe(false);
  });
});

describe('a stop recorded without its costs', () => {
  const unrecorded = (capUsd: number) => {
    deleteTotalCapStops('a');
    getDb()
      .prepare('INSERT INTO total_cap_stops (project_id, month_start, cap_usd) VALUES (?, ?, ?)')
      .run('a', MONTH, capUsd);
  };

  it.each([0, -20])('ends when it came from charging a bill of $%d by the rate', (bill) => {
    unrecorded(40);
    expect(reached(0.5, bill, { rateUsd: 100 })).toBe(false);
    expect(totalCapCleared('a', MONTH)).toBe(true);
  });

  it('holds on such a figure that is not final, until it is', () => {
    unrecorded(40);
    const at = { rateUsd: 100 };
    for (let i = 0; i < 2; i++) expect(reached(0.5, 0, { ...at, ...provisional })).toBe(true);
    expect(reached(0.5, 0, at)).toBe(false);
  });

  it('holds when the figure fell for another reason, until a lower bill', () => {
    unrecorded(40);
    expect(reached(0.1, 100, { ...estimate, modelUsd: 5 })).toBe(true);
    expect(reached(0.1, 100, { modelUsd: 5 })).toBe(true);
    expect(reached(0.3, 100, { modelUsd: 5 })).toBe(true);
    expect(totalCapCleared('a', MONTH)).toBe(false);
    unrecorded(40);
    expect(reached(0.1, 100, { ...estimate, modelUsd: 5 })).toBe(true);
    expect(reached(0.1, 90, { modelUsd: 5 })).toBe(false);
  });
});

it('is never ended by any change of shares, rates or model figures without a lower bill', () => {
  const share = fc.double({ min: 0.001, max: 1, noNaN: true });
  const step = fc.record({
    share: fc.oneof(share, fc.constant(0)),
    dearer: fc.double({ min: 0, max: 40, noNaN: true }),
    billed: fc.boolean(),
    modelUsd: fc.double({ min: 0, max: 100, noNaN: true }),
  });
  fc.assert(
    fc.property(
      share,
      fc.double({ min: -100, max: 100, noNaN: true }),
      fc.array(step, { minLength: 1, maxLength: 8 }),
      (firstShare, firstUsd, steps) => {
        deleteTotalCapStops('a');
        // Only a bill can be negative.
        let billed = firstUsd < 0;
        let poolUsd = firstUsd;
        // At the cap exactly, so that any fall would show.
        const capUsd = 100 + firstShare * poolUsd;
        fc.pre(capUsd > 0.01);
        expect(reached(firstShare, poolUsd, { capUsd, billed, modelUsd: 100 })).toBe(true);
        for (const next of steps) {
          poolUsd += next.dearer;
          billed ||= next.billed;
          const { modelUsd } = next;
          expect(reached(next.share, poolUsd, { capUsd, billed, modelUsd })).toBe(true);
        }
      },
    ),
    { numRuns: 200 },
  );
});
