/** What the Hub notes of the production app it runs. */
import { registerGoalMeasureSource } from '../goal-measure-registry.js';
import { readProductionHealth } from '../preview/production-health-history.js';

const NEVER_UP = 'The production app was not running in the last 7 days.';

registerGoalMeasureSource({
  key: 'uptime',
  label: 'Uptime',
  description: 'Share of the last 7 days in which the production app was up.',
  unit: 'percent',
  order: 50,
  read: ({ project, orgId, now }) => {
    const { uptime } = readProductionHealth(project.id, now, orgId).week;
    return uptime === null ? { unreadable: NEVER_UP } : { value: uptime * 100 };
  },
});

registerGoalMeasureSource({
  key: 'restarts',
  label: 'Restarts',
  description: 'Times the production app was started again in the last 7 days.',
  unit: 'restarts',
  order: 55,
  read: ({ project, orgId, now }) => {
    const { uptime, restarts } = readProductionHealth(project.id, now, orgId).week;
    return uptime === null ? { unreadable: NEVER_UP } : { value: restarts };
  },
});
