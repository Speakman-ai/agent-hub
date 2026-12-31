/**
 * The `pipeline` object of GET /api/projects/:projectId/stats/pipeline: how often
 * each Finalize stage passes the first time, how often a person steps in, and what
 * gets through to production. Computed in `server/pipeline-metrics.ts`.
 *
 * Everything counts merged changes by the time of their merge.
 */
import type { EscapedDefectLink } from './escapedDefects.js';
import type { PipelineStatsResponse } from './pipelineStats.js';

export const PIPELINE_BUCKETS = ['day', 'week', 'month'] as const;
export type PipelineBucket = (typeof PIPELINE_BUCKETS)[number];

/** With a smaller denominator than this there is no rate. */
export const PIPELINE_MIN_SAMPLE = 5;
/** `reason` of a figure whose denominator is too small. */
export const NOT_ENOUGH_DATA = 'not enough data';
/** `reason` of a cost figure when none of the cards has a recorded cost. */
export const NO_COST_DATA = 'no cost data recorded';

export interface PipelineFigure {
  /** `numerator / denominator`, or null with a `reason`. */
  rate: number | null;
  numerator: number;
  denominator: number;
  /** Whether the denominator reaches `PIPELINE_MIN_SAMPLE`. */
  enough: boolean;
  reason: string | null;
}

export interface ReviewFirstPass extends PipelineFigure {
  excluded: { not_reviewed: number };
}

export interface CiFirstPass extends PipelineFigure {
  excluded: { infra_error: number; no_checks: number };
}

export interface QaFirstPass extends PipelineFigure {
  excluded: { qa_off: number; nothing_to_test: number; not_verified: number };
}

/** `rate` is the mean number of touches per card. */
export interface HumanTouches extends PipelineFigure {
  messages: number;
  approvals: number;
  median: number | null;
  zero_touch_cards: number;
  zero_touch_share: number | null;
  excluded: { no_session: number; session_deleted: number };
}

/** `numerator` counts defects, so a card with two of them counts twice. */
export interface EscapedDefectRate extends PipelineFigure {
  cards_with_defects: number;
  /** Merges of the last 14 days are in the window, and may still turn out to have defects. */
  provisional: boolean;
}

/** `rate` is US dollars per card. */
export interface CostPerCard extends Omit<PipelineFigure, 'numerator'> {
  /** Null when nothing was recorded. */
  numerator: number | null;
  /** False when some model runs have no known cost, so the figure is too low. */
  complete: boolean;
  excluded: { no_cost_data: number };
}

export interface PipelineMetricsGroup {
  merged_cards: number;
  /** A card that merged twice has two. */
  merged_changes: number;
  /** Finalize runs that ended in the window without a merge; a run and its automatic retries are one. */
  unmerged_runs: number;
  review_first_pass: ReviewFirstPass;
  ci_first_pass: CiFirstPass;
  qa_first_pass: QaFirstPass;
  human_touches: HumanTouches;
  escaped_defects: EscapedDefectRate;
  cost_per_card: CostPerCard;
}

export interface PipelineMetrics {
  window: {
    since: string;
    /** Excluded. */
    until: string;
    bucket: PipelineBucket;
    min_sample: number;
    /** Merges from here on are younger than 14 days. */
    maturing_since: string;
  };
  overall: PipelineMetricsGroup;
  /** Most merged cards first. Null: the agent is unknown. */
  by_agent: Array<{ agent_id: string | null } & PipelineMetricsGroup>;
  /** Oldest first, without gaps. The first and last can be cut short by the window. */
  series: Array<{ start: string; end: string } & PipelineMetricsGroup>;
}

export type PipelineStatsWithMetrics = PipelineStatsResponse & { pipeline: PipelineMetrics };

export const PIPELINE_FIGURES = [
  'review_first_pass',
  'ci_first_pass',
  'qa_first_pass',
  'human_touches',
  'escaped_defects',
  'cost_per_card',
] as const;
export type PipelineFigureKey = (typeof PIPELINE_FIGURES)[number];

/** A merged change behind a first-pass rate, or a merged card behind another figure. */
export interface PipelineItem {
  card: { id: string; title: string; short_id: number | null; card_prefix: string | null };
  agent_id: string | null;
  merged_at: string;
  pr_url: string;
  pr_number: number | null;
  /** The Finalize run that was not a first pass, or else the last one of the change. */
  run_id: string | null;
  /** Of that run. Null when it was deleted. */
  session: { id: string; agent_id: string } | null;
  touches: { messages: number; approvals: number } | null;
  cost_usd: number | null;
}

/** GET /api/projects/:projectId/stats/pipeline/items */
export interface PipelineItems {
  figure: PipelineFigureKey;
  window: { since: string; until: string };
  /** Of the items, or of the distinct defects, before the limit. */
  total: number;
  items: PipelineItem[];
  /** Only for `escaped_defects`: one link for each card that may have caused a defect. */
  defects: EscapedDefectLink[];
}
