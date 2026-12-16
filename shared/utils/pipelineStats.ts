/** Shape and labels for GET /api/projects/:projectId/stats/pipeline. */

export type CommitAuthorship = 'agent' | 'unmarked' | 'automation';

export interface PipelineStatsResponse {
  months: number;
  /** Window start, `YYYY-MM-DD` (UTC): the first day of the oldest month. */
  since: string;
  commits: {
    default_branch: string | null;
    history_available: boolean;
    total: number;
    agent: number;
    unmarked: number;
    automation: number;
  };
  pull_requests: {
    merged: number;
    closed_unmerged: number;
  };
  review: {
    sessions: number;
    first_round_approved: number;
    rounds: number;
    changes_requested_rounds: number;
  };
  finalize: {
    runs: number;
    infra_error: number;
    timed_out: number;
    top_infra_reasons: Array<{ reason: string; count: number }>;
  };
}

export const UNMARKED_COMMITS_NOTE =
  'No agent marker is an upper bound on hand-written work: some engines commit without a co-author trailer.';

/** `part / whole`, or null when the whole is zero. */
export function shareOf(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/** "42%", "4.2%", "0.3%", or "n/a" for a null share. */
export function formatShare(share: number | null): string {
  if (share === null || !Number.isFinite(share)) return 'n/a';
  const pct = share * 100;
  if (pct === 0 || pct === 100) return `${pct}%`;
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}
