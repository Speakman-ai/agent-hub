import type { SetupStatusItem, SetupStatusWire } from './setupStatus.js';

const item = (id: string, over: Partial<SetupStatusItem> = {}): SetupStatusItem => ({
  id,
  label: `Label of ${id}`,
  state: 'ready',
  reason: `Reason of ${id}.`,
  checkedAt: '2026-12-30T14:05:09.000Z',
  start: null,
  lastRun: null,
  ...over,
});

/** One answer of the server that the web and the mobile test both render. */
export const setupStatusExample = (): SetupStatusWire => ({
  projectId: 'p1',
  canStart: true,
  items: [
    item('finalize_checks', {
      state: 'missing',
      start: { path: 'finalize/setup-wizard', unattended: true },
      lastRun: {
        ...{ status: 'stopped', reason: 'no_test_command', detail: 'Only a README.' },
        ...{ sessionId: 's0', agentId: 'dev', mergedAt: null },
        ...{ startedAt: '2026-12-30T13:00:00.000Z', endedAt: '2026-12-30T13:05:00.000Z' },
      },
    }),
    item('dev_server', { state: 'failing' }),
    item('qa_readiness', { state: 'not_needed' }),
    item('logs', { state: 'missing', start: { path: 'logs/setup-wizard', unattended: false } }),
    item('added_later'),
    item('sitemap_robots', { state: 'unknown' }),
  ],
});

/** What each row has to show, in order. */
export const SETUP_STATUS_EXAMPLE_ROWS: Array<[id: string, state: string, text: string[]]> = [
  ['finalize_checks', 'Missing', ['Only a README.', 'Checked 2026-12-30 14:05 UTC']],
  ['dev_server', 'Failing', []],
  ['qa_readiness', 'Not needed', []],
  ['logs', 'Missing', []],
  ['added_later', 'Ready', []],
  ['sitemap_robots', 'Unknown', []],
];
