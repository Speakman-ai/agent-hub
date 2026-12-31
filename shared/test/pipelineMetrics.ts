/** Pipeline metrics for the tests of the formatter and of both clients. */
import type { EscapedDefectLink } from '../utils/escapedDefects.js';
import {
  NO_COST_DATA,
  NOT_ENOUGH_DATA,
  PIPELINE_MIN_SAMPLE,
  type PipelineItem,
  type PipelineMetrics,
  type PipelineMetricsGroup,
  type PipelineStatsWithMetrics,
} from '../utils/pipelineMetrics.js';

export const figure = (numerator: number, denominator: number) => {
  const enough = denominator >= PIPELINE_MIN_SAMPLE;
  return {
    ...{ numerator, denominator, enough },
    rate: enough ? numerator / denominator : null,
    reason: enough ? null : NOT_ENOUGH_DATA,
  };
};

/** A group with `first` of `total` first passes in every stage. */
export function group(
  first: number,
  total: number,
  more: Partial<PipelineMetricsGroup> = {},
): PipelineMetricsGroup {
  const share = figure(first, total);
  return {
    ...{ merged_cards: total, merged_changes: total, unmerged_runs: 0 },
    review_first_pass: { ...share, excluded: { not_reviewed: 0 } },
    ci_first_pass: { ...share, excluded: { infra_error: 0, no_checks: 0 } },
    qa_first_pass: { ...share, excluded: { qa_off: 0, nothing_to_test: 0, not_verified: 0 } },
    human_touches: {
      ...figure(total, total),
      ...{ messages: total, approvals: 0, zero_touch_cards: first },
      median: total >= PIPELINE_MIN_SAMPLE ? 1 : null,
      zero_touch_share: total >= PIPELINE_MIN_SAMPLE ? first / total : null,
      excluded: { no_session: 0, session_deleted: 0 },
    },
    escaped_defects: { ...figure(0, total), cards_with_defects: 0, provisional: false },
    cost_per_card: {
      ...{ rate: null, numerator: null, denominator: 0, enough: false, reason: NO_COST_DATA },
      ...{ complete: false, excluded: { no_cost_data: total } },
    },
    ...more,
  };
}

export function metrics(more: Partial<PipelineMetrics> = {}): PipelineMetrics {
  const month = (n: number, of: PipelineMetricsGroup) => ({
    start: `2026-${n}-01T00:00:00.000Z`,
    end: `2026-${n + 1}-01T00:00:00.000Z`,
    ...of,
  });
  return {
    window: {
      ...{ since: '2026-10-01T00:00:00.000Z', until: '2026-12-31T12:00:00.000Z' },
      ...{ bucket: 'month', min_sample: 5, maturing_since: '2026-12-17T12:00:00.000Z' },
    },
    overall: group(41, 52),
    by_agent: [
      { agent_id: 'dev', ...group(38, 48) },
      { agent_id: null, ...group(3, 4) },
    ],
    series: [month(10, group(7, 10)), month(11, group(1, 2)), month(12, group(34, 40))],
    ...more,
  };
}

export function pipelineStats(pipeline = metrics()): PipelineStatsWithMetrics {
  return {
    ...{ months: 12, since: '2026-01-01' },
    commits: {
      ...{ default_branch: 'main', history_available: true },
      ...{ total: 200, agent: 180, unmarked: 15, automation: 5 },
    },
    pull_requests: { merged: 97, closed_unmerged: 3 },
    review: {
      sessions: 448,
      first_round_approved: 163,
      rounds: 900,
      changes_requested_rounds: 500,
    },
    finalize: {
      ...{ runs: 3732, infra_error: 435, timed_out: 2 },
      top_infra_reasons: [{ reason: 'Finalize run interrupted', count: 300 }],
    },
    pipeline,
  };
}

export const pipelineItem = (more: Partial<PipelineItem> = {}): PipelineItem => ({
  card: { id: 'c1', title: 'Add payments', short_id: 4, card_prefix: 'SH' },
  ...{ agent_id: 'dev', merged_at: '2026-12-10T10:00:00.000Z' },
  ...{ pr_url: '/projects/p1/pulls/7', pr_number: 7, run_id: 'run-1' },
  session: { id: 's1', agent_id: 'dev' },
  touches: { messages: 2, approvals: 1 },
  cost_usd: 3.5,
  ...more,
});

export function defectLink(
  id: string,
  defect: Partial<EscapedDefectLink['defect']> = {},
  cause: Partial<EscapedDefectLink['cause']> = {},
): EscapedDefectLink {
  return {
    ...{ id, projectId: 'p1' },
    defect: {
      ...{ kind: 'signal_card', id: 'issue-1', title: 'Boom' },
      ...{ firstSeenAt: '2026-12-12T00:00:00.000Z' },
      ...{ cardId: 'signal', cardTitle: 'Log issue: Boom', cardShortId: 9 },
      ...defect,
    },
    cause: {
      ...{ cardId: 'cause', cardTitle: 'Add payments', cardShortId: 4 },
      ...{ prUrl: null, finalizeRunId: null, sessionId: 's1', agentId: 'dev' },
      mergedAt: '2026-12-10T10:00:00.000Z',
      ...cause,
    },
    ...{ matchedBy: 'release_path', confidence: 'high', state: 'unconfirmed' },
    ...{ decidedByName: null, decidedAt: null, createdAt: '2026-12-12T00:00:00.000Z' },
  };
}
