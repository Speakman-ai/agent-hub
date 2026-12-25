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
  finalizeQaLimit,
  finalizeQaMode,
  isWithinFinalizeQaLimit,
  type FinalizeQaEnvironmentSource,
  type FinalizeQaGapCode,
  type FinalizeQaMode,
  type FinalizeQaSettings,
  type FinalizeQaSkipCode,
  type FinalizeQaSkipReason,
} from '../../shared/utils/finalizeQa.js';

export type FinalizeQaPolicy = Required<Omit<FinalizeQaSettings, 'productionLikeData'>>;

export function isFinalizeQaMode(value: unknown): value is FinalizeQaMode {
  return typeof value === 'string' && (FINALIZE_QA_MODES as readonly string[]).includes(value);
}

/**
 * Fill defaults. A missing or unknown mode reads as `off`, so saving only the
 * limits never turns QA on. An out-of-range number reads as its default.
 */
export function resolveFinalizeQaPolicy(
  settings: FinalizeQaSettings | null | undefined,
): FinalizeQaPolicy {
  return {
    mode: finalizeQaMode(settings),
    maxCases: finalizeQaLimit(settings, 'maxCases'),
    maxFixRounds: finalizeQaLimit(settings, 'maxFixRounds'),
    timeoutMinutes: finalizeQaLimit(settings, 'timeoutMinutes'),
  };
}

export interface FinalizeQaSetupInput {
  project: Pick<Project, 'prEnv' | 'browserToolsDefaultEnabled'>;
  /** Does the commit declare a preview stack? */
  previewConfig: PreviewConfigProbe;
  /** From `findProjectQaAgent`. */
  qaAgent: Pick<Agent, 'browserToolsEnabled'> | null;
}

/**
 * What QA would boot at a commit, and everything the project is missing for
 * it. A run is skipped for the first gap; the settings screens list them all.
 */
export function checkFinalizeQaSetup(input: FinalizeQaSetupInput): {
  environment: FinalizeQaEnvironmentSource | null;
  gaps: FinalizeQaGapCode[];
} {
  const { project, previewConfig, qaAgent } = input;
  const gaps: FinalizeQaGapCode[] = [];
  let environment: FinalizeQaEnvironmentSource | null = null;
  // The dev server is the fallback only when there is known to be no preview
  // stack; guessing could test a different app than the one the commit declares.
  if (previewConfig === 'unresolved') gaps.push('preview_config_unreadable');
  else if (previewConfig === 'present') environment = 'preview';
  else if (isDevServerConfigured(project.prEnv?.devServer)) environment = 'dev_server';
  else gaps.push('no_environment');
  if (!qaAgent) gaps.push('no_qa_agent');
  else if (!effectiveBrowserToolsEnabled(qaAgent, project)) gaps.push('browser_tools_off');
  return { environment, gaps };
}

export interface FinalizeQaDecisionInput extends FinalizeQaSetupInput {
  project: Pick<Project, 'finalizeQa' | 'prEnv' | 'browserToolsDefaultEnabled'>;
  runMode: FinalizeRunMode;
}

export type FinalizeQaDecision =
  | { kind: 'run'; policy: FinalizeQaPolicy; environment: FinalizeQaEnvironmentSource }
  | { kind: 'skip'; policy: FinalizeQaPolicy; reason: FinalizeQaSkipReason };

/** Whether this Finalize run gets a QA stage, and which config it boots from. */
export function decideFinalizeQa(input: FinalizeQaDecisionInput): FinalizeQaDecision {
  const { runMode } = input;
  const policy = resolveFinalizeQaPolicy(input.project.finalizeQa);
  const skip = (code: FinalizeQaSkipCode): FinalizeQaDecision => ({
    kind: 'skip',
    policy,
    reason: { code, message: FINALIZE_QA_SKIP_MESSAGES[code] },
  });

  if (policy.mode === 'off') return skip('mode_off');
  if (runMode === 'review') return skip('review_only_run');
  const { environment, gaps } = checkFinalizeQaSetup(input);
  if (gaps.length > 0 || !environment) return skip(gaps[0] ?? 'no_environment');
  return { kind: 'run', policy, environment };
}

/**
 * Validate a `PATCH /api/projects/:projectId` `finalizeQa` body. `null` clears
 * the setting; an object merges the fields it carries over the stored value.
 * `overrideReadiness` is for `qa-readiness-gate.ts` and never stored.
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
    if (!isWithinFinalizeQaLimit(key, value)) {
      const { min, max } = FINALIZE_QA_LIMITS[key];
      return {
        ok: false,
        error: `finalizeQa.${key} must be a whole number from ${min} to ${max}`,
      };
    }
    next[key] = value;
  }
  if (body.productionLikeData !== undefined) {
    if (typeof body.productionLikeData !== 'boolean') {
      return { ok: false, error: 'finalizeQa.productionLikeData must be true or false' };
    }
    next.productionLikeData = body.productionLikeData;
  }
  if (body.overrideReadiness !== undefined && typeof body.overrideReadiness !== 'boolean') {
    return { ok: false, error: 'finalizeQa.overrideReadiness must be true or false' };
  }
  return { ok: true, value: next };
}
