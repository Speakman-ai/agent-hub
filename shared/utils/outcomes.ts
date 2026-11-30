/** Client-side shape and labels for GET /api/projects/:projectId/outcomes. */

export type OutcomeGroupBy = 'agent' | 'model' | 'label';

export interface OutcomeStats {
  runs: number;
  passed: number;
  failed: number;
  cancelled: number;
  pass_rate: number | null;
  mean_fix_rounds: number | null;
  review_findings: number;
  top_review_categories: Array<{ category: string; count: number }>;
  tool_errors: number;
  top_tool_errors: Array<{ tool: string; count: number }>;
}

export interface OutcomeGroup extends OutcomeStats {
  key: string | null;
}

export interface OutcomesResponse {
  project_id: string;
  group_by: OutcomeGroupBy;
  range: { from_ms: number; to_ms: number; from_iso: string; to_iso: string };
  totals: OutcomeStats;
  groups: OutcomeGroup[];
  unattributed_tool_errors: number;
}

/** True only when the window holds no runs and no tool errors at all. */
export function isOutcomesLedgerEmpty(data: OutcomesResponse): boolean {
  return data.totals.runs === 0 && data.totals.tool_errors === 0;
}

/** Note for tool errors that no group received; null when there are none. */
export function unattributedToolErrorsNote(data: OutcomesResponse): string | null {
  const n = data.unattributed_tool_errors ?? 0;
  if (n <= 0) return null;
  return `${n} tool error${n === 1 ? '' : 's'} from sessions without a Finalize run in this range`;
}

export const OUTCOME_GROUP_BY_OPTIONS: Array<{ value: OutcomeGroupBy; label: string }> = [
  { value: 'agent', label: 'Agent' },
  { value: 'model', label: 'Model' },
  { value: 'label', label: 'Card label' },
];

export const OUTCOME_RANGE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
];

export function formatPassRate(rate: number | null): string {
  if (rate == null || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

export function formatMeanFixRounds(mean: number | null): string {
  if (mean == null || !Number.isFinite(mean)) return '—';
  return Number.isInteger(mean) ? String(mean) : mean.toFixed(1);
}

export function outcomeGroupLabel(key: string | null, groupBy: OutcomeGroupBy): string {
  if (key) return key;
  if (groupBy === 'agent') return 'Unknown agent';
  if (groupBy === 'model') return 'Unknown model';
  return 'No label';
}

/** "correctness 3, tests 1"; '—' when empty. */
export function formatTopCounts(
  items: ReadonlyArray<{ count: number } & ({ category: string } | { tool: string })>,
): string {
  if (items.length === 0) return '—';
  return items.map((i) => `${'category' in i ? i.category : i.tool} ${i.count}`).join(', ');
}
