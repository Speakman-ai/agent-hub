import { describe, expect, it } from 'vitest';
import { SESSION_FORWARD_MODE_OPTIONS } from './extractForwardBlocks';
import {
  FINALIZE_AUTOMATION_LABELS,
  SESSION_MODE_LABELS,
  finalizeAutomationLabel,
  finalizeAutomationLevelList,
} from './sessionLabels';

describe('session labels', () => {
  it('has no session-mode label that equals or prefixes an automation-level label, or the reverse', () => {
    const clashes: string[] = [];
    for (const mode of Object.values(SESSION_MODE_LABELS)) {
      for (const level of Object.values(FINALIZE_AUTOMATION_LABELS)) {
        const [a, b] = [mode.toLowerCase(), level.toLowerCase()];
        if (a.startsWith(b) || b.startsWith(a)) clashes.push(`${mode} / ${level}`);
      }
    }
    expect(clashes).toEqual([]);
  });

  it('reads missing and unknown levels as the manual level', () => {
    expect(finalizeAutomationLabel('merge')).toBe('Auto Merge');
    for (const value of [null, undefined, 'bogus', 'toString']) {
      expect(finalizeAutomationLabel(value)).toBe(FINALIZE_AUTOMATION_LABELS.manual);
    }
  });

  it('lists every level with its stored value', () => {
    expect(finalizeAutomationLevelList()).toBe(
      'Build (`manual`), Build and Review (`review`), Build and Push (`push`), or Auto Merge (`merge`)',
    );
  });

  it('names the Session forward card options from the same labels', () => {
    const labels = Object.fromEntries(SESSION_FORWARD_MODE_OPTIONS.map((o) => [o.value, o.label]));
    expect(labels).toEqual({ ...FINALIZE_AUTOMATION_LABELS, consult: SESSION_MODE_LABELS.consult });
  });
});
