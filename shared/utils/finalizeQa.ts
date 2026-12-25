/**
 * Finalize QA: the values and copy behind the `finalizeQa` project setting,
 * shared by the server (`server/finalize/qa-gate-policy.ts`) and the clients.
 */

export const FINALIZE_QA_MODES = ['off', 'advisory', 'required'] as const;

/**
 * `advisory`: failing cases go back to the session as fix turns, and the push
 * is never withheld. `required`: automated push and merge also wait for a pass.
 */
export type FinalizeQaMode = (typeof FINALIZE_QA_MODES)[number];

/** Mode to save when a person turns Finalize QA on without choosing one. */
export const FINALIZE_QA_ENABLED_DEFAULT_MODE: FinalizeQaMode = 'advisory';

/** Default and inclusive bounds for each numeric field. */
export const FINALIZE_QA_LIMITS = {
  maxCases: { default: 8, min: 1, max: 50 },
  /** 0 reports failures without dispatching a fix turn. */
  maxFixRounds: { default: 3, min: 0, max: 10 },
  /** The QA run only. Environment boot is limited by its own config. */
  timeoutMinutes: { default: 30, min: 1, max: 180 },
} as const;

export type FinalizeQaLimitKey = keyof typeof FINALIZE_QA_LIMITS;

/** Stored project setting; every field optional, as in projects.json. */
export interface FinalizeQaSettings {
  mode?: FinalizeQaMode;
  maxCases?: number;
  maxFixRounds?: number;
  timeoutMinutes?: number;
}

/**
 * What the QA environment boots from: the `preview:` compose stack in
 * deploy.yaml (or saved Deployments settings), or `prEnv.devServer`.
 */
export type FinalizeQaEnvironmentSource = 'preview' | 'dev_server';

/** Why a Finalize run has no QA stage, as a plain sentence per stable code. */
export const FINALIZE_QA_SKIP_MESSAGES = {
  mode_off: 'QA in Finalize is turned off for this project.',
  review_only_run: 'This run only reviews the code, so QA does not run.',
  preview_config_unreadable:
    'The preview settings for this commit could not be read, so QA has no environment to test.',
  no_environment:
    'This project has no preview stack or dev server set up, so QA has no app to test.',
  no_qa_agent: 'This project has no QA agent.',
  browser_tools_off: 'Browser tools are turned off for the QA agent.',
} as const;

export type FinalizeQaSkipCode = keyof typeof FINALIZE_QA_SKIP_MESSAGES;

export interface FinalizeQaSkipReason {
  code: FinalizeQaSkipCode;
  message: string;
}

export const FINALIZE_QA_OUTCOME_STATUSES = [
  'passed',
  'failed',
  'nothing_to_test',
  'not_verified',
  'skipped',
] as const;

/**
 * `failed`: a case failed, or the app did not boot at this commit.
 * `not_verified`: no failure was seen, but QA could not finish either.
 * `skipped`: the project's setup rules QA out for this run.
 */
export type FinalizeQaOutcomeStatus = (typeof FINALIZE_QA_OUTCOME_STATUSES)[number];

/** Result of a Finalize run's QA stage, stored as JSON in `finalize_runs.qa_outcome`. */
export interface FinalizeQaOutcome {
  status: FinalizeQaOutcomeStatus;
  /** The project's mode when the run started. */
  mode: Exclude<FinalizeQaMode, 'off'>;
  /** The commit this outcome counts for. */
  headSha: string;
  /** The commit QA ran on. Differs from `headSha` when a pass was kept over a rebase. */
  testedHeadSha: string;
  /** Merge base of `testedHeadSha` with the target branch. */
  testedBaseSha: string | null;
  /** Stable code behind every status but `passed`, e.g. a skip code. */
  reasonCode: string | null;
  /** The same as a sentence for a person. */
  reason: string | null;
  planId: string | null;
  qaRunId: string | null;
  /** `finalize_qa_environments.id`; its row keeps the boot log. */
  environmentId: string | null;
  /** The run's loop round. */
  round: number;
  /** QA fix turns sent so far, over the run and its infra retries. */
  fixRounds?: number;
  /** Epoch ms. */
  recordedAt: number;
}

/** Read a stored outcome. Null when there is none or it is not one. */
export function parseFinalizeQaOutcome(raw: string | null | undefined): FinalizeQaOutcome | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<FinalizeQaOutcome> | null;
    if (!value || typeof value !== 'object') return null;
    if (!FINALIZE_QA_OUTCOME_STATUSES.includes(value.status as FinalizeQaOutcomeStatus))
      return null;
    if (value.mode !== 'advisory' && value.mode !== 'required') return null;
    if (typeof value.headSha !== 'string' || !value.headSha) return null;
    return value as FinalizeQaOutcome;
  } catch {
    return null;
  }
}
