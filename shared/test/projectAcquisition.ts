/** What the Sources page shows, for the tests of the web page and the mobile screen. */
import type { ProjectAcquisitionWire } from '../utils/projectAcquisition.js';

const news = { key: 'referrer:news.example', kind: 'referrer' as const, name: 'news.example' };
const campaign = {
  ...{ key: 'campaign:spring-launch', kind: 'campaign' as const, name: 'spring-launch' },
  ...{ visits: 4, signUps: 1 },
};
const direct = { key: 'direct', kind: 'direct' as const, name: '', visits: 2, signUps: 0 };

export const SOURCES: ProjectAcquisitionWire = {
  ...{ projectId: 'p1', from: '2026-11-29', to: '2026-12-28' },
  signUpPage: { path: '/sign-up', problem: null },
  countedUntil: '2026-12-28T10:05:00.000Z',
  totals: { visits: 13, signUps: 3 },
  sources: [{ ...news, visits: 7, signUps: 2 }, campaign, direct],
  days: [
    {
      ...{ day: '2026-12-24', visits: 10, signUps: 3 },
      sources: [{ ...news, visits: 4, signUps: 2 }, campaign, direct],
    },
    { day: '2026-12-22', visits: 3, signUps: 0, sources: [{ ...news, visits: 3, signUps: 0 }] },
  ],
  landingPages: [
    { page: '/', visits: 12 },
    { page: '', visits: 1 },
  ],
};

export const SOURCES_UNKNOWN: ProjectAcquisitionWire = {
  ...SOURCES,
  signUpPage: { path: null, problem: 'No feature is marked.' },
  totals: { visits: 2, signUps: null },
  sources: [{ ...direct, signUps: null }],
  ...{ days: [], landingPages: [] },
};

/** Text of each row of each part, without the line under a name. */
export const SOURCES_SHOWN: Record<string, string[][]> = {
  'sources-period': [
    ['news.example', '7', '2', '29%'],
    ['spring-launch', '4', '1', '25%'],
    ['Direct', '2', '0', '0%'],
    ['Total', '13', '3', '23%'],
  ],
  'sources-day-2026-12-24': [
    ['news.example', '4', '2', '50%'],
    ['spring-launch', '4', '1', '25%'],
    ['Direct', '2', '0', '0%'],
    ['Total', '10', '3', '30%'],
  ],
  'sources-day-2026-12-22': [
    ['news.example', '3', '0', '0%'],
    ['Total', '3', '0', '0%'],
  ],
};
