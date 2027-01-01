/** Deployments that ended in the period, with what their health check found. */
import { deploymentHealth } from '../deploy/deploy-health-store.js';
import { DEPLOYMENT_WAITING_TYPE } from '../deploy/deploy-orchestrator.js';
import { listDeploymentsForReport } from '../deploy/deployment-store.js';
import { findPendingWaiting } from '../approvals-store.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { productionReleaseWire } from '../preview/production-release-store.js';
import type { DeploymentRow } from '../types.js';
import { AUTO_ROLLBACK_TRIGGER, failedItsHealthCheck } from '../../shared/utils/deployHealth.js';
import { countText, durationText } from '../../shared/utils/operationsReport.js';
import {
  productionDeployOutcome,
  productionDeployRange,
} from '../../shared/utils/productionDeploy.js';

const utcMs = (sql: string): number => Date.parse(`${sql.slice(0, 19).replace(' ', 'T')}Z`);

function describe(row: DeploymentRow) {
  const health = deploymentHealth(row.id);
  const release = productionReleaseWire(row.id);
  const rollback =
    ['rollback', AUTO_ROLLBACK_TRIGGER].includes(row.trigger) || release?.kind === 'switch_back';
  const deployment = { ...row, health, release };
  return {
    ...{ row, rollback, unhealthy: failedItsHealthCheck({ health }) },
    verified: health?.state === 'verified',
    outcome: productionDeployOutcome(deployment).label,
    range: productionDeployRange(deployment),
  };
}

registerReportSection({
  key: 'deploys',
  title: 'Deploys',
  order: 30,
  read({ project, from, to, now }) {
    const { ended, awaitingApproval } = listDeploymentsForReport(project.id, from, to);
    const all = ended.map(describe);
    const deploys = all.filter((d) => !d.rollback && d.row.status !== 'cancelled');
    const rollbacks = all.filter((d) => d.rollback && d.row.status !== 'cancelled');
    const count = (list: typeof all, fits: (d: (typeof all)[number]) => boolean) =>
      list.filter(fits).length;
    const cancelled = count(all, (d) => d.row.status === 'cancelled');
    const failed = count(deploys, (d) => d.row.status === 'error');
    const failedRollbacks = count(rollbacks, (d) => d.row.status === 'error');
    const route = `#/deployments/${encodeURIComponent(project.id)}`;
    const items = (list: typeof all) =>
      list.map((d) => ({
        title: `${d.row.environment}: ${d.range}`,
        detail: d.outcome,
        at: new Date(utcMs(d.row.completed_at!)).toISOString(),
      }));
    const unhealthy = count(deploys, (d) => d.unhealthy);
    const nothing = 'Nothing was deployed in this period.';
    const none = deploys.length + rollbacks.length === 0;
    return {
      facts: none
        ? [nothing]
        : [
            `Deploys in this period: ${deploys.length}, of which ${unhealthy} became unhealthy after going live and ${failed} failed before that.`,
            `Rollbacks in this period: ${rollbacks.length}.`,
          ],
      headline: `${countText(deploys.length, 'deploy')}, ${countText(rollbacks.length, 'rollback')}`,
      figures: [
        { key: 'deploys', label: 'Deploys', value: deploys.length, unit: 'count' },
        {
          key: 'verified',
          label: 'Of these, verified by the health check',
          value: count(deploys, (d) => d.verified),
          unit: 'count',
        },
        {
          key: 'unhealthy',
          label: 'Of these, unhealthy after going live',
          value: unhealthy,
          unit: 'count',
        },
        {
          key: 'failed',
          label: 'Of these, failed before going live',
          value: failed,
          unit: 'count',
        },
        {
          key: 'rollbacks',
          label: 'Rollbacks',
          value: rollbacks.length,
          unit: 'count',
          note: 'going back to an earlier version, by a person or by Agent Hub',
        },
        ...(failedRollbacks > 0
          ? [
              {
                key: 'failed_rollbacks',
                label: 'Of these, failed',
                value: failedRollbacks,
                unit: 'count' as const,
              },
            ]
          : []),
        ...(cancelled > 0
          ? [{ key: 'cancelled', label: 'Cancelled', value: cancelled, unit: 'count' as const }]
          : []),
      ],
      lists: [
        ...reportList('Deploys', items(deploys)),
        ...reportList('Rollbacks', items(rollbacks)),
      ],
      notes: none ? [nothing] : [],
      // One with an open request is listed with the approvals.
      waiting: awaitingApproval
        .filter(
          ({ id }) => !findPendingWaiting({ waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: id } }),
        )
        .map((row) => ({
          title: `Approve the deploy to ${row.environment}`,
          detail: `Waiting for ${durationText(now - utcMs(row.created_at))}.`,
          route,
        })),
    };
  },
});
