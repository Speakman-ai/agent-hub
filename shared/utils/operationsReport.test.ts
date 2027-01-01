import { describe, expect, it } from 'vitest';
import {
  durationText,
  lastReportBoundary,
  nextReportTime,
  parseReportsView,
  reportPeriod,
  reportRoute,
  reportScheduleText,
  reportText,
  reportWaitingNote,
  reportsView,
  type ReportContent,
  type ReportSchedule,
} from './operationsReport.js';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const weekly: ReportSchedule = { every: 'week', weekday: 1, hour: 8 };

describe('when a report is due', () => {
  it('ends a week at midnight UTC and sends it at the hour', () => {
    expect(iso(lastReportBoundary(weekly, at('2026-06-15T08:00:00Z')))).toBe(
      '2026-06-15T00:00:00.000Z',
    );
    expect(iso(lastReportBoundary(weekly, at('2026-06-15T07:59:59Z')))).toBe(
      '2026-06-08T00:00:00.000Z',
    );
    expect(iso(nextReportTime(weekly, at('2026-06-15T07:59:59Z')))).toBe(
      '2026-06-15T08:00:00.000Z',
    );
    expect(iso(nextReportTime(weekly, at('2026-06-15T08:00:00Z')))).toBe(
      '2026-06-22T08:00:00.000Z',
    );
  });

  it('knows days and months', () => {
    const now = at('2026-03-01T05:00:00Z');
    expect(iso(lastReportBoundary({ ...weekly, every: 'day' }, now))).toBe(
      '2026-02-28T00:00:00.000Z',
    );
    expect(iso(lastReportBoundary({ ...weekly, every: 'month' }, now))).toBe(
      '2026-02-01T00:00:00.000Z',
    );
    expect(iso(nextReportTime({ ...weekly, every: 'month' }, now))).toBe(
      '2026-03-01T08:00:00.000Z',
    );
    expect(reportScheduleText(weekly)).toBe('Every Monday at 08:00 UTC');
  });
});

describe('words', () => {
  it('names the first and the last day of a period', () => {
    const period = (periodStart: string, periodEnd: string) =>
      reportPeriod({ periodStart, periodEnd });
    expect(period('2026-06-08T00:00:00Z', '2026-06-15T00:00:00Z')).toBe(
      'Jun 8, 2026 to Jun 14, 2026',
    );
    expect(period('2026-06-14T00:00:00Z', '2026-06-15T00:00:00Z')).toBe('Jun 14, 2026');
  });

  it('never overstates a wait', () => {
    expect(durationText(30_000)).toBe('less than a minute');
    expect(durationText(119 * 60_000)).toBe('1 hour');
    expect(durationText(47 * 3_600_000)).toBe('47 hours');
    expect(durationText(71 * 3_600_000)).toBe('2 days');
  });

  it('puts what waits first, and does not say nothing waits when it does not know', () => {
    const empty: ReportContent = { waiting: [], waitingUnknown: [], sections: [] };
    expect(reportWaitingNote(empty)).toBe('Nothing is waiting for you.');
    expect(reportWaitingNote({ ...empty, waitingUnknown: ['Approvals'] })).toContain('Approvals');
    expect(reportWaitingNote({ ...empty, waiting: [{ title: 'x' }] })).toBeNull();
    const text = reportText({
      summary: 'All 2 done.',
      content: {
        waiting: [{ title: 'Approve it', detail: 'Waiting for 1 hour.' }],
        waitingUnknown: [],
        sections: [
          {
            ...{ key: 'costs', title: 'Costs', notes: ['A note.'], unavailable: null },
            figures: [{ key: 't', label: 'Total', value: 2.5, unit: 'usd', note: 'estimate' }],
            lists: [{ title: 'Days', items: [{ title: 'Monday' }], more: 3 }],
          },
        ],
      },
    });
    expect(text).toBe(
      [
        'All 2 done.',
        '',
        'WHAT IS WAITING FOR YOU',
        '- Approve it',
        '  Waiting for 1 hour.',
        '',
        'COSTS',
        'Total: $2.50 (estimate)',
        'Days:',
        '- Monday',
        'and 3 more',
        'A note.',
      ].join('\n'),
    );
  });
});

it('has one address per report', () => {
  expect(parseReportsView(reportsView('shop', 'r1'))).toEqual({
    projectId: 'shop',
    reportId: 'r1',
  });
  expect(parseReportsView('reports:shop')).toEqual({ projectId: 'shop', reportId: null });
  expect(parseReportsView('costs:shop')).toBeNull();
  expect(reportRoute('shop', 'r1')).toBe('#/reports%3Ashop%3Ar1');
});
