/** Visits the session recorder in the app sent. Pages that failed are recorded apart and do not count. */
import { registerGoalMeasureSource } from '../goal-measure-registry.js';
import { listRumSessions } from '../replays/rum-session-list-store.js';

const WEEK_MS = 7 * 24 * 60 * 60_000;

registerGoalMeasureSource({
  key: 'replay_sessions',
  label: 'Recorded visits',
  description: 'Visits the session recorder in the app sent in the last 7 days.',
  unit: 'visits',
  order: 10,
  read: ({ project, now }) => {
    const visits = (from?: number) =>
      listRumSessions({ projectId: project.id, limit: 1, ...(from !== undefined && { from }) })
        .total;
    const value = visits(now - WEEK_MS);
    if (value > 0 || project.replay?.continuous || visits() > 0) return { value };
    return {
      unreadable: 'Recording of whole visits is off for this project, and none has arrived.',
    };
  },
});
