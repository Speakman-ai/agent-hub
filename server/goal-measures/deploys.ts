/** How deploys to production went: health checks passed, and releases taken back. */
import { registerGoalMeasureSource, type GoalMeasureContext } from '../goal-measure-registry.js';
import { PRODUCTION_ENVIRONMENT } from '../preview/production-environment.js';

const NOT_DEPLOYED = 'Nothing was deployed to production yet.';

const deployed = ({ project, org }: GoalMeasureContext): boolean =>
  !!org.db
    .prepare(
      `SELECT 1 FROM deployments
        WHERE project_id = ? AND environment = ? AND status = 'success' LIMIT 1`,
    )
    .get(project.id, PRODUCTION_ENVIRONMENT);

registerGoalMeasureSource({
  key: 'deploy_health',
  label: 'Healthy deploys',
  description: 'Share of the production deploys of the last 30 days that passed the health check.',
  unit: 'percent',
  order: 40,
  read: (ctx) => {
    const { project, org, now } = ctx;
    const { checked, healthy } = org.db
      .prepare(
        `SELECT COUNT(*) AS checked, COALESCE(SUM(state = 'verified'), 0) AS healthy
           FROM deployment_health_checks
          WHERE project_id = ? AND environment = ? AND is_rollback = 0
            AND state IN ('verified', 'unhealthy')
            AND datetime(started_at) >= datetime(?, 'unixepoch', '-30 days')`,
      )
      .get(project.id, PRODUCTION_ENVIRONMENT, Math.floor(now / 1000)) as {
      checked: number;
      healthy: number;
    };
    if (checked > 0) return { value: (healthy / checked) * 100 };
    return {
      unreadable: deployed(ctx)
        ? 'No production deploy finished a health check in the last 30 days.'
        : NOT_DEPLOYED,
    };
  },
});

registerGoalMeasureSource({
  key: 'rollbacks',
  label: 'Rollbacks',
  description: 'Times production went back to an earlier version in the last 30 days.',
  unit: 'rollbacks',
  order: 45,
  read: (ctx) => {
    if (!deployed(ctx)) return { unreadable: NOT_DEPLOYED };
    return {
      value: ctx.org.db
        .prepare(
          `SELECT COUNT(*) FROM deployments
            WHERE project_id = ? AND environment = ? AND status = 'success'
              AND trigger IN ('rollback', 'auto_rollback')
              AND datetime(completed_at) >= datetime(?, 'unixepoch', '-30 days')`,
        )
        .pluck()
        .get(ctx.project.id, PRODUCTION_ENVIRONMENT, Math.floor(ctx.now / 1000)) as number,
    };
  },
});
