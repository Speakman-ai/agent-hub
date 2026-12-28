/**
 * Form helpers for the `baseDrift` project setting editors (web
 * CiRunsSection, mobile Runners screen). The server validates the PATCH in
 * `server/finalize/base-drift-policy.ts`.
 */

export type BaseDriftMode = 'full' | 'fast' | 'off';

export const BASE_DRIFT_OPTIONS: ReadonlyArray<{ value: BaseDriftMode; label: string }> = [
  { value: 'full', label: 'Full: re-run review and every job' },
  { value: 'fast', label: 'Fast: after an automatic registry merge, re-run only its checks' },
  { value: 'off', label: 'Off: push without re-running' },
];

export const DEFAULT_BASE_DRIFT_HAZARD_PATHS: readonly string[] = [
  '**/migrations/**',
  '**/db/migrate/**',
];

export interface BaseDriftSettingsValue {
  mode?: string;
  hazardPaths?: string[];
  mergeCheckJobs?: string[];
  autoUpdatePrs?: boolean;
}

/** The editable text fields, as comma-separated strings. */
export interface BaseDriftForm {
  hazardText: string;
  mergeCheckText: string;
}

export function baseDriftMode(value: BaseDriftSettingsValue | null | undefined): BaseDriftMode {
  return value?.mode === 'fast' || value?.mode === 'off' ? value.mode : 'full';
}

export function splitBaseDriftList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function baseDriftFormFromSettings(
  value: BaseDriftSettingsValue | null | undefined,
): BaseDriftForm {
  return {
    hazardText: (Array.isArray(value?.hazardPaths)
      ? value.hazardPaths
      : DEFAULT_BASE_DRIFT_HAZARD_PATHS
    ).join(', '),
    mergeCheckText: (value?.mergeCheckJobs ?? []).join(', '),
  };
}

export function baseDriftFormDirty(
  form: BaseDriftForm,
  value: BaseDriftSettingsValue | null | undefined,
): boolean {
  const stored = baseDriftFormFromSettings(value);
  return form.hazardText !== stored.hazardText || form.mergeCheckText !== stored.mergeCheckText;
}

/** PATCH body for the list fields the form edits. */
export function baseDriftListsPatch(form: BaseDriftForm): {
  hazardPaths: string[];
  mergeCheckJobs: string[];
} {
  return {
    hazardPaths: splitBaseDriftList(form.hazardText),
    mergeCheckJobs: splitBaseDriftList(form.mergeCheckText),
  };
}

export const BASE_DRIFT_TITLE = 'When main collides with a branch during checks';

export const BASE_DRIFT_INTRO =
  'A collision is a git conflict, or both sides changing the same folder under a path below. ' +
  'Anything else merges without waiting or re-running, even in a shared file. A clean merge can ' +
  'still break behavior; CI on push to main catches that after the merge, so turn it on. The ' +
  'same check runs again when a PR merges.';

export const HAZARD_PATHS_LABEL = 'Folders where any two changes collide';

export const HAZARD_PATHS_HINT =
  'Globs, comma separated. For files that merge cleanly but cannot coexist, like two migrations ' +
  'added off the same parent.';

export const AUTO_UPDATE_LABEL = 'Update open PRs when main collides with them';

export const MERGE_CHECK_HINT =
  'When main collides with a PR after it passed, these ci.yaml jobs run on the PR ' +
  'combined with the current main before it merges, and the merge finishes on its own if ' +
  'they pass. With none listed, the PR has to be updated first. Comma separated.';

export const AUTO_UPDATE_HINT =
  'When main collides with an open PR, update the PR branch right away so its ' +
  "checks run against the new main. Each update re-runs the PR's full CI.";
