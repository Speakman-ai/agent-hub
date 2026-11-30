import { describe, expect, it } from 'vitest';
import {
  formatMeanFixRounds,
  formatPassRate,
  formatTopCounts,
  outcomeGroupLabel,
} from './outcomes';

describe('outcome labels', () => {
  it('formats pass rate and mean fix rounds, with a dash for null', () => {
    expect(formatPassRate(0.666)).toBe('67%');
    expect(formatPassRate(null)).toBe('—');
    expect(formatMeanFixRounds(2)).toBe('2');
    expect(formatMeanFixRounds(1.25)).toBe('1.3');
    expect(formatMeanFixRounds(null)).toBe('—');
  });

  it('names the null group by grouping', () => {
    expect(outcomeGroupLabel('dev', 'agent')).toBe('dev');
    expect(outcomeGroupLabel(null, 'label')).toBe('No label');
    expect(outcomeGroupLabel(null, 'model')).toBe('Unknown model');
  });

  it('joins top counts', () => {
    expect(formatTopCounts([{ category: 'tests', count: 2 }])).toBe('tests 2');
    expect(formatTopCounts([{ tool: 'Bash', count: 1 }])).toBe('Bash 1');
    expect(formatTopCounts([])).toBe('—');
  });
});
