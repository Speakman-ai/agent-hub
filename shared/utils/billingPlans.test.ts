import { describe, expect, it } from 'vitest';
import {
  limitProblems,
  planForm,
  planInputOf,
  planPriceText,
  toAmount,
  type PlanValues,
} from './billingPlans.js';

const DAY = 86_400_000;
const plan = (over: Partial<PlanValues> = {}): PlanValues => ({
  ...{ name: 'Team', billing: 'month', amount: 2000, currency: 'usd', trialDays: 0 },
  ...{ taxCode: 'txcd_10103001', lowest: 1500, highest: 3000, step: 500, everyDays: 30 },
  ...over,
});

describe('limits', () => {
  const before = { ...plan(), priceChangedAt: null as number | null };
  const broken = (amount: number, changedAt: number | null = null, over = {}) =>
    limitProblems({ ...before, priceChangedAt: changedAt }, plan({ amount, ...over }), 100 * DAY)
      .length;

  it('include their own ends', () => {
    expect([broken(2500), broken(1500), broken(2501), broken(1499)]).toEqual([0, 0, 1, 2]);
    expect(broken(3000, null, { step: null })).toBe(0);
    expect(broken(3001, null, { step: null })).toBe(1);
  });
  it('count the days since the last change, to the millisecond', () => {
    expect([broken(2100, 70 * DAY), broken(2100, 70 * DAY + 1)]).toEqual([0, 1]);
    expect(broken(2100, 99 * DAY, { everyDays: 0 })).toBe(0);
  });
  it('compare no step across currencies or periods, and still count the days', () => {
    expect(broken(3000, null, { billing: 'year' })).toBe(0);
    expect(broken(3000, 99 * DAY, { billing: 'year' })).toBe(1);
  });
});

describe('money', () => {
  it('is exact, or refused', () => {
    expect(toAmount(19.99, 'usd')).toBe(1999);
    expect(toAmount(1.1, 'usd')).toBe(110);
    expect(toAmount(1.005, 'usd')).toBeNull();
    expect(toAmount(500, 'jpy')).toBe(500);
    expect(toAmount(500.5, 'jpy')).toBeNull();
    expect(toAmount(-1, 'usd')).toBeNull();
    expect(toAmount(1e9, 'usd')).toBeNull();
  });
  it('reads as people write it', () => {
    expect(planPriceText(plan())).toBe('20 USD per month');
    expect(planPriceText(plan({ amount: 990, billing: 'once' }))).toBe('9.90 USD once');
    expect(planPriceText(plan({ amount: 500, currency: 'jpy' }))).toBe('500 JPY per month');
  });
});

describe('the form', () => {
  it('gives back the plan it was filled with', () => {
    expect(planInputOf(planForm(plan()))).toMatchObject({
      ...{ price: 20, limits: { lowest: 15, highest: 30, step: 5, everyDays: 30 } },
    });
  });
  it('takes no text for a number, and lets the server refuse usage', () => {
    const form = planForm(plan());
    for (const wrong of [
      { price: '' },
      { price: '1,2,3' },
      { lowest: 'x' },
      { trialDays: '1.5' },
    ]) {
      expect(planInputOf({ ...form, ...wrong })).toBeNull();
    }
    expect(planInputOf({ ...form, price: '9,99' })).toMatchObject({ price: 9.99 });
    expect(planInputOf({ ...form, billing: 'usage', price: '' })).toMatchObject({
      ...{ name: 'Team', billing: 'usage' },
    });
  });
});
