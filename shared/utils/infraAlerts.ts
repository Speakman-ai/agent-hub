/**
 * Infra alert vocabulary. `resolved` closes; `ignored` mutes through recurrence;
 * reopen is `status: 'open'`. Derive offered actions here.
 */

import { summarizeDefaultRule, type InfraPackAlertRuleWire } from './infraPacks.js';

export type InfraAlarmState = 'OK' | 'ALARM' | 'INSUFFICIENT_DATA';
export type InfraAlertStatus = 'open' | 'resolved' | 'ignored';
export type InfraAlertSeverity = 'critical' | 'warning' | 'info';

export interface InfraAlertWire {
  id: string;
  projectId: string;
  ruleId: string;
  resourceKey: string;
  state: InfraAlarmState;
  reason: string | null;
  stateUpdatedAt: number;
  status: InfraAlertStatus;
  statusUpdatedAt: number;
  statusUpdatedBy: string | null;
  firstSeen: number;
  lastSeen: number;
  occurrenceCount: number;
  lastValue: number | null;
  breachingDatapoints: number | null;
}

export interface InfraAlertAction {
  status: InfraAlertStatus;
  label: string;
  /** True for actions that end an alert's life, so a surface can style them. */
  terminal: boolean;
}

const RESOLVE: InfraAlertAction = { status: 'resolved', label: 'Resolve', terminal: true };
const IGNORE: InfraAlertAction = { status: 'ignored', label: 'Ignore', terminal: true };
const REOPEN: InfraAlertAction = { status: 'open', label: 'Reopen', terminal: false };

/** Transitions from a given status. Never offer the current status as an action. */
export function infraAlertActions(status: InfraAlertStatus): InfraAlertAction[] {
  switch (status) {
    case 'open':
      return [RESOLVE, IGNORE];
    case 'resolved':
      // Ignore stays available after resolve so recurrence can still be muted.
      return [REOPEN, IGNORE];
    case 'ignored':
      return [REOPEN, RESOLVE];
    default:
      return [];
  }
}

/** Display order for an alert list: loudest state first, then most recent. */
const STATE_RANK: Record<InfraAlarmState, number> = {
  ALARM: 0,
  INSUFFICIENT_DATA: 1,
  OK: 2,
};

const SEVERITY_RANK: Record<InfraAlertSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export function infraAlarmStateRank(state: string | null | undefined): number {
  return STATE_RANK[state as InfraAlarmState] ?? STATE_RANK.OK;
}

export function infraSeverityRank(severity: string | null | undefined): number {
  return SEVERITY_RANK[severity as InfraAlertSeverity] ?? SEVERITY_RANK.info;
}

/** Whether an alert of a rule with this severity files a card. */
export function reachesCardSeverity(
  severity: InfraAlertSeverity,
  cardSeverity: InfraAlertSeverity,
): boolean {
  return infraSeverityRank(severity) <= infraSeverityRank(cardSeverity);
}

/** Human label for a state. The wire values are CloudWatch's, not ours. */
export function formatAlarmState(state: string | null | undefined): string {
  if (state === 'INSUFFICIENT_DATA') return 'No data';
  if (state === 'ALARM') return 'In alarm';
  if (state === 'OK') return 'OK';
  return 'Unknown';
}

export function formatAlertStatus(status: string | null | undefined): string {
  if (status === 'resolved') return 'Resolved';
  if (status === 'ignored') return 'Ignored';
  if (status === 'open') return 'Open';
  return 'Unknown';
}

/**
 * Join alerts to rules. A deleted rule yields nulls rather than dropping the alert.
 */
export interface InfraAlertRuleSummary {
  id: string;
  name: string;
  severity: InfraAlertSeverity;
  service: string | null;
  metricName: string | null;
}

export interface InfraAlertRow {
  alert: InfraAlertWire;
  rule: InfraAlertRuleSummary | null;
  severity: InfraAlertSeverity | null;
  ruleName: string | null;
}

export function joinAlertsToRules(
  alerts: readonly InfraAlertWire[],
  rules: ReadonlyArray<Partial<InfraAlertRuleSummary> & { id?: string }>,
): InfraAlertRow[] {
  const byId = new Map<string, InfraAlertRuleSummary>();
  for (const rule of rules) {
    if (!rule?.id) continue;
    byId.set(rule.id, {
      id: rule.id,
      name: rule.name ?? rule.id,
      severity: (rule.severity as InfraAlertSeverity) ?? 'info',
      service: rule.service ?? null,
      metricName: rule.metricName ?? null,
    });
  }
  return alerts.map((alert) => {
    const rule = byId.get(alert.ruleId) ?? null;
    return {
      alert,
      rule,
      severity: rule?.severity ?? null,
      ruleName: rule?.name ?? null,
    };
  });
}

/**
 * Sort for display: in-alarm first, then by severity, then most recently seen.
 *
 * Recency alone is the wrong lead — a chatty `OK` transition would push a
 * critical breach off the top of a phone screen, which is the one place there
 * is no room to scroll past it.
 */
export function sortAlertRows(rows: readonly InfraAlertRow[]): InfraAlertRow[] {
  return [...rows].sort((a, b) => {
    const stateDelta = infraAlarmStateRank(a.alert.state) - infraAlarmStateRank(b.alert.state);
    if (stateDelta !== 0) return stateDelta;
    const severityDelta = infraSeverityRank(a.severity) - infraSeverityRank(b.severity);
    if (severityDelta !== 0) return severityDelta;
    return b.alert.lastSeen - a.alert.lastSeen;
  });
}

/**
 * Whether a live `infra_alert_transition` broadcast concerns the list on screen.
 *
 * The broadcast fans out to every connected client of the project, so a screen
 * showing project A must ignore project B's transitions rather than refetching
 * on them.
 */
export function isInfraAlertEventForProject(
  event: { projectId?: string | null } | null | undefined,
  projectId: string | null | undefined,
): boolean {
  return Boolean(event && projectId && event.projectId === projectId);
}

/** One rule of `GET /api/projects/:projectId/infra/alert-rules`, as far as its cards go. */
export interface InfraCardRuleWire {
  id: string;
  name: string;
  severity: InfraAlertSeverity;
  metricName: string;
  stat: string;
  comparisonOperator: InfraPackAlertRuleWire['comparisonOperator'];
  threshold: number;
  evaluationPeriods: number;
  datapointsToAlarm: number | null;
  periodS: number;
  enabled: boolean;
  /** A firing alert files a card, when the project files cards for infra alerts. */
  fileCard: boolean;
  /** The lowest severity that files one. */
  cardSeverity: InfraAlertSeverity;
}

export type InfraCardRulePatch = Partial<Pick<InfraCardRuleWire, 'fileCard' | 'cardSeverity'>>;

export const INFRA_CARD_SEVERITY_OPTIONS: ReadonlyArray<{
  value: InfraAlertSeverity;
  label: string;
}> = [
  { value: 'info', label: 'Any severity' },
  { value: 'warning', label: 'Warning and above' },
  { value: 'critical', label: 'Critical only' },
];

export const INFRA_RULE_CARDS_COPY = {
  title: 'Cards from infrastructure alerts',
  intro:
    'Choose which rules file a board card when an alert starts firing. An alert that fires again comments on its open card.',
  sourceOff:
    'This project files no cards for infra alerts, so these switches have no effect. Turn on filing cards for infra alerts in the production signals settings first.',
  empty: 'This project has no infrastructure alert rules yet.',
  switchLabel: (rule: { name: string }) => `File a card for ${rule.name}`,
  severityLabel: (rule: { name: string }) => `Severity that files a card for ${rule.name}`,
} as const;

/** Why a rule with its switch on still files nothing, or null when it files. */
export function infraRuleCardHint(rule: InfraCardRuleWire): string | null {
  if (!rule.fileCard) return null;
  if (!rule.enabled) return 'The rule is disabled, so it files no cards.';
  return reachesCardSeverity(rule.severity, rule.cardSeverity)
    ? null
    : `This rule has severity ${rule.severity}, so it files no cards with this choice.`;
}

export const infraRuleCondition = (rule: InfraCardRuleWire): string =>
  `${rule.metricName} ${summarizeDefaultRule(rule)}`;
