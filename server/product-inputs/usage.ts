/** How the live app is used, counted from the visits its session recorder sent. */
import { registerProductInput } from '../product-owner-input-registry.js';
import { listRumSessions, type RumSessionRangeFilters } from '../replays/rum-session-list-store.js';

const WEEK_MS = 7 * 86_400_000;

interface UsageInput {
  visits: number;
  weekBefore: number;
  withErrors: number;
  frustrated: number;
  oneView: number;
  /** Any visit was ever recorded. */
  any: boolean;
}

registerProductInput<UsageInput>({
  key: 'usage',
  title: 'Use of the live app',
  order: 60,
  read: ({ project, now }) => {
    const count = (opts: RumSessionRangeFilters & { from?: number; to?: number }) =>
      listRumSessions({ projectId: project.id, limit: 1, ...opts }).total;
    const from = now - WEEK_MS;
    const visits = count({ from });
    return {
      visits,
      weekBefore: count({ from: from - WEEK_MS, to: from }),
      withErrors: count({ from, errorCountMin: 1 }),
      frustrated: count({ from, frustrationCountMin: 1 }),
      oneView: visits - count({ from, viewCountMin: 2 }),
      any: count({}) > 0,
    };
  },
  render: (u) =>
    u.any
      ? [
          `- ${u.visits} recorded visits in the last 7 days, ${u.weekBefore} in the 7 days before`,
          `- ${u.withErrors} of them met an error`,
          `- ${u.frustrated} of them had rage clicks, dead clicks or clicks that failed`,
          `- ${u.oneView} of them saw one page only`,
        ].join('\n')
      : 'No visit was ever recorded, so nothing is known about its use.',
});
