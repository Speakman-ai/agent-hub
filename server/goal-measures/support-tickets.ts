import { registerGoalMeasureSource } from '../goal-measure-registry.js';

registerGoalMeasureSource({
  key: 'support_tickets',
  label: 'New support tickets',
  description: 'Support tickets that arrived in the last 7 days.',
  unit: 'tickets',
  order: 30,
  read: ({ project, org, now }) => ({
    value: org.db
      .prepare(
        `SELECT COUNT(*) FROM support_tickets
          WHERE project_id = ? AND datetime(created_at) >= datetime(?, 'unixepoch', '-7 days')`,
      )
      .pluck()
      .get(project.id, Math.floor(now / 1000)) as number,
  }),
});
