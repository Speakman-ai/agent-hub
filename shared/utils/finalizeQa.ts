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
