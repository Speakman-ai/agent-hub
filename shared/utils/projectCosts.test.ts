import { describe, expect, it } from 'vitest';
import { COSTS, COSTS_WITH_CREDIT } from '../test/projectCosts.js';
import {
  costBars,
  costCapPercent,
  costCapText,
  costDayText,
  costModelEstimateText,
  hostingEstimateText,
} from './projectCosts.js';

describe('the cap', () => {
  it('says what being at it does, and that one is missing or switched off', () => {
    const at = {
      ...COSTS,
      capReached: true,
      monthToDate: { ...COSTS.monthToDate, totalUsd: 50 },
    };
    expect(costCapText(at)).toBe(
      '$50.00 of the $50.00 monthly total cap used (100%). Automatic work is stopped until the month ends, a person raises the cap or the final AWS bill turns out lower than estimated. The live app keeps running.',
    );
    expect(costCapText({ ...at, capActive: false })).toContain('the cap stops nothing');
    expect(costCapText({ ...COSTS, capUsd: null })).toContain('No monthly total cap is set');
  });

  it('is not rounded up to 100% before it is reached', () => {
    const close = { ...COSTS, monthToDate: { ...COSTS.monthToDate, totalUsd: 49.99 } };
    expect(costCapText(close)).toContain('(99%)');
  });
});

it('says of a day where its estimates came from', () => {
  expect(costDayText(COSTS.days[0]!)).toBe(
    '2026-12-01: $18.00. Model $10.00, hosting $5.00 (estimated from the AWS bill), database $3.00 (estimated from the rate on recent AWS bills)',
  );
});

it('tells an AWS figure that can still change from the bill', () => {
  const day = { ...COSTS.days[0]!, hostingBasis: 'aws_estimate' as const };
  expect(costDayText(day)).toContain('(estimated from AWS figures that can still change)');
  const hosting = { ...COSTS.hosting, billedDays: 0, provisionalDays: 1 };
  expect(hostingEstimateText({ ...COSTS, hosting })).toContain(
    'Hosting is an estimate: from AWS figures that can still change for 1 day and from the configured rate',
  );
});

it('stacks each day to its share of the dearest one', () => {
  const { bars, maxUsd } = costBars(COSTS.days);
  expect(maxUsd).toBe(24.5);
  const total = (i: number) => Object.values(bars[i]!.parts).reduce((a, b) => a + b, 0);
  expect(total(1)).toBeCloseTo(1);
  expect(total(0)).toBeCloseTo(18 / 24.5);
  expect(costBars([{ ...COSTS.days[0]!, totalUsd: 0 }]).maxUsd).toBe(0);
});

describe('with credits on the bill', () => {
  it('draws them below the line, and the costs of all days to one scale above it', () => {
    const { bars, maxUsd, belowZero } = costBars(COSTS_WITH_CREDIT.days);
    expect(maxUsd).toBe(24.5);
    expect(belowZero).toBeCloseTo(8 / (24.5 + 8));
    expect(bars[0]!.parts).toEqual({ modelUsd: 4 / 24.5, hostingUsd: 0, databaseUsd: 0 });
    expect(bars[0]!.credits).toEqual({ modelUsd: 0, hostingUsd: 1, databaseUsd: 0 });
    expect(costBars(COSTS.days).belowZero).toBe(0);
    expect(costBars([COSTS_WITH_CREDIT.days[0]!]).maxUsd).toBe(-4);
  });

  it('words a zero and a credit as from the AWS bill', () => {
    expect(costDayText(COSTS_WITH_CREDIT.days[0]!)).toBe(
      '2026-12-01: -$4.00. Model $4.00, hosting -$8.00 (estimated from the AWS bill), database $0.00 (estimated from the AWS bill)',
    );
    const below = {
      ...COSTS,
      monthToDate: { ...COSTS.monthToDate, hostingUsd: -40, totalUsd: -5 },
    };
    expect(costCapText(below)).toBe('-$5.00 of the $50.00 monthly total cap used (0%).');
    expect(costCapPercent(below)).toBe(0);
  });
});

it('calls nothing an estimate that was not used', () => {
  const unused = {
    ...COSTS,
    model: { estimatedUsd: 0, estimatedRuns: 0 },
    hosting: { ...COSTS.hosting, billedDays: 0, rateDays: 0, sharePercent: null },
  };
  expect(hostingEstimateText(unused)).toBe('Hosting has cost nothing this month.');
  expect(costModelEstimateText(unused)).toBeNull();
});
