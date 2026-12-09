import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  categoryRunState,
  filterFindingsByTab,
  openCountsByTab,
} from '@shared/utils/securityScanner';
import {
  cweUrl,
  findingRowSubtitle,
  openFixSession,
  nonZeroSeverities,
  relativeTime,
  RUN_STATUS_META,
  severityColor,
  SEVERITY_COLOR,
} from './securityScannerUi';

afterEach(() => vi.useRealTimers());

describe('securityScannerUi', () => {
  it('colors severities and falls back for unknown values', () => {
    expect(severityColor('critical')).toBe(SEVERITY_COLOR.critical);
    expect(severityColor('bogus')).toBe(SEVERITY_COLOR.unknown);
  });

  it('lists only severities with open findings, most severe first', () => {
    const counts = openCountsByTab({
      countsByCategory: { code: { low: 2, critical: 1 }, secret: { high: 3 } },
    });
    expect(nonZeroSeverities(counts.code)).toEqual([
      { severity: 'critical', count: 1 },
      { severity: 'low', count: 2 },
    ]);
    expect(nonZeroSeverities(counts.all).map((s) => s.severity)).toEqual([
      'critical',
      'high',
      'low',
    ]);
    expect(nonZeroSeverities(counts.cloud)).toEqual([]);
    expect(nonZeroSeverities(null)).toEqual([]);
  });

  it('filters the merged list by category chip', () => {
    const list = [{ id: 'a' }, { id: 'b', category: 'cloud' }, { id: 'c', category: 'code' }];
    expect(filterFindingsByTab(list, 'dependency').map((f) => f.id)).toEqual(['a']);
    expect(filterFindingsByTab(list, 'cloud').map((f) => f.id)).toEqual(['b']);
    expect(filterFindingsByTab(list, 'all')).toHaveLength(3);
  });

  it('has a glyph for every run status', () => {
    const statuses = ['never', 'running', 'succeeded', 'partial', 'failed', 'unavailable'];
    for (const s of statuses)
      expect(RUN_STATUS_META[s as keyof typeof RUN_STATUS_META]).toBeTruthy();
    expect(RUN_STATUS_META[categoryRunState(null, 'code').status].glyph).toBe('○');
  });

  it('picks the row subtitle from location, resource, then rule', () => {
    expect(findingRowSubtitle({ file_path: 'a.ts', line: 3, rule_id: 'r' })).toBe('a.ts:3');
    expect(findingRowSubtitle({ resource: 'arn:aws:s3:::b', rule_id: 'r' })).toBe('arn:aws:s3:::b');
    expect(findingRowSubtitle({ rule_id: 'r' })).toBe('r');
    expect(findingRowSubtitle(null)).toBe('');
  });

  it('links CWE ids', () => {
    expect(cweUrl('CWE-89')).toBe('https://cwe.mitre.org/data/definitions/89.html');
  });

  it('formats relative times', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10 * 3600000);
    expect(relativeTime(null)).toBe('');
    expect(relativeTime(10 * 3600000 - 5 * 60000)).toBe('5m ago');
    expect(relativeTime(10 * 3600000 - 2 * 3600000)).toBe('2h ago');
  });
});

describe('openFixSession', () => {
  const deps = () => ({
    openSessionForAgent: vi.fn(),
    setActiveSessionId: vi.fn(),
    navigate: vi.fn(),
  });
  it('opens a reused session of another agent through the pending-target path', () => {
    const d = deps();
    openFixSession({ sessionId: 'old-fix', agentId: 'agent-hub-dev' }, d);
    expect(d.openSessionForAgent).toHaveBeenCalledWith('agent-hub-dev', 'old-fix');
    expect(d.setActiveSessionId).not.toHaveBeenCalled();
    expect(d.navigate).toHaveBeenCalledWith('Chat');
  });
  it('selects the session directly when the agent is unknown', () => {
    const d = deps();
    openFixSession({ sessionId: 's1', agentId: null }, d);
    expect(d.openSessionForAgent).not.toHaveBeenCalled();
    expect(d.setActiveSessionId).toHaveBeenCalledWith('s1');
  });
  it('does nothing without a session', () => {
    const d = deps();
    openFixSession({ sessionId: '' }, d);
    expect(d.navigate).not.toHaveBeenCalled();
  });
});
