/**
 * What Finalize does when the base-drift gate finds that the moved base branch
 * collides with this branch (see base-drift.ts for what a collision is).
 *
 * `Project.baseDrift.mode` decides what a collision costs. What counts as one
 * is the same in both re-running modes: a base that merges cleanly outside the
 * hazard paths never re-runs anything.
 *
 *   - `full` (default): re-run review and every job.
 *   - `fast`: the same, except when registry files the Hub merged by itself
 *     (base-drift-rules.ts) were all that conflicted. Then the approval stands
 *     and only the jobs that check those files run again.
 *   - `off`: accept the risk and push without re-validating.
 *
 * The same check guards native PR merges (native-pr/merge-drift.ts),
 * because a PR can wait hours between push and merge. Two settings decide how
 * that clears without a human:
 *
 *   - `mergeCheckJobs`: ci.yaml jobs to run on the exact commit the merge
 *     would create (current base + PR). Passing them lets the merge proceed.
 *   - `autoUpdatePrs`: when the moved base collides with an open PR, update
 *     the PR branch right away so its checks re-run against the new base.
 */

import type { BaseDriftOutcome } from './base-drift.js';
import { BASE_DRIFT_RULES_PATH, type BaseDriftRules } from './base-drift-rules.js';

export { jobInstanceKey } from './job-instance-key.js';

export const BASE_DRIFT_MODES = ['full', 'fast', 'off'] as const;
export type BaseDriftMode = (typeof BASE_DRIFT_MODES)[number];

/** Hazard globs applied when a project has not set its own list. */
export const DEFAULT_BASE_DRIFT_HAZARD_PATHS: readonly string[] = [
  '**/migrations/**',
  '**/db/migrate/**',
];

/** Project-level config as stored in projects.json. Every field is optional. */
export interface BaseDriftSettings {
  mode?: BaseDriftMode;
  hazardPaths?: string[];
  mergeCheckJobs?: string[];
  autoUpdatePrs?: boolean;
}

export interface BaseDriftPolicy {
  mode: BaseDriftMode;
  hazardPaths: string[];
  mergeCheckJobs: string[];
  autoUpdatePrs: boolean;
}

export function isBaseDriftMode(value: unknown): value is BaseDriftMode {
  return typeof value === 'string' && (BASE_DRIFT_MODES as readonly string[]).includes(value);
}

/** Fill defaults; an unknown mode reads as `full` so a bad value never relaxes the gate. */
export function resolveBaseDriftPolicy(
  settings: BaseDriftSettings | null | undefined,
): BaseDriftPolicy {
  const mode = isBaseDriftMode(settings?.mode) ? settings.mode : 'full';
  const hazardPaths = Array.isArray(settings?.hazardPaths)
    ? cleanList(settings.hazardPaths)
    : [...DEFAULT_BASE_DRIFT_HAZARD_PATHS];
  const mergeCheckJobs = cleanList(settings?.mergeCheckJobs);
  const autoUpdatePrs = settings?.autoUpdatePrs === true;
  return { mode, hazardPaths, mergeCheckJobs, autoUpdatePrs };
}

function cleanList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export type BaseDriftAction =
  | { kind: 'proceed'; detail: string }
  | {
      kind: 'rerun_full';
      reason: 'policy_full' | 'conflict' | 'hazard_path' | 'rules_changed';
      detail: string;
      /**
       * Why `fast` mode re-runs every job this time, worded for the timeline.
       * Absent under `full`, where re-running everything is the setting.
       */
      fastFallbackNote?: string;
    }
  | {
      kind: 'rerun_fast';
      /** May this job keep a passing result from the previous round? */
      keeps: (jobId: string) => boolean;
      detail: string;
    };

type StaleOutcome = Extract<BaseDriftOutcome, { kind: 'stale' }>;

/** Decide how a stale base-drift outcome should be handled under `policy`. */
export function decideBaseDriftAction(
  outcome: StaleOutcome,
  policy: BaseDriftPolicy,
  rules: BaseDriftRules | null = null,
): BaseDriftAction {
  if (policy.mode === 'off') {
    return {
      kind: 'proceed',
      detail: `base drift policy is off; pushing without re-validation (${outcome.detail})`,
    };
  }
  if (policy.mode === 'full') {
    return { kind: 'rerun_full', reason: 'policy_full', detail: outcome.detail };
  }
  if (rules && outcome.basePaths.includes(BASE_DRIFT_RULES_PATH)) {
    return {
      kind: 'rerun_full',
      reason: 'rules_changed',
      detail: `the base branch changed ${BASE_DRIFT_RULES_PATH}; full re-run`,
      fastFallbackNote: fastFallbackNote(`the base branch changed ${BASE_DRIFT_RULES_PATH}`),
    };
  }

  if (outcome.cause === 'hazard_path') {
    return {
      kind: 'rerun_full',
      reason: 'hazard_path',
      detail: `both sides changed hazard path ${outcome.overlap.slice(0, 5).join(', ')}; full re-run`,
      fastFallbackNote: fastFallbackNote(
        `the base branch and this branch both changed ${summarizePaths(outcome.overlap)}`,
      ),
    };
  }
  if (outcome.cause !== 'registry') {
    return {
      kind: 'rerun_full',
      reason: 'conflict',
      detail: `base and branch conflict in ${outcome.overlap.slice(0, 5).join(', ')}; full re-run`,
      fastFallbackNote: fastFallbackNote(
        `the base branch and this branch conflict in ${summarizePaths(outcome.overlap)}`,
      ),
    };
  }

  const jobs = new Set(
    (rules?.registries ?? [])
      .filter((r) => outcome.overlap.includes(r.path))
      .flatMap((r) => r.jobs),
  );
  return {
    kind: 'rerun_fast',
    keeps: (jobId) => !jobs.has(jobId),
    detail:
      'base and branch conflict only in registry files; re-running only ' +
      `${[...jobs].sort().join(', ') || 'nothing'}`,
  };
}

/** Timeline copy for a `fast` round that re-runs every job anyway. */
export function fastFallbackNote(why: string): string {
  return `Fast mode re-ran every job: ${why}.`;
}

function summarizePaths(paths: string[]): string {
  const shown = paths.slice(0, 3).join(', ');
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

const MAX_LIST_ENTRIES = 50;
const MAX_ENTRY_LENGTH = 200;

/**
 * Validate a `PATCH /api/projects/:projectId` `baseDrift` body. `null` clears
 * the setting; an object merges the fields it carries over the stored value.
 */
export function parseBaseDriftPatch(
  raw: unknown,
): { ok: true; value: BaseDriftSettings | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'baseDrift must be an object or null' };
  }
  const body = raw as Record<string, unknown>;
  const next: BaseDriftSettings = {};
  if (body.mode !== undefined) {
    if (!isBaseDriftMode(body.mode)) {
      return { ok: false, error: `baseDrift.mode must be one of ${BASE_DRIFT_MODES.join(', ')}` };
    }
    next.mode = body.mode;
  }
  if (body.autoUpdatePrs !== undefined) {
    if (typeof body.autoUpdatePrs !== 'boolean') {
      return { ok: false, error: 'baseDrift.autoUpdatePrs must be a boolean' };
    }
    next.autoUpdatePrs = body.autoUpdatePrs;
  }
  for (const key of ['hazardPaths', 'mergeCheckJobs'] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.length > MAX_LIST_ENTRIES ||
      value.some((v) => typeof v !== 'string' || v.length > MAX_ENTRY_LENGTH)
    ) {
      return {
        ok: false,
        error: `baseDrift.${key} must be a list of at most ${MAX_LIST_ENTRIES} strings`,
      };
    }
    next[key] = cleanList(value);
  }
  return { ok: true, value: next };
}
