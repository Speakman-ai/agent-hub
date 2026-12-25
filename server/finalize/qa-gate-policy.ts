/**
 * Project setting for the Finalize QA stage, and the decision whether a run
 * gets one.
 *
 * Everything here is pure. Whether the commit declares a `preview:` block
 * needs git and the saved Deployments settings, so the caller looks it up with
 * `probePreviewConfigAtSha` and passes the answer in.
 */

import { effectiveBrowserToolsEnabled } from '../browser-agent-settings.js';
import { isDevServerConfigured } from '../dev-server-config.js';
import type { PreviewConfigProbe } from '../preview/pr-environment-config.js';
import type { Agent, FinalizeRunMode, Project } from '../types.js';
import {
  FINALIZE_QA_LIMITS,
  FINALIZE_QA_MODES,
  FINALIZE_QA_SKIP_MESSAGES,
  type FinalizeQaEnvironmentSource,
  type FinalizeQaLimitKey,
  type FinalizeQaMode,
  type FinalizeQaSettings,
  type FinalizeQaSkipCode,
  type FinalizeQaSkipReason,
} from '../../shared/utils/finalizeQa.js';

export type FinalizeQaPolicy = Required<FinalizeQaSettings>;

export function isFinalizeQaMode(value: unknown): value is FinalizeQaMode {
  return typeof value === 'string' && (FINALIZE_QA_MODES as readonly string[]).includes(value);
}

function isWithinLimit(key: FinalizeQaLimitKey, value: unknown): value is number {
  const { min, max } = FINALIZE_QA_LIMITS[key];
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/**
 * Fill defaults. A missing or unknown mode reads as `off`, so saving only the
 * limits never turns QA on. An out-of-range number reads as its default.
 */
export function resolveFinalizeQaPolicy(
  settings: FinalizeQaSettings | null | undefined,
): FinalizeQaPolicy {
  const limit = (key: FinalizeQaLimitKey): number => {
    const value = settings?.[key];
    return isWithinLimit(key, value) ? value : FINALIZE_QA_LIMITS[key].default;
  };
  return {
    mode: isFinalizeQaMode(settings?.mode) ? settings.mode : 'off',
    maxCases: limit('maxCases'),
    maxFixRounds: limit('maxFixRounds'),
    timeoutMinutes: limit('timeoutMinutes'),
  };
}

export interface FinalizeQaDecisionInput {
  project: Pick<Project, 'finalizeQa' | 'prEnv' | 'browserToolsDefaultEnabled'>;
  runMode: FinalizeRunMode;
  /** Does the commit under test declare a preview stack? */
  previewConfig: PreviewConfigProbe;
  /** From `findProjectQaAgent`. */
  qaAgent: Pick<Agent, 'browserToolsEnabled'> | null;
}

export type FinalizeQaDecision =
  | { kind: 'run'; policy: FinalizeQaPolicy; environment: FinalizeQaEnvironmentSource }
  | { kind: 'skip'; policy: FinalizeQaPolicy; reason: FinalizeQaSkipReason };

/** Whether this Finalize run gets a QA stage, and which config it boots from. */
export function decideFinalizeQa(input: FinalizeQaDecisionInput): FinalizeQaDecision {
  const { project, runMode, previewConfig, qaAgent } = input;
  const policy = resolveFinalizeQaPolicy(project.finalizeQa);
  const skip = (code: FinalizeQaSkipCode): FinalizeQaDecision => ({
    kind: 'skip',
    policy,
    reason: { code, message: FINALIZE_QA_SKIP_MESSAGES[code] },
  });

  if (policy.mode === 'off') return skip('mode_off');
  if (runMode === 'review') return skip('review_only_run');
  // The dev server is the fallback only when there is known to be no preview
  // stack; guessing could test a different app than the one the commit declares.
  if (previewConfig === 'unresolved') return skip('preview_config_unreadable');
  const hasPreview = previewConfig === 'present';
  if (!hasPreview && !isDevServerConfigured(project.prEnv?.devServer)) {
    return skip('no_environment');
  }
  if (!qaAgent) return skip('no_qa_agent');
  if (!effectiveBrowserToolsEnabled(qaAgent, project)) return skip('browser_tools_off');
  return { kind: 'run', policy, environment: hasPreview ? 'preview' : 'dev_server' };
}

/**
 * Validate a `PATCH /api/projects/:projectId` `finalizeQa` body. `null` clears
 * the setting; an object merges the fields it carries over the stored value.
 */
export function parseFinalizeQaPatch(
  raw: unknown,
): { ok: true; value: FinalizeQaSettings | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'finalizeQa must be an object or null' };
  }
  const body = raw as Record<string, unknown>;
  const next: FinalizeQaSettings = {};
  if (body.mode !== undefined) {
    if (!isFinalizeQaMode(body.mode)) {
      return { ok: false, error: `finalizeQa.mode must be one of ${FINALIZE_QA_MODES.join(', ')}` };
    }
    next.mode = body.mode;
  }
  for (const key of ['maxCases', 'maxFixRounds', 'timeoutMinutes'] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (!isWithinLimit(key, value)) {
      const { min, max } = FINALIZE_QA_LIMITS[key];
      return {
        ok: false,
        error: `finalizeQa.${key} must be a whole number from ${min} to ${max}`,
      };
    }
    next[key] = value;
  }
  return { ok: true, value: next };
}
