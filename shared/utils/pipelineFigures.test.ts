import { describe, expect, it } from 'vitest';
import { defectLink, figure, group, metrics, pipelineItem } from '../test/pipelineMetrics';
import {
  formatPipelineFigure,
  NOT_ENOUGH_DATA_LABEL,
  pipelineAgentName,
  pipelineCoverage,
  pipelineDefects,
  pipelineItemDetail,
  pipelineItemsQuery,
  pipelinePeriodLabel,
  pipelineSince,
  pipelineTrend,
  PROVISIONAL_NOTE,
  shownPipelineFigures,
  truncatedNote,
} from './pipelineFigures';
import { PIPELINE_FIGURES } from './pipelineMetrics';

describe('formatPipelineFigure', () => {
  it('gives a rate with its counts', () => {
    expect(formatPipelineFigure('review_first_pass', group(41, 52))).toEqual({
      ...{ value: '79%', enough: true, counts: '41 of 52 merged changes', notes: [] },
    });
    expect(formatPipelineFigure('ci_first_pass', group(0, 6)).value).toBe('0%');
  });

  it('never gives a rate without enough data', () => {
    const few = group(0, 1, {
      escaped_defects: { ...figure(0, 1), cards_with_defects: 0, provisional: false },
      cost_per_card: {
        ...{ ...figure(2, 1), complete: true, excluded: { no_cost_data: 0 } },
      },
    });
    for (const key of PIPELINE_FIGURES) {
      const text = formatPipelineFigure(key, few);
      expect(text.value).toBe(NOT_ENOUGH_DATA_LABEL);
      expect(text.enough).toBe(false);
      expect(JSON.stringify(text)).not.toContain('%');
    }
    expect(formatPipelineFigure('qa_first_pass', few).counts).toBe('0 of 1 merged change');
    expect(formatPipelineFigure('human_touches', few)).toMatchObject({
      counts: '1 touch on 1 merged card',
      notes: ['0 of 1 card needed nobody.'],
    });
    expect(formatPipelineFigure('human_touches', group(0, 0)).notes).toEqual([]);
  });

  it('says what was left out and why', () => {
    const some = group(5, 6, {
      ci_first_pass: { ...figure(5, 6), excluded: { infra_error: 3, no_checks: 0 } },
      qa_first_pass: {
        ...{ ...figure(5, 6), excluded: { qa_off: 2, nothing_to_test: 1, not_verified: 0 } },
      },
    });
    expect(formatPipelineFigure('ci_first_pass', some).notes).toEqual([
      '3 left out: the run ended with an infrastructure error.',
    ]);
    expect(formatPipelineFigure('qa_first_pass', some).notes).toEqual([
      '2 left out: QA was off or did not run.',
      '1 left out: nothing to test.',
    ]);
  });

  it('words touches, defects and cost', () => {
    const all = group(16, 24, {
      human_touches: {
        ...{ ...figure(10, 24), messages: 9, approvals: 1, median: 0, zero_touch_cards: 16 },
        ...{ zero_touch_share: 2 / 3, excluded: { no_session: 0, session_deleted: 1 } },
      },
      escaped_defects: { ...figure(1, 24), cards_with_defects: 1, provisional: true },
      cost_per_card: {
        ...{ ...figure(84, 24), complete: false, excluded: { no_cost_data: 0 } },
      },
    });
    expect(formatPipelineFigure('human_touches', all)).toMatchObject({
      ...{ value: '0.42 per card', counts: '10 touches on 24 merged cards' },
      notes: ['Median 0, 16 of 24 cards needed nobody.', '1 left out: the session was deleted.'],
    });
    expect(formatPipelineFigure('escaped_defects', all)).toMatchObject({
      ...{ value: '0.042 per card', counts: '1 defect from 24 merged cards' },
      notes: [PROVISIONAL_NOTE],
    });
    expect(formatPipelineFigure('cost_per_card', all)).toMatchObject({
      ...{ value: '$3.50', counts: '$84.00 on 24 merged cards' },
      notes: ['Some model runs have no known cost, so the real figure is higher.'],
    });
    expect(shownPipelineFigures(all)).toContain('cost_per_card');
    expect(shownPipelineFigures(group(1, 9))).not.toContain('cost_per_card');
  });

  it('says what the figures cover', () => {
    expect(pipelineCoverage(group(1, 24, { merged_changes: 26, unmerged_runs: 1 }))).toBe(
      '24 merged cards in 26 merges. 1 Finalize run did not lead to a merge and is in none of the figures.',
    );
    expect(pipelineCoverage(group(1, 1, { unmerged_runs: 3 }))).toMatch(
      /^1 merged card\. 3 .* are/,
    );
  });
});

describe('pipelineTrend', () => {
  it('leaves out periods without enough data', () => {
    const { bars, summary } = pipelineTrend('review_first_pass', metrics());
    expect(bars.map((bar) => bar.height)).toEqual([0.7, null, 0.85]);
    expect(bars[1]!.caption).toBe('Nov 2026: Not enough data, 1 of 2 merged changes');
    expect(summary).toBe('From 70% (Oct 2026) to 85% (Dec 2026).');
  });

  it('scales figures without an upper end to their highest period', () => {
    const { series, window } = metrics();
    const touches = (n: number) => ({ ...group(1, 10).human_touches, ...figure(n, 10) });
    const { bars } = pipelineTrend('human_touches', {
      window,
      series: [5, 0, 20].map((n) => ({ ...series[0]!, human_touches: touches(n) })),
    });
    expect(bars.map((bar) => bar.height)).toEqual([0.25, 0, 1]);
    // Nothing escaped in any period.
    expect(pipelineTrend('escaped_defects', metrics()).bars[0]!.height).toBe(0);
  });

  it('says when there is no trend', () => {
    const { series, window } = metrics();
    const week = { ...window, bucket: 'week' as const };
    expect(
      pipelineTrend('qa_first_pass', { window: week, series: series.slice(1, 2) }).summary,
    ).toBe('No week has enough data for a trend.');
    expect(pipelineTrend('qa_first_pass', { window, series: series.slice(0, 2) }).summary).toBe(
      'Only Oct 2026 has enough data: 70%.',
    );
  });

  it('names periods in UTC', () => {
    const start = '2026-11-02T00:00:00.000Z';
    expect(pipelinePeriodLabel(start, 'day')).toBe('Nov 2');
    expect(pipelinePeriodLabel(start, 'week')).toBe('Week of Nov 2');
    expect(pipelinePeriodLabel(start, 'month')).toBe('Nov 2026');
  });
});

describe('requests', () => {
  it('start a range on a UTC day', () => {
    expect(pipelineSince('30', new Date('2026-12-31T23:30:00Z'))).toBe('2026-12-01');
  });

  it('name the agent, also an unknown one', () => {
    const window = { since: '2026-12-01T00:00:00.000Z', until: '2026-12-31T00:00:00.000Z' };
    const of = (agentId?: string | null) =>
      new URLSearchParams(pipelineItemsQuery({ figure: 'human_touches', agentId }, window));
    expect(of().get('agentId')).toBeNull();
    expect(of('dev').get('agentId')).toBe('dev');
    expect(of(null).get('agentId')).toBe('');
    expect(of().get('since')).toBe(window.since);
  });
});

describe('lists', () => {
  it('describe a card by what the figure counts', () => {
    expect(pipelineItemDetail('human_touches', pipelineItem())).toBe('2 messages, 1 approval');
    expect(pipelineItemDetail('cost_per_card', pipelineItem())).toBe('$3.50');
    expect(pipelineItemDetail('qa_first_pass', pipelineItem())).toBeNull();
    expect(truncatedNote(100, 240)).toBe('Showing 100 of 240.');
    expect(truncatedNote(3, 3)).toBeNull();
  });

  it('name an agent', () => {
    const agents = [{ id: 'dev', name: 'Shop Dev' }];
    expect(['dev', 'gone', null].map((id) => pipelineAgentName(id, agents))).toEqual([
      ...['Shop Dev', 'gone', 'Unknown agent'],
    ]);
  });

  it('show a defect once, with every card that may have caused it', () => {
    const rollback = { kind: 'rollback', id: 'd1', title: 'Rollback to 1.9' } as const;
    const defects = pipelineDefects([
      defectLink('l1'),
      defectLink('l2', {}, { cardId: 'other' }),
      defectLink('l3', { ...rollback, cardId: null, cardTitle: null, cardShortId: null }),
    ]);
    expect(defects).toMatchObject([
      {
        cardId: 'signal',
        name: '#9 Log issue: Boom',
        detail: 'Production signal, seen Dec 12, 2026',
      },
      { cardId: null, name: 'Rollback to 1.9' },
    ]);
    expect(defects[0]!.causes.map((link) => link.id)).toEqual(['l1', 'l2']);
  });
});
