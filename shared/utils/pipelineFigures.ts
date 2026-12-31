/**
 * How web and mobile word the pipeline metrics on the Stats page: the figures, their
 * trend, the windows to choose from, and the lists behind the figures.
 */
import {
  ESCAPED_DEFECT_KIND_LABELS,
  escapedDefectCardName,
  type EscapedDefectLink,
} from './escapedDefects.js';
import type {
  PipelineBucket,
  PipelineFigureKey,
  PipelineItem,
  PipelineMetrics,
  PipelineMetricsGroup,
} from './pipelineMetrics.js';
import { formatShare } from './pipelineStats.js';

export const NOT_ENOUGH_DATA_LABEL = 'Not enough data';

export const PIPELINE_FIGURE_LABELS: Record<PipelineFigureKey, string> = {
  review_first_pass: 'Review first pass',
  ci_first_pass: 'Checks first pass',
  qa_first_pass: 'QA first pass',
  human_touches: 'Human touches per merged card',
  escaped_defects: 'Escaped defects',
  cost_per_card: 'Cost per merged card',
};

/** What each figure counts, in one line. */
export const PIPELINE_FIGURE_HINTS: Record<PipelineFigureKey, string> = {
  review_first_pass: 'Merged changes approved in their very first review round.',
  ci_first_pass: 'Merged changes whose checks never failed because of the change.',
  qa_first_pass: 'Merged changes whose first QA round passed.',
  human_touches: 'Messages after the first one, plus approvals by a person.',
  escaped_defects: 'Production signals, rollbacks and reverts traced to a merged card.',
  cost_per_card: "Model cost of the card's sessions. The QA agent is not in it.",
};

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
/** Two digits that matter: 0.042, 0.42, 4.2, 42. */
const short = (n: number): string => String(n >= 10 ? Math.round(n) : Number(n.toPrecision(2)));
const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

export interface PipelineFigureText {
  /** The figure, or `NOT_ENOUGH_DATA_LABEL`. */
  value: string;
  enough: boolean;
  /** What it was counted from. */
  counts: string;
  /** What was left out and why, and what else to know. */
  notes: string[];
}

const EXCLUDED: Record<string, (n: number) => string> = {
  not_reviewed: (n) => `${n} left out: no review recorded.`,
  infra_error: (n) => `${n} left out: the run ended with an infrastructure error.`,
  no_checks: (n) => `${n} left out: no check ran.`,
  qa_off: (n) => `${n} left out: QA was off or did not run.`,
  nothing_to_test: (n) => `${n} left out: nothing to test.`,
  not_verified: (n) => `${n} left out: QA came to no result.`,
  no_session: (n) => `${n} left out: ${n === 1 ? 'the card has' : 'the cards have'} no session.`,
  session_deleted: (n) => `${n} left out: the session was deleted.`,
  no_cost_data: (n) => `${n} left out: no cost recorded.`,
};

const excludedNotes = (excluded: object): string[] =>
  Object.entries(excluded as Record<string, number>).flatMap(([reason, n]) =>
    n > 0 && EXCLUDED[reason] ? [EXCLUDED[reason](n)] : [],
  );

export const PROVISIONAL_NOTE =
  'Provisional: a defect can surface up to 14 days after its merge, so this can still rise.';

/** Never a rate when there is not enough data, not even zero. */
export function formatPipelineFigure(
  key: PipelineFigureKey,
  group: PipelineMetricsGroup,
): PipelineFigureText {
  const { rate, enough } = group[key];
  const text = (format: (rate: number) => string, counts: string, notes: string[]) => ({
    value: enough && rate !== null ? format(rate) : NOT_ENOUGH_DATA_LABEL,
    enough: enough && rate !== null,
    counts,
    notes,
  });
  switch (key) {
    case 'human_touches': {
      const f = group.human_touches;
      const untouched = `${f.zero_touch_cards} of ${plural(f.denominator, 'card')} needed nobody`;
      return text(
        (r) => `${short(r)} per card`,
        `${plural(f.numerator, 'touch', 'touches')} on ${plural(f.denominator, 'merged card')}`,
        [
          ...(f.denominator === 0
            ? []
            : [f.median === null ? `${untouched}.` : `Median ${short(f.median)}, ${untouched}.`]),
          ...excludedNotes(f.excluded),
        ],
      );
    }
    case 'escaped_defects': {
      const f = group.escaped_defects;
      return text(
        (r) => `${short(r)} per card`,
        `${plural(f.numerator, 'defect')} from ${plural(f.denominator, 'merged card')}`,
        f.provisional ? [PROVISIONAL_NOTE] : [],
      );
    }
    case 'cost_per_card': {
      const f = group.cost_per_card;
      return text(
        dollars,
        `${f.numerator === null ? 'No cost recorded' : dollars(f.numerator)} on ${plural(f.denominator, 'merged card')}`,
        [
          ...(f.numerator !== null && !f.complete
            ? ['Some model runs have no known cost, so the real figure is higher.']
            : []),
          ...excludedNotes(f.excluded),
        ],
      );
    }
    default: {
      const f = group[key];
      return text(
        formatShare,
        `${f.numerator} of ${plural(f.denominator, 'merged change')}`,
        excludedNotes(f.excluded),
      );
    }
  }
}

/** The figures to show. Cost only when there is one. */
export function shownPipelineFigures(group: PipelineMetricsGroup): PipelineFigureKey[] {
  const keys: PipelineFigureKey[] = [
    'review_first_pass',
    'ci_first_pass',
    'qa_first_pass',
    'human_touches',
    'escaped_defects',
  ];
  return group.cost_per_card.rate === null ? keys : [...keys, 'cost_per_card'];
}

/** What the figures cover. */
export function pipelineCoverage(group: PipelineMetricsGroup): string {
  const { merged_cards: cards, merged_changes: changes, unmerged_runs: runs } = group;
  const merges = changes === cards ? '' : ` in ${plural(changes, 'merge')}`;
  const merged = `${plural(cards, 'merged card')}${merges}.`;
  if (runs === 0) return `${merged} Every Finalize run led to a merge.`;
  return `${merged} ${plural(runs, 'Finalize run')} did not lead to a merge and ${runs === 1 ? 'is' : 'are'} in none of the figures.`;
}

// ── Trend ─────────────────────────────────────────────────────────────────

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** UTC, like the periods. */
export function pipelinePeriodLabel(start: string, bucket: PipelineBucket): string {
  const date = new Date(start);
  const month = MONTHS[date.getUTCMonth()];
  if (bucket === 'month') return `${month} ${date.getUTCFullYear()}`;
  const day = `${month} ${date.getUTCDate()}`;
  return bucket === 'week' ? `Week of ${day}` : day;
}

export interface PipelineTrendBar {
  start: string;
  label: string;
  /** 0 to 1. Null: this period has not enough data. */
  height: number | null;
  /** "Nov 2026: 75%, 6 of 8 merged changes" */
  caption: string;
}

/** First-pass rates on a scale up to 100%, the others up to their highest period. */
export function pipelineTrend(
  key: PipelineFigureKey,
  metrics: Pick<PipelineMetrics, 'series' | 'window'>,
): { bars: PipelineTrendBar[]; summary: string } {
  const { bucket } = metrics.window;
  const share = key.endsWith('_first_pass');
  const rates = metrics.series.map((period) => (period[key].enough ? period[key].rate : null));
  const top = share ? 1 : Math.max(0, ...rates.map((rate) => rate ?? 0)) || 1;
  const periods = metrics.series.map((period, i) => {
    const label = pipelinePeriodLabel(period.start, bucket);
    const { value, counts } = formatPipelineFigure(key, period);
    const rate = rates[i] ?? null;
    return {
      value,
      bar: {
        start: period.start,
        label,
        height: rate === null ? null : rate / top,
        caption: `${label}: ${value}, ${counts}`,
      },
    };
  });
  const known = periods.filter(({ bar }) => bar.height !== null);
  const [first, last] = [known[0], known.at(-1)];
  let summary = `No ${bucket} has enough data for a trend.`;
  if (first && last) {
    summary =
      first === last
        ? `Only ${first.bar.label} has enough data: ${first.value}.`
        : `From ${first.value} (${first.bar.label}) to ${last.value} (${last.bar.label}).`;
  }
  return { bars: periods.map(({ bar }) => bar), summary };
}

// ── Window ────────────────────────────────────────────────────────────────

export type PipelineRange = '30' | '90' | '365';
export const PIPELINE_RANGE_OPTIONS: Array<{ value: PipelineRange; label: string }> = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '12 months' },
];
export const PIPELINE_BUCKET_OPTIONS: Array<{ value: PipelineBucket; label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
];

/** The first UTC day of a range that ends now. */
export function pipelineSince(range: PipelineRange, now: Date): string {
  return new Date(now.getTime() - Number(range) * 86_400_000).toISOString().slice(0, 10);
}

/** React Native's `URLSearchParams` has no `set`. */
const queryString = (query: Record<string, string>): string =>
  `?${Object.entries(query)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&')}`;

/** The query string of `/stats/pipeline`. */
export function pipelineStatsQuery(query: { since: string; bucket: PipelineBucket }): string {
  return queryString(query);
}

// ── Lists ─────────────────────────────────────────────────────────────────

/** What to list: a figure, of one agent when named. Null is the unknown agent. */
export interface PipelineItemsTarget {
  figure: PipelineFigureKey;
  agentId?: string | null;
}

/** The query string of `/stats/pipeline/items`. */
export function pipelineItemsQuery(
  target: PipelineItemsTarget,
  window: Pick<PipelineMetrics['window'], 'since' | 'until'>,
): string {
  return queryString({
    figure: target.figure,
    since: window.since,
    until: window.until,
    ...(target.agentId === undefined ? {} : { agentId: target.agentId ?? '' }),
  });
}

export const PIPELINE_ITEMS_TITLES: Record<PipelineFigureKey, string> = {
  review_first_pass: 'Not approved in the first review round',
  ci_first_pass: 'Checks failed first',
  qa_first_pass: 'QA did not pass first time',
  human_touches: 'Cards with the most human touches',
  escaped_defects: 'Escaped defects and what caused them',
  cost_per_card: 'Cards that cost the most',
};

export const PIPELINE_ITEMS_EMPTY: Record<PipelineFigureKey, string> = {
  review_first_pass: 'No merged change was sent back in its first review round.',
  ci_first_pass: 'No merged change failed its checks.',
  qa_first_pass: 'No merged change failed QA first.',
  human_touches: 'Nobody had to step in on a merged card.',
  escaped_defects: 'No defect was traced to a card merged in this window.',
  cost_per_card: 'No cost was recorded.',
};

/** "Showing 100 of 240", or null when all are there. */
export function truncatedNote(shown: number, total: number): string | null {
  return shown < total ? `Showing ${shown} of ${total}.` : null;
}

/** What a row of the touches and cost lists says about its card. */
export function pipelineItemDetail(figure: PipelineFigureKey, item: PipelineItem): string | null {
  if (figure === 'cost_per_card') return item.cost_usd === null ? null : dollars(item.cost_usd);
  if (figure !== 'human_touches' || !item.touches) return null;
  const { messages, approvals } = item.touches;
  return [
    ...(messages > 0 ? [plural(messages, 'message')] : []),
    ...(approvals > 0 ? [plural(approvals, 'approval')] : []),
  ].join(', ');
}

export function pipelineAgentName(
  id: string | null,
  agents: ReadonlyArray<{ id: string; name?: string }> | undefined,
): string {
  return id === null ? 'Unknown agent' : agents?.find((a) => a.id === id)?.name || id;
}

export interface PipelineDefect {
  key: string;
  /** The card that stands for it, or null for a rollback, a deleted card and the like. */
  cardId: string | null;
  name: string;
  /** "Production signal, seen Dec 12, 2026" */
  detail: string;
  /** Every card that may have caused it. */
  causes: EscapedDefectLink[];
}

/** One entry per defect, in the order of the links. */
export function pipelineDefects(links: readonly EscapedDefectLink[]): PipelineDefect[] {
  const defects = new Map<string, PipelineDefect>();
  for (const link of links) {
    const { kind, id, cardId, cardTitle, title, firstSeenAt } = link.defect;
    const key = `${kind}:${id}`;
    const known = defects.get(key);
    if (known) {
      known.causes.push(link);
      continue;
    }
    const seen = new Date(firstSeenAt);
    const day = `${pipelinePeriodLabel(firstSeenAt, 'day')}, ${seen.getUTCFullYear()}`;
    defects.set(key, {
      key,
      cardId: cardTitle === null ? null : cardId,
      name: cardTitle === null ? title : escapedDefectCardName(link.defect),
      detail: `${ESCAPED_DEFECT_KIND_LABELS[kind]}, seen ${day}`,
      causes: [link],
    });
  }
  return [...defects.values()];
}
