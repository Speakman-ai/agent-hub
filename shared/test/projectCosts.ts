/** One `GET /costs` answer and the words both clients have to show for it. */
import type { ProjectCostsWire } from '../utils/projectCosts.js';

export const COSTS: ProjectCostsWire = {
  projectId: 'p1',
  month: '2026-12',
  asOf: '2026-12-02T12:00:00.000Z',
  capUsd: 50,
  capReached: false,
  capActive: true,
  monthToDate: { modelUsd: 30, hostingUsd: 7.5, databaseUsd: 5, totalUsd: 42.5 },
  forecast: { modelUsd: 300, hostingUsd: 155, databaseUsd: 105, totalUsd: 560 },
  model: { estimatedUsd: 2, estimatedRuns: 1 },
  hosting: {
    ...{
      usdPerHour: 0.21,
      rateBasis: 'configured_rate',
      billedDays: 1,
      provisionalDays: 0,
      rateDays: 1,
    },
    sharePercent: 25,
  },
  database: {
    ...{
      usdPerHour: 0.14,
      rateBasis: 'recent_aws_rate',
      billedDays: 0,
      provisionalDays: 0,
      rateDays: 2,
    },
    sharePercent: 0.4,
  },
  days: [
    {
      ...{ day: '2026-12-01', modelUsd: 10, hostingUsd: 5, databaseUsd: 3, totalUsd: 18 },
      ...{ hostingBasis: 'aws_bill', databaseBasis: 'recent_aws_rate' },
    },
    {
      ...{ day: '2026-12-02', modelUsd: 20, hostingUsd: 2.5, databaseUsd: 2, totalUsd: 24.5 },
      ...{ hostingBasis: 'configured_rate', databaseBasis: 'recent_aws_rate' },
    },
  ],
  epics: [
    {
      ...{ epicId: 'e1', name: 'Checkout', modelUsd: 21 },
      startedBy: { agent: { id: 'a', name: 'Dev' }, person: { id: 'u', name: 'ana' } },
    },
  ],
  outsideEpicsUsd: 9,
  deploys: [
    {
      ...{ id: 'd1', environment: 'production', ref: 'main' },
      completedAt: '2026-12-02T06:00:00.000Z',
      ...{ before24hUsd: 10, after24hUsd: 20, afterOpen: true },
    },
  ],
};

/** The first day's machines were refunded and its database was free. */
export const COSTS_WITH_CREDIT: ProjectCostsWire = {
  ...COSTS,
  days: [
    {
      ...{ day: '2026-12-01', modelUsd: 4, hostingUsd: -8, databaseUsd: 0, totalUsd: -4 },
      ...{ hostingBasis: 'aws_bill', databaseBasis: 'aws_bill' },
    },
    COSTS.days[1]!,
  ],
};

/** By test id. */
export const COSTS_SHOWN: Record<string, string> = {
  'costs-month-modelUsd': '$30.00',
  'costs-month-hostingUsd': '$7.50',
  'costs-month-databaseUsd': '$5.00',
  'costs-month-totalUsd': '$42.50',
  'costs-forecast-modelUsd': '$300.00',
  'costs-forecast-hostingUsd': '$155.00',
  'costs-forecast-databaseUsd': '$105.00',
  'costs-forecast-totalUsd': '$560.00',
  'costs-cap': '$42.50 of the $50.00 monthly total cap used (85%).',
  'costs-hosting-estimate':
    'Hosting is an estimate: from the AWS bill for 1 day and from the configured rate of $0.21 per machine and hour for 1 day. This app has 25% of the size reserved on the machines now.',
  'costs-database-estimate':
    'Database is an estimate: from the rate on recent AWS bills, $0.14 per hour of the database service for 2 days. This app has <1% of the storage in use now.',
  'costs-model-estimate':
    'Model spend includes an estimated $2.00 for 1 run that reported no cost, counted on the high side.',
};

/** Words somewhere in a section, by its test id. */
export const COSTS_SECTIONS: Record<string, string[]> = {
  'costs-epics': [
    'Checkout',
    'Started by Dev (agent), approved by ana',
    '$21.00',
    'Outside any epic',
    '$9.00',
  ],
  'costs-deploys': [
    'production, main',
    '2026-12-02 06:00 UTC',
    '$10.00 in the 24 hours before, $20.00 in the 24 hours after so far',
  ],
  'costs-estimates': ['The whole cost of a day is split between the apps'],
};
