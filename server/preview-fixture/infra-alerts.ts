/** Infra alert rules, and an alert that fired, recovered, fired again and has a signal card. */
import {
  createInfraAlertRule,
  listInfraAlertRules,
  recordInfraAlertEvaluation,
  toThresholdRule,
  type InfraAlertRuleInput,
} from '../infra/alert-store.js';
import { evaluateInfraAlarm } from '../infra/alert-evaluator.js';
import { reportInfraAlertChange } from '../infra/infra-alert-signal.js';
import { infraResourceKey, isInfraDbInitialized } from '../infra/infra-db.js';
import type { AssignCardDeps } from '../kanban-assign.js';

const MINUTE = 60_000;

const CPU: InfraAlertRuleInput = {
  name: 'Web server CPU high',
  service: 'ec2',
  region: 'us-east-2',
  namespace: 'AWS/EC2',
  metricName: 'CPUUtilization',
  stat: 'Average',
  periodS: 300,
  threshold: 90,
  comparisonOperator: 'GreaterThanThreshold',
  evaluationPeriods: 2,
  severity: 'critical',
};

const NETWORK: InfraAlertRuleInput = {
  ...CPU,
  name: 'Web server network quiet',
  metricName: 'NetworkIn',
  threshold: 1000,
  comparisonOperator: 'LessThanThreshold',
  severity: 'info',
};

/** One rule, for a project that files no cards for infra alerts. */
export function seedFixtureInfraRules(projectId: string): void {
  if (!isInfraDbInitialized() || listInfraAlertRules({ projectId }).length > 0) return;
  createInfraAlertRule(projectId, CPU, Date.now());
}

export async function seedFixtureInfraAlert(
  projectId: string,
  deps: AssignCardDeps,
): Promise<void> {
  if (!isInfraDbInitialized()) return;
  const now = Date.now();
  createInfraAlertRule(projectId, NETWORK, now);
  const rule = createInfraAlertRule(projectId, { ...CPU, fileCard: true }, now);
  const resourceKey = infraResourceKey({
    projectId,
    accountId: '000000000000',
    region: 'us-east-2',
    service: 'ec2',
    resourceId: 'i-0kiosk1',
  });
  const steps = [
    { minutesAgo: 95, kind: 'firing', datapoints: [71.5, 93.1, 96.4] },
    { minutesAgo: 60, kind: 'resolved', datapoints: [96.4, 74.2, 52.8] },
    { minutesAgo: 20, kind: 'firing', datapoints: [58.3, 94.7, 97.9] },
  ] as const;
  for (const { minutesAgo, kind, datapoints } of steps) {
    const at = now - minutesAgo * MINUTE;
    const { alert } = recordInfraAlertEvaluation({
      projectId,
      ruleId: rule.id,
      resourceKey,
      evaluation: evaluateInfraAlarm({
        rule: toThresholdRule(rule),
        datapoints: [...datapoints],
        previousState: kind === 'firing' ? 'OK' : 'ALARM',
        evaluatedAtMs: at,
      }),
      observedAtMs: at,
      value: datapoints.at(-1),
      nowMs: at,
    });
    if (!alert) throw new Error('Preview fixture: the infra alert was not recorded');
    await reportInfraAlertChange(
      { ...deps, mayRun: () => true, now: () => at },
      { kind, rule, alert, datapoints: [...datapoints] },
    );
  }
}
