/**
 * What Finalize does when the base-drift gate finds the base branch moved
 * onto ground this branch also touches (see base-drift.ts).
 *
 * The gate's default answer, a full rebase + review + every ci.yaml job, is
 * correct but expensive: on a project with a 40-minute E2E suite, every
 * overlapping merge on main throws that whole pipeline away. Projects pick a
 * trade-off with `Project.baseDrift.mode`:
 *
 *   - `full` (default): re-run everything. Same as before this setting existed.
 *   - `fast`: rebase and re-run the jobs the new base commits can affect. The
 *     rest keep their passing result from the previous round: `reuseJobs`, and
 *     what the repo's base-drift rules allow (base-drift-rules.ts). The approval
 *     is kept too when the rebase left the branch's own diff unchanged.
 *     Escalates to `full` when the overlap is the risky kind: the same file
 *     changed on both sides, or overlapping changes under a hazard path such as
 *     a migrations directory (two branches each adding a migration off the same
 *     parent is the failure that motivated the gate). Files the rules list as
 *     registries are not risky: overlap in them alone re-runs only the jobs
 *     that check them.
 *   - `off`: accept the risk and push without re-validating.
 *
 * The same overlap check guards native PR merges (native-pr/merge-drift.ts),
 * because a PR can wait hours between push and merge. Two settings decide how
 * that clears without a human:
 *
 *   - `mergeCheckJobs`: ci.yaml jobs to run on the exact commit the merge
 *     would create (current base + PR). Passing them lets the merge proceed.
 *   - `autoUpdatePrs`: when the base moves onto an open PR's files, update
 *     the PR branch right away so its checks re-run against the new base.
 */

import { overlappingGround, type BaseDriftOutcome } from './base-drift.js';
import { BASE_DRIFT_RULES_PATH, type BaseDriftRules } from './base-drift-rules.js';
import { matchesAnyGlob } from './flake-recovery.js';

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
  reuseJobs?: string[];
  hazardPaths?: string[];
  mergeCheckJobs?: string[];
  autoUpdatePrs?: boolean;
}

export interface BaseDriftPolicy {
  mode: BaseDriftMode;
  reuseJobs: string[];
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
  const reuseJobs = cleanList(settings?.reuseJobs);
  const hazardPaths = Array.isArray(settings?.hazardPaths)
    ? cleanList(settings.hazardPaths)
    : [...DEFAULT_BASE_DRIFT_HAZARD_PATHS];
  const mergeCheckJobs = cleanList(settings?.mergeCheckJobs);
  const autoUpdatePrs = settings?.autoUpdatePrs === true;
  return { mode, reuseJobs, hazardPaths, mergeCheckJobs, autoUpdatePrs };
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
      reason: 'policy_full' | 'same_file' | 'hazard_path' | 'rules_changed' | 'no_reuse_jobs';
      detail: string;
      /**
       * Why `fast` mode re-runs every job this time, worded for the timeline.
       * Absent under `full`, where re-running everything is the setting.
       */
      fastFallbackNote?: string;
    }
  | {
      kind: 'rerun_fast';
      /** May this job instance keep a passing result from the previous round? */
      keeps: (jobId: string, matrix: Record<string, string>) => boolean;
      detail: string;
    };

/** May the approval stand after this re-run's rebase, if the branch's diff did not change? */
export function approvalMayStand(action: BaseDriftAction): boolean {
  return (
    action.kind === 'rerun_fast' ||
    (action.kind === 'rerun_full' && action.reason === 'no_reuse_jobs')
  );
}

type StaleOutcome = Extract<BaseDriftOutcome, { kind: 'stale' }>;

/** Is `path` on ground listed in `overlap` (exact file, or under an overlapping directory)? */
function onOverlap(path: string, overlap: ReadonlySet<string>): boolean {
  if (overlap.has(path)) return true;
  const i = path.lastIndexOf('/');
  return i !== -1 && overlap.has(`${path.slice(0, i)}/`);
}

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

  const registries = rules?.registries ?? [];
  const isCode = (path: string): boolean => !registries.some((r) => r.path === path);
  const baseCode = outcome.basePaths.filter(isCode);
  const branchCode = outcome.branchPaths.filter(isCode);
  const codeOverlap =
    registries.length > 0 ? overlappingGround(baseCode, branchCode) : outcome.overlap;

  // Directory entries carry a trailing slash; anything else is a file both
  // sides changed.
  const sameFiles = codeOverlap.filter((entry) => !entry.endsWith('/'));
  if (sameFiles.length > 0) {
    return {
      kind: 'rerun_full',
      reason: 'same_file',
      detail: `base and branch both changed ${sameFiles.slice(0, 5).join(', ')}; full re-run`,
      fastFallbackNote: fastFallbackNote(
        `the base branch and this branch both changed ${summarizePaths(sameFiles)}`,
      ),
    };
  }

  const overlap = new Set(codeOverlap);
  const hazardHits = [...new Set([...baseCode, ...branchCode])]
    .filter((path) => onOverlap(path, overlap))
    .filter((path) => matchesAnyGlob(path, policy.hazardPaths))
    .sort();
  if (hazardHits.length > 0) {
    return {
      kind: 'rerun_full',
      reason: 'hazard_path',
      detail: `overlap touches hazard path ${hazardHits.slice(0, 5).join(', ')}; full re-run`,
      fastFallbackNote: fastFallbackNote(
        `the overlapping changes touch ${summarizePaths(hazardHits)}`,
      ),
    };
  }

  const touched = new Set([...outcome.basePaths, ...outcome.branchPaths]);
  const registryJobs = new Set(
    registries.filter((r) => touched.has(r.path)).flatMap((r) => r.jobs),
  );
  if (codeOverlap.length === 0) {
    // The rest of what landed shares no ground with this branch, which on its
    // own would not have re-run anything.
    return {
      kind: 'rerun_fast',
      keeps: (jobId) => !registryJobs.has(jobId),
      detail:
        `base and branch overlap only in registry files; re-running only ` +
        `${[...registryJobs].sort().join(', ')}`,
    };
  }

  const unaffected = (rules?.jobs ?? []).filter(
    (rule) => !baseCode.some((path) => matchesAnyGlob(path, rule.inputs)),
  );
  if (policy.reuseJobs.length === 0 && unaffected.length === 0) {
    return {
      kind: 'rerun_full',
      reason: 'no_reuse_jobs',
      detail: 'no job can keep its result; full re-run',
      fastFallbackNote: fastFallbackNote(
        rules?.jobs.length
          ? 'the new base commits touch files every job reads'
          : 'no jobs are set to keep their earlier result',
      ),
    };
  }
  return {
    kind: 'rerun_fast',
    keeps: (jobId, matrix) =>
      !registryJobs.has(jobId) &&
      (policy.reuseJobs.includes(jobId) ||
        unaffected.some(
          (rule) =>
            rule.job === jobId &&
            Object.entries(rule.matrix ?? {}).every(([name, value]) => matrix[name] === value),
        )),
    detail: `${outcome.detail}; re-running the checks the new base commits can affect`,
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
  for (const key of ['reuseJobs', 'hazardPaths', 'mergeCheckJobs'] as const) {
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
