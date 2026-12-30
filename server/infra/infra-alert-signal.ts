/**
 * Signal cards for infra alerts.
 *
 * The signal is the `infra_alerts` row. There is one per rule and resource for
 * good, so an alert that flaps stays one signal, and its id says nothing about
 * the AWS account, which the resource key would.
 *
 * Whether the project files cards, the limits and the session start are decided
 * in `fileSignalCard`; the rule only narrows which alerts are offered to it.
 */
import { summarizeDefaultRule } from '../../shared/utils/infraPacks.js';
import { reachesCardSeverity } from '../../shared/utils/infraAlerts.js';
import {
  fileSignalCard,
  resolveSignal,
  type SignalCardDeps,
  type SignalEvidence,
} from '../signals/signal-cards.js';
import {
  listInfraAlertTransitions,
  type InfraAlertRow,
  type InfraAlertRuleRow,
  type InfraAlertTransitionRow,
} from './alert-store.js';
import { getInfraDb, parseInfraResourceKey } from './infra-db.js';

export interface InfraAlertChange {
  kind: 'firing' | 'resolved';
  rule: InfraAlertRuleRow;
  /** As stored after the change. */
  alert: InfraAlertRow;
  /** The evaluated periods, oldest first; null for one without data. */
  datapoints: (number | null)[];
}

const RECENT_TRANSITIONS = 5;

const utc = (ms: number): string =>
  `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * Never rejects: an alert must be evaluated and notified whatever happens to its
 * card. The card is written before this returns its promise; only the session
 * start is still running then.
 */
export async function reportInfraAlertChange(
  deps: SignalCardDeps,
  { kind, rule, alert, datapoints }: InfraAlertChange,
): Promise<void> {
  try {
    if (kind === 'resolved') {
      resolveSignal(deps, { ...signalOf(alert), note: recoveryNote(alert) });
      return;
    }
    if (!rule.file_card || !reachesCardSeverity(rule.severity, rule.card_severity)) return;
    await fileSignalCard(deps, {
      ...signalOf(alert),
      title: `${rule.name} on ${resourceIdOf(alert)}`,
      evidence: alertEvidence(rule, alert, datapoints),
    });
  } catch (err) {
    warn(alert, err);
  }
}

/** A person resolved the alert, which says nothing about the metric. */
export function reportInfraAlertMarkedResolved(
  deps: Pick<SignalCardDeps, 'stmts' | 'broadcast' | 'now' | 'mayRun'>,
  alert: InfraAlertRow,
): void {
  try {
    resolveSignal(deps, {
      ...signalOf(alert),
      note: [
        'A person marked the alert as resolved.',
        ...(alert.state === 'ALARM'
          ? ['The metric was still in alarm then; the alert opens again if it stays there.']
          : []),
        `Last value: ${valueText(alert.last_value)}`,
      ].join('\n'),
    });
  } catch (err) {
    warn(alert, err);
  }
}

const warn = (alert: InfraAlertRow, err: unknown): void =>
  console.warn(
    `[infra-alert-signal] alert ${alert.id}:`,
    err instanceof Error ? err.message : String(err),
  );

const signalOf = (alert: InfraAlertRow) => ({
  projectId: alert.project_id,
  source: 'infra_alert' as const,
  sourceId: alert.id,
});

/** Never the resource key itself: it holds the AWS account id. */
const resourceIdOf = (alert: InfraAlertRow): string =>
  parseInfraResourceKey(alert.resource_key)?.resourceId ?? 'an unknown resource';

const valueText = (value: number | null): string => (value === null ? 'no data' : String(value));

function alertEvidence(
  rule: InfraAlertRuleRow,
  alert: InfraAlertRow,
  datapoints: (number | null)[],
): SignalEvidence {
  const region = parseInfraResourceKey(alert.resource_key)?.region ?? rule.region;
  const resource = getInfraDb()
    .prepare(
      'SELECT name, environment FROM infra_resources WHERE project_id = ? AND resource_key = ?',
    )
    .get(alert.project_id, alert.resource_key) as
    | { name: string | null; environment: string | null }
    | undefined;
  const id = resourceIdOf(alert);
  const name = resource?.name && resource.name !== id ? ` (${resource.name})` : '';
  const condition = summarizeDefaultRule({
    stat: rule.stat,
    comparisonOperator: rule.comparison_operator,
    threshold: rule.threshold,
    evaluationPeriods: rule.evaluation_periods,
    datapointsToAlarm: rule.datapoints_to_alarm,
    periodS: rule.period_s,
  });
  const transitions = listInfraAlertTransitions(alert.id);
  return {
    whatHappened: [
      `Rule: ${rule.name}`,
      `Severity: ${rule.severity}`,
      `Resource: ${rule.service} ${id}${name}`,
      `Condition: ${rule.metric_name} ${condition}`,
      `Value: ${valueText(alert.last_value)} (threshold ${rule.threshold})`,
      `Firing since: ${utc(firingSince(transitions) ?? alert.state_updated_at)}`,
    ].join('\n'),
    firstSeen: alert.state_updated_at,
    environment: [resource?.environment, region].filter(Boolean).join(', ') || null,
    samples: [
      `${rule.metric_name} ${rule.stat}, one value per ${rule.period_s}s, oldest first:\n` +
        datapoints.map(valueText).join(', '),
      `Recent transitions, newest first:\n${transitions.slice(0, RECENT_TRANSITIONS).map(transitionLine).join('\n')}`,
    ],
  };
}

function transitionLine(t: InfraAlertTransitionRow): string {
  const at = utc(t.at_ms);
  // The actor of a status change is a user id, which means nothing on a card.
  if (t.from_state === t.to_state) return `${at}  alert ${t.from_status} -> ${t.to_status}`;
  return `${at}  ${t.from_state} -> ${t.to_state}${t.reason ? ` (${t.reason})` : ''}`;
}

function recoveryNote(alert: InfraAlertRow): string {
  const [recovery, ...earlier] = listInfraAlertTransitions(alert.id);
  const since = firingSince(earlier);
  return [
    `The metric is back within the rule's threshold.`,
    ...(recovery && since !== null
      ? [`It fired for ${duration(recovery.at_ms - since)}, since ${utc(since)}.`]
      : []),
    `Value at recovery: ${valueText(alert.last_value)}`,
  ].join('\n');
}

/**
 * When the alert last went from OK into alarm. A gap without data in between is
 * part of the same firing. Null when the kept history does not reach back to it.
 */
function firingSince(newestFirst: InfraAlertTransitionRow[]): number | null {
  let since: number | null = null;
  for (const t of newestFirst) {
    if (t.to_state === 'OK' && t.from_state !== 'OK') return since;
    if (t.from_state !== 'ALARM' && t.to_state === 'ALARM') since = t.at_ms;
    if (t.from_state === 'OK' && t.to_state !== 'OK') return since;
  }
  return null;
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}
