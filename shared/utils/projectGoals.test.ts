import { describe, expect, it } from 'vitest';
import {
  formatMeasureValue,
  measureIdFor,
  measureValueText,
  parseMeasureNumber,
} from './projectGoals.js';
import { goalsExample } from './projectGoals.testkit.js';

describe('project goals', () => {
  it.each([
    [0, 'tickets', '0 tickets'],
    [1234567, 'visits', '1,234,567 visits'],
    [7.5, 'percent', '7.5%'],
    [-1204.5, 'usd', '-$1,204.50'],
    [0.123, '', '0.12'],
  ])('shows %s in %j as %s', (value, unit, text) => {
    expect(formatMeasureValue(value, unit)).toBe(text);
  });

  it('tells a number nobody entered from one that cannot be read', () => {
    const [read, , , entered] = goalsExample().measures.map((m) => ({ ...m, value: null }));
    expect(measureValueText(read!)).toBe('Not readable');
    expect(measureValueText(entered!)).toBe('No number yet');
  });

  it.each([
    ['37', 37],
    [' 1,204.5 ', 1204.5],
    ['-3', -3],
    ['', null],
    ['1,2', null],
    ['12 traders', null],
    ['1e3', null],
  ])('reads %j as %s', (text, value) => {
    expect(parseMeasureNumber(text)).toBe(value);
  });

  it('makes a valid id that is not taken', () => {
    expect(measureIdFor('Paying customers!', [])).toBe('paying_customers');
    expect(measureIdFor('Visits', ['visits', 'visits_2'])).toBe('visits_3');
    expect(measureIdFor('7 day visits', [])).toBe('measure_7_day_visits');
    expect(measureIdFor('顧客', [])).toBe('measure');
  });
});
