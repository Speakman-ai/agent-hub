/** One report, its list, and the words both clients have to show for them. */
import type { OperationsReportWire, OperationsReportsWire } from '../utils/operationsReport.js';

export const REPORT: OperationsReportWire = {
  ...{ id: 'r1', projectId: 'p1' },
  ...{ periodStart: '2026-06-08T00:00:00.000Z', periodEnd: '2026-06-15T00:00:00.000Z' },
  ...{ createdAt: '2026-06-15T08:00:00.000Z', headline: '2 cards shipped · $4.75 spent' },
  summary: '2 cards were finished.',
  summaryNote: null,
  settling: false,
  emailNote: 'Not sent by email: this Hub has no outgoing email set up.',
  content: {
    waiting: [
      {
        title: 'Approve the deploy to production',
        detail: 'Waiting for 5 hours.',
        route: '#/deployments/p1',
      },
      { title: 'The launch stopped at "Set up QA"', route: '#/launch%3Ap1' },
      { title: 'Message to someone', route: '#/chat?project=p1&session=s1&agent=a1' },
    ],
    waitingUnknown: ['Broken part'],
    sections: [
      {
        ...{ key: 'shipped', title: 'Shipped', notes: ['A note.'], unavailable: null },
        figures: [{ key: 'cards', label: 'Cards finished', value: 27, unit: 'count' }],
        lists: [
          {
            title: 'Cards',
            items: [
              { title: 'Show free tables', at: '2026-06-09T10:00:00.000Z' },
              { title: 'Gift cards', route: '#/epic%3Ap1%3Ae1' },
            ],
            more: 25,
          },
        ],
      },
      {
        ...{ key: 'costs', title: 'Costs', notes: [], unavailable: null, lists: [] },
        figures: [
          { key: 'total', label: 'Total', value: 4.75, unit: 'usd', note: 'estimate: 2 days' },
        ],
      },
      {
        ...{ key: 'broken', title: 'Broken part', notes: [], figures: [], lists: [] },
        unavailable: 'Agent Hub could not read this when it made the report.',
      },
    ],
  },
};

/** {@link REPORT} as it is while its summary and email are still to come. */
export const REPORT_SETTLING: OperationsReportWire = {
  ...REPORT,
  ...{ summary: null, emailNote: null, settling: true },
};

export const REPORTS: OperationsReportsWire = {
  projectId: 'p1',
  schedule: { every: 'week', weekday: 1, hour: 8 },
  nextAt: '2026-06-22T08:00:00.000Z',
  canChange: true,
  reports: [
    {
      ...{ id: 'r1', periodStart: REPORT.periodStart, periodEnd: REPORT.periodEnd },
      ...{ createdAt: REPORT.createdAt, headline: REPORT.headline, waiting: 3 },
    },
  ],
};

/** The whole text of these. */
export const REPORT_SHOWN = {
  'report-period': 'Jun 8, 2026 to Jun 14, 2026',
  'report-email-note': 'Not sent by email: this Hub has no outgoing email set up.',
  'report-summary': '2 cards were finished.',
  'report-figure-shipped-cards': '27',
  'report-figure-costs-total': '$4.75',
} as const;

/** Words that are in these. */
export const REPORT_PARTS = {
  'report-waiting': [
    'What is waiting for you',
    'Approve the deploy to production',
    'Waiting for 5 hours.',
    'Something may also be waiting under: Broken part.',
  ],
  'report-section-shipped': [
    'Cards finished',
    'Show free tables',
    'Jun 9, 2026, 10:00 UTC',
    'and 25 more',
    'A note.',
  ],
  'report-section-costs': ['estimate: 2 days'],
  'report-section-broken': ['could not read this'],
} as const;
