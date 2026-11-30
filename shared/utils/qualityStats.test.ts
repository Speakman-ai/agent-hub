import { describe, expect, it } from 'vitest';
import {
  formatRevertRate,
  mergedSourceLabel,
  overallRevertRate,
  shortMonth,
  type QualityStatsResponse,
} from './qualityStats';

function data(over: Partial<QualityStatsResponse['reverts']> = {}): QualityStatsResponse {
  return {
    buckets: [],
    reverts: {
      default_branch: 'main',
      history_available: true,
      merged_source: 'native_prs',
      reverts: [],
      merged_prs: [],
      revert_rate: [],
      total_reverts: 1,
      total_merged_prs: 8,
      ...over,
    },
    corrections: {
      shipped_cumulative: [],
      started_cumulative: [],
      shipped_total: 0,
      started_total: 0,
      shipped_without_rule_name: 0,
    },
  };
}

describe('qualityStats helpers', () => {
  it('formats rates', () => {
    expect(formatRevertRate(null)).toBe('n/a');
    expect(formatRevertRate(0.125)).toBe('12.5%');
    expect(formatRevertRate(0.5)).toBe('50%');
  });

  it('computes the window rate and avoids dividing by zero', () => {
    expect(overallRevertRate(data())).toBe(0.125);
    expect(overallRevertRate(data({ total_merged_prs: 0 }))).toBeNull();
    expect(overallRevertRate(data({ history_available: false, total_reverts: 0 }))).toBeNull();
  });

  it('labels the merged PR source', () => {
    expect(mergedSourceLabel(data())).toContain('Hub pull requests into main');
    expect(mergedSourceLabel(data({ merged_source: 'merge_commits' }))).toContain('merge commits');
    expect(mergedSourceLabel(data({ merged_source: 'none' }))).toContain('no pull requests');
  });

  it('shortens month labels', () => {
    expect(shortMonth('2026-07')).toBe('Jul');
  });
});
