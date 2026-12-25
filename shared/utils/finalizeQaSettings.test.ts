import { describe, expect, it } from 'vitest';
import {
  FINALIZE_QA_MODE_OPTIONS,
  finalizeQaLimitsDirty,
  finalizeQaLimitsForm,
  finalizeQaLimitsPatch,
} from './finalizeQaSettings';
import { browserToolsOn } from './browserTools';
import {
  draftFromQaEnvironment,
  emptyFinalizeQaEnvironment,
  qaEnvironmentDraftToInput,
} from './qaEnvironments';

describe('Finalize QA settings helpers', () => {
  it('suggests advisory only', () => {
    expect(FINALIZE_QA_MODE_OPTIONS.filter((o) => o.suggested).map((o) => o.value)).toEqual([
      'advisory',
    ]);
  });

  it('fills defaults and sends only the limits that changed', () => {
    const settings = { maxCases: 12, timeoutMinutes: 999 };
    const form = finalizeQaLimitsForm(settings);
    expect(form).toEqual({ maxCases: '12', maxFixRounds: '3', timeoutMinutes: '30' });
    expect(finalizeQaLimitsDirty(form, settings)).toBe(false);
    const edited = { ...form, maxFixRounds: ' 0 ' };
    expect(finalizeQaLimitsDirty(edited, settings)).toBe(true);
    expect(finalizeQaLimitsPatch(edited, settings)).toEqual({
      patch: { maxFixRounds: 0 },
      error: null,
    });
  });

  it.each(['', '0', '51', '1.5', '-1', 'x'])('refuses %j test cases', (maxCases) => {
    const result = finalizeQaLimitsPatch({ ...finalizeQaLimitsForm(null), maxCases }, null);
    expect(result).toEqual({
      patch: {},
      error: 'Test cases per run must be a whole number from 1 to 50.',
    });
  });

  it('sends the purpose only when the Finalize entry is created', () => {
    const draft = emptyFinalizeQaEnvironment();
    expect(qaEnvironmentDraftToInput(draft)).toEqual({
      purpose: 'finalize',
      name: 'Finalize QA',
      baseUrl: '',
      notes: '',
      accounts: [],
    });
    const saved = draftFromQaEnvironment({
      id: 'e1',
      projectId: 'p',
      name: 'Finalize QA',
      baseUrl: '',
      notes: '',
      accounts: [],
      purpose: 'finalize',
      position: 0,
      createdAt: '',
      updatedAt: '',
    });
    expect(qaEnvironmentDraftToInput(saved)).not.toHaveProperty('purpose');
  });
});

describe('browserToolsOn', () => {
  it('prefers the agent, then the project default, then on', () => {
    expect(
      browserToolsOn({ browserToolsEnabled: true }, { browserToolsDefaultEnabled: false }),
    ).toBe(true);
    expect(browserToolsOn({}, { browserToolsDefaultEnabled: false })).toBe(false);
    expect(browserToolsOn({}, {})).toBe(true);
  });
});
