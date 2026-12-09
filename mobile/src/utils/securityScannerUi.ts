// Mobile colors and small view mappings for the Security screen. The rules
// themselves (tabs, counts, run state, Scan now) come from
// shared/utils/securityScanner.ts so the screen behaves like the web page.
import {
  SEVERITY_ORDER,
  findingLocationLabel,
  type CategoryRunStatus,
  type ControlChip,
  type SecuritySeverity,
  type SeverityCounts,
  type TriageTone,
} from '@shared/utils/securityScanner';
import { colors } from '../theme/colors';

export const SEVERITY_COLOR: Record<SecuritySeverity, string> = {
  critical: colors.red500,
  high: colors.red400,
  medium: colors.amber400,
  low: colors.gray500,
  unknown: colors.gray500,
};

export function severityColor(severity: unknown): string {
  return SEVERITY_COLOR[severity as SecuritySeverity] ?? colors.gray500;
}

export const TRIAGE_TONE_COLOR: Record<TriageTone, string> = {
  danger: colors.red400,
  success: colors.emerald400,
  warning: colors.amber400,
  neutral: colors.gray400,
};

export const CONTROL_FRAMEWORK_COLOR: Record<ControlChip['framework'], string> = {
  'SOC 2': colors.indigo300,
  CIS: colors.sky300,
  Other: colors.gray300,
};

/** Glyph and color for a category's run status. */
export const RUN_STATUS_META: Record<CategoryRunStatus, { glyph: string; color: string }> = {
  running: { glyph: '◌', color: colors.blue300 },
  succeeded: { glyph: '✓', color: colors.emerald400 },
  partial: { glyph: '!', color: colors.amber400 },
  failed: { glyph: '✕', color: colors.red400 },
  unavailable: { glyph: '⊘', color: colors.gray500 },
  never: { glyph: '○', color: colors.gray500 },
};

/** Severities with open findings, most severe first, for a category chip. */
export function nonZeroSeverities(
  counts: SeverityCounts | null | undefined,
): Array<{ severity: SecuritySeverity; count: number }> {
  if (!counts) return [];
  return SEVERITY_ORDER.filter((s) => (counts[s] ?? 0) > 0).map((s) => ({
    severity: s,
    count: counts[s],
  }));
}

/** Second line of a scanner finding row: file:line, cloud resource, or the rule. */
export function findingRowSubtitle(finding: any): string {
  return findingLocationLabel(finding) ?? finding?.resource ?? finding?.rule_id ?? '';
}

export function cweUrl(cwe: string): string {
  return `https://cwe.mitre.org/data/definitions/${cwe.replace(/^CWE-/i, '')}.html`;
}

export function relativeTime(ms: any): string {
  if (!ms) return '';
  const diffMins = Math.floor((Date.now() - ms) / 60000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHrs = Math.floor(diffMins / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;
  const diffDays = Math.floor(diffHrs / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString();
}

/**
 * Open the session a Fix with agent started (or reused) and go to Chat.
 * `openSessionForAgent` is AppContext's handleOpenHandoffSession: it records
 * the session as the pending target, so the agent switch's session load keeps
 * it selected instead of falling back to that agent's newest session.
 */
export function openFixSession(
  target: { sessionId: string; agentId?: string | null },
  deps: {
    openSessionForAgent: (agentId: string, sessionId: string) => void;
    setActiveSessionId: (sessionId: string) => void;
    navigate: (screen: string) => void;
  },
): void {
  if (!target?.sessionId) return;
  if (target.agentId) deps.openSessionForAgent(target.agentId, target.sessionId);
  else deps.setActiveSessionId(target.sessionId);
  deps.navigate('Chat');
}
