/** One evidence log and how both clients show it. */
import type { EvidenceLogWire } from '../utils/securityEvidence.js';

export const EVIDENCE: EvidenceLogWire = {
  ...{ projectId: 'p1', projectName: 'Shop', retentionDays: 365 },
  ...{ periodStart: '2026-12-28T00:00:00.000Z', periodEnd: '2027-01-04T00:00:00.000Z' },
  entries: [
    {
      ...{ id: 'change:1', at: '2026-12-29T10:00:00.000Z', kind: 'change' },
      ...{ title: '#12 Sell gift cards', result: 'Merged', controls: [], reference: 'abc123' },
      people: [{ role: 'Merged by', userId: 'u1', name: 'ada@example.com' }],
      details: ['Tests: 3 checks passed', 'QA: passed (2 cases)'],
      route: '#/pulls/p1?pr=12',
    },
    {
      ...{ id: 'f1', at: '2026-12-30T10:00:00.000Z', kind: 'finding' },
      ...{ title: '=SUM(A1), "quoted"', result: 'Found', people: [], reference: null },
      ...{ details: ['High, Code.'], controls: ['SOC2-CC6.1'], route: null },
    },
  ],
};

/** What each entry has to say, in this order. */
export const EVIDENCE_SHOWN = [
  [
    ...['Change', '#12 Sell gift cards', 'Merged', 'Merged by ada@example.com'],
    ...['Tests: 3 checks passed', 'QA: passed (2 cases)', 'abc123', 'Dec 29, 2026, 10:00 UTC'],
  ],
  ['Finding', '=SUM(A1), "quoted"', 'Found', 'High, Code.', 'SOC 2 CC6.1'],
];

/** A moment in the week of {@link EVIDENCE}. */
export const EVIDENCE_NOW = Date.UTC(2026, 11, 30, 12);
