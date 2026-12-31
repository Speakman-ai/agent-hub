import './test/setup.js';
import { describe, expect, it } from 'vitest';
import {
  computePipelineMetrics,
  judgeCi,
  judgeQa,
  judgeReview,
  parsePipelineWindow,
  type PipelineFacts,
} from './pipeline-metrics.js';

const now = new Date('2026-12-31T12:00:00Z');
const parse = (query: Record<string, unknown>, months = 12) =>
  parsePipelineWindow(query, { months, now });

describe('parsePipelineWindow', () => {
  it('covers the asked months up to now by default', () => {
    expect(parse({}, 3)).toEqual({
      since: Date.parse('2026-10-01T00:00:00Z'),
      until: now.getTime(),
      bucket: 'month',
    });
  });

  it('takes UTC days and times with a zone, and never ends in the future', () => {
    expect(
      parse({ since: '2026-03-01', until: '2026-03-08T02:00:00+02:00', bucket: 'day' }),
    ).toEqual({
      since: Date.parse('2026-03-01T00:00:00Z'),
      until: Date.parse('2026-03-08T00:00:00Z'),
      bucket: 'day',
    });
    expect(parse({ until: '2030-01-01' })).toMatchObject({ until: now.getTime() });
  });

  it.each([
    [{ since: 'yesterday' }, 'invalid_since'],
    [{ since: '2026-02-31' }, 'invalid_since'],
    [{ since: '2026-03-01T10:00:00' }, 'invalid_since'],
    [{ since: ['2026-03-01'] }, 'invalid_since'],
    [{ until: '' }, 'invalid_until'],
    [{ bucket: 'year' }, 'invalid_bucket'],
    [{ since: '2026-03-02', until: '2026-03-02' }, 'empty_window'],
    [{ since: '2027-03-02' }, 'empty_window'],
    [{ since: '2020-01-01' }, 'window_too_long'],
    [{ since: '2025-06-01', bucket: 'day' }, 'too_many_buckets'],
  ])('refuses %j with %s', (query, error) => {
    expect(parse(query)).toEqual({ error });
  });
});

describe('judging a change', () => {
  it('takes the first review round', () => {
    expect(judgeReview(['approved', 'changes_requested'])).toBe('first');
    expect(judgeReview(['changes_requested', 'approved'])).toBe('later');
    expect(judgeReview([])).toBe('not_reviewed');
  });

  it('takes every run of the checks', () => {
    const run = { infraError: false, checked: true, failed: false };
    expect(judgeCi([run])).toBe('first');
    expect(judgeCi([{ ...run, failed: true }, run])).toBe('later');
    expect(judgeCi([{ ...run, failed: true, infraError: true }, run])).toBe('infra_error');
    expect(judgeCi([{ ...run, checked: false }])).toBe('no_checks');
    expect(judgeCi([])).toBe('no_checks');
  });

  it('takes the first QA round that came to a result', () => {
    const round = (status: string, more = {}) =>
      ({ status, reasonCode: null, ...more }) as Parameters<typeof judgeQa>[0][number];
    expect(judgeQa([round('passed')])).toBe('first');
    expect(judgeQa([round('failed'), round('passed', { fixRounds: 1 })])).toBe('later');
    // Only the last outcome is known.
    expect(judgeQa([round('passed', { fixRounds: 2 })])).toBe('later');
    // Missing test data was added in a fix round.
    expect(judgeQa([round('not_verified'), round('passed', { fixRounds: 1 })])).toBe('later');
    expect(judgeQa([round('not_verified', { reasonCode: 'error' }), round('passed')])).toBe(
      'first',
    );
    expect(judgeQa([round('not_verified', { reasonCode: 'round_ended' })])).toBe('qa_off');
    expect(judgeQa([round('not_verified', { reasonCode: 'timeout' })])).toBe('not_verified');
    expect(judgeQa([round('nothing_to_test')])).toBe('nothing_to_test');
    expect(judgeQa([round('skipped')])).toBe('qa_off');
    expect(judgeQa([])).toBe('qa_off');
  });
});

describe('computePipelineMetrics', () => {
  const facts: PipelineFacts = {
    changes: [],
    cards: new Map(),
    spend: new Map(),
    defects: [],
    unmerged: [],
  };
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);

  it('gives an empty project counts of zero, no rates and no cost', () => {
    const window = { since: day('2026-03-01'), until: day('2026-04-01'), bucket: 'month' as const };
    const { overall, by_agent, series } = computePipelineMetrics(facts, window, now);
    expect(overall.review_first_pass).toMatchObject({ rate: null, denominator: 0, enough: false });
    expect(overall.cost_per_card).toMatchObject({ rate: null, numerator: null });
    expect(by_agent).toEqual([]);
    expect(series).toHaveLength(1);
  });

  it('cuts the periods at the window, without gaps', () => {
    const periods = (since: string, until: string, bucket: 'day' | 'week' | 'month') =>
      computePipelineMetrics(
        facts,
        { since: day(since), until: day(until), bucket },
        now,
      ).series.map((p) => `${p.start.slice(0, 10)} ${p.end.slice(0, 10)}`);
    expect(periods('2026-03-04', '2026-03-17', 'week')).toEqual([
      '2026-03-04 2026-03-09',
      '2026-03-09 2026-03-16',
      '2026-03-16 2026-03-17',
    ]);
    expect(periods('2026-01-31', '2026-03-01', 'month')).toEqual([
      '2026-01-31 2026-02-01',
      '2026-02-01 2026-03-01',
    ]);
    expect(periods('2026-03-04', '2026-03-06', 'day')).toEqual([
      '2026-03-04 2026-03-05',
      '2026-03-05 2026-03-06',
    ]);
  });
});
