import {
  FINALIZE_QA_ENABLED_DEFAULT_MODE,
  FINALIZE_QA_LIMITS,
  FINALIZE_QA_SKIP_MESSAGES,
} from '../../shared/utils/finalizeQa.js';
import {
  decideFinalizeQa,
  parseFinalizeQaPatch,
  resolveFinalizeQaPolicy,
  type FinalizeQaDecisionInput,
} from './qa-gate-policy.js';
import type { Project } from '../types.js';

const DEFAULTS = { mode: 'off', maxCases: 8, maxFixRounds: 3, timeoutMinutes: 30 };
const LIMIT_KEYS = ['maxCases', 'maxFixRounds', 'timeoutMinutes'] as const;

describe('resolveFinalizeQaPolicy', () => {
  it('is off with the default limits when nothing is stored', () => {
    expect(resolveFinalizeQaPolicy(undefined)).toEqual(DEFAULTS);
    expect(resolveFinalizeQaPolicy(null)).toEqual(DEFAULTS);
  });

  it('stays off when only limits are stored or the mode is unknown', () => {
    expect(resolveFinalizeQaPolicy({ maxCases: 4 })).toEqual({ ...DEFAULTS, maxCases: 4 });
    expect(resolveFinalizeQaPolicy({ mode: 'strict' as never }).mode).toBe('off');
  });

  it('keeps stored values', () => {
    const stored = { mode: 'required', maxCases: 12, maxFixRounds: 0, timeoutMinutes: 45 } as const;
    expect(resolveFinalizeQaPolicy(stored)).toEqual(stored);
  });

  it.each(LIMIT_KEYS)('reads an invalid stored %s as its default', (key) => {
    const { min, max, default: fallback } = FINALIZE_QA_LIMITS[key];
    for (const bad of [min - 1, max + 1, min + 0.5, NaN, '5']) {
      expect(resolveFinalizeQaPolicy({ [key]: bad as number })[key]).toBe(fallback);
    }
  });

  it('turns on as advisory by default', () => {
    expect(FINALIZE_QA_ENABLED_DEFAULT_MODE).toBe('advisory');
  });
});

describe('parseFinalizeQaPatch', () => {
  it('accepts null, an empty object and partial fields', () => {
    expect(parseFinalizeQaPatch(null)).toEqual({ ok: true, value: null });
    expect(parseFinalizeQaPatch({})).toEqual({ ok: true, value: {} });
    expect(parseFinalizeQaPatch({ mode: 'advisory', other: 1 })).toEqual({
      ok: true,
      value: { mode: 'advisory' },
    });
  });

  it.each(LIMIT_KEYS)('enforces inclusive whole-number bounds on %s', (key) => {
    const { min, max } = FINALIZE_QA_LIMITS[key];
    for (const good of [min, max]) {
      expect(parseFinalizeQaPatch({ [key]: good })).toEqual({ ok: true, value: { [key]: good } });
    }
    for (const bad of [min - 1, max + 1, min + 0.5, '5', null]) {
      expect(parseFinalizeQaPatch({ [key]: bad })).toEqual({
        ok: false,
        error: `finalizeQa.${key} must be a whole number from ${min} to ${max}`,
      });
    }
  });

  it('rejects an unknown mode and a non-object', () => {
    expect(parseFinalizeQaPatch({ mode: 'on' })).toEqual({
      ok: false,
      error: 'finalizeQa.mode must be one of off, advisory, required',
    });
    for (const bad of [[], 'advisory', true]) expect(parseFinalizeQaPatch(bad).ok).toBe(false);
  });
});

describe('decideFinalizeQa', () => {
  const prEnv = { devServer: { startCommand: 'npm run dev' } } as Project['prEnv'];

  function decide(over: Partial<FinalizeQaDecisionInput> = {}) {
    return decideFinalizeQa({
      project: { finalizeQa: { mode: 'advisory' } },
      runMode: 'full',
      previewConfig: 'present',
      qaAgent: {},
      ...over,
    });
  }

  it.each(['full', 'checks'] as const)('runs in %s mode against the preview stack', (runMode) => {
    expect(decide({ runMode })).toEqual({
      kind: 'run',
      policy: { ...DEFAULTS, mode: 'advisory' },
      environment: 'preview',
    });
  });

  it('prefers the preview stack and falls back to the dev server', () => {
    const project = { finalizeQa: { mode: 'required' as const }, prEnv };
    expect(decide({ project })).toMatchObject({ kind: 'run', environment: 'preview' });
    expect(decide({ project, previewConfig: 'absent' })).toMatchObject({
      kind: 'run',
      environment: 'dev_server',
    });
  });

  const on = { mode: 'advisory' as const };
  it.each<[keyof typeof FINALIZE_QA_SKIP_MESSAGES, Partial<FinalizeQaDecisionInput>]>([
    ['mode_off', { project: {} }],
    ['mode_off', { project: { finalizeQa: { mode: 'off' } } }],
    ['review_only_run', { runMode: 'review' }],
    [
      'preview_config_unreadable',
      { project: { finalizeQa: on, prEnv }, previewConfig: 'unresolved' },
    ],
    ['no_environment', { previewConfig: 'absent' }],
    [
      'no_environment',
      {
        project: {
          finalizeQa: on,
          prEnv: { devServer: { startCommand: ' ' } } as Project['prEnv'],
        },
        previewConfig: 'absent',
      },
    ],
    ['no_qa_agent', { qaAgent: null }],
    ['browser_tools_off', { qaAgent: { browserToolsEnabled: false } }],
    ['browser_tools_off', { project: { finalizeQa: on, browserToolsDefaultEnabled: false } }],
  ])('skips with %s', (code, over) => {
    expect(decide(over)).toMatchObject({
      kind: 'skip',
      reason: { code, message: FINALIZE_QA_SKIP_MESSAGES[code] },
    });
  });

  it('carries the policy on a skip so callers can tell advisory from required', () => {
    const decision = decide({ project: { finalizeQa: { mode: 'required' } }, qaAgent: null });
    expect(decision).toMatchObject({ kind: 'skip', policy: { mode: 'required' } });
  });
});
