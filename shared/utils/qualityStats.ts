/** Client-side shape and labels for GET /api/projects/:projectId/stats/quality. */

export type MergedPrSource = 'native_prs' | 'merge_commits' | 'none';

export interface QualityStatsResponse {
  buckets: Array<{ start: string; label: string }>;
  reverts: {
    default_branch: string | null;
    history_available: boolean;
    merged_source: MergedPrSource;
    reverts: number[];
    merged_prs: number[];
    revert_rate: Array<number | null>;
    total_reverts: number;
    total_merged_prs: number;
  };
  corrections: {
    shipped_cumulative: number[];
    started_cumulative: number[];
    shipped_total: number;
    started_total: number;
    shipped_without_rule_name: number;
  };
}

export const REVERT_RATE_UNDERCOUNT_NOTE =
  'Revert rate undercounts bugs: it only counts rollbacks, not fixes made by a later commit.';

/** "12.5%", or "n/a" when no PR merged that month. */
export function formatRevertRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return 'n/a';
  const pct = rate * 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

/** Window-wide rate, or null when nothing merged or no git history was read. */
export function overallRevertRate(data: QualityStatsResponse): number | null {
  const { total_reverts, total_merged_prs, history_available } = data.reverts;
  return history_available && total_merged_prs > 0 ? total_reverts / total_merged_prs : null;
}

/** Where the merged PR counts came from, shown under the revert chart. */
export function mergedSourceLabel(data: QualityStatsResponse): string {
  const branch = data.reverts.default_branch ?? 'the default branch';
  switch (data.reverts.merged_source) {
    case 'native_prs':
      return `Merged PRs: Hub pull requests into ${branch}`;
    case 'merge_commits':
      return `Merged PRs: merge commits on ${branch} (no Hub pull requests yet)`;
    default:
      return 'Merged PRs: no pull requests or git history found';
  }
}

/** Short month label ("Jul") from a `YYYY-MM` bucket label. */
export function shortMonth(label: string): string {
  const m = Number.parseInt(label.slice(5, 7), 10);
  const names = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  return names[m - 1] ?? label;
}
