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

/**
 * Where a case of a Finalize QA plan comes from: `approved` before the build as an
 * acceptance case, or written for the `diff` of the finished change.
 */
export const FINALIZE_QA_CASE_ORIGINS = ['approved', 'diff'] as const;
export type FinalizeQaCaseOrigin = (typeof FINALIZE_QA_CASE_ORIGINS)[number];

export type FinalizeQaLimitKey = keyof typeof FINALIZE_QA_LIMITS;

/** Stored project setting; every field optional, as in projects.json. */
export interface FinalizeQaSettings {
  mode?: FinalizeQaMode;
  maxCases?: number;
  maxFixRounds?: number;
  timeoutMinutes?: number;
  /**
   * The project says its QA environment runs on data like production's: a
   * restored snapshot, or data generated at that scale.
   */
  productionLikeData?: boolean;
}

/** A `finalizeQa` PATCH body: the fields to change, plus what is not stored. */
export interface FinalizeQaPatch extends FinalizeQaSettings {
  /** Turn QA on although the readiness check does not allow it. Only for people. */
  overrideReadiness?: boolean;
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
 * `failed`: a case failed twice, or the app did not boot at this commit.
 * `not_verified`: no failure was seen, but QA could not finish either.
 * `skipped`: the project's setup rules QA out for this run.
 */
export type FinalizeQaOutcomeStatus = (typeof FINALIZE_QA_OUTCOME_STATUSES)[number];

export const FINALIZE_QA_CASE_RESULTS = [
  'passed',
  'flaky',
  'withdrawn',
  'failed',
  'upheld',
  'not_verified',
] as const;

/**
 * What a case came to over its attempts (`judgeQaCase` in
 * `server/finalize/qa-verdict-policy.ts`). Only `failed` and `upheld` are failures.
 * `flaky`: failed, then passed in the same environment.
 * `withdrawn`: a finding the session agent disputed, and QA no longer sees it.
 * `upheld`: QA tested a disputed finding again and still sees it.
 */
export type FinalizeQaCaseResult = (typeof FINALIZE_QA_CASE_RESULTS)[number];

/**
 * Why a case is `not_verified`. `blocked`: QA could not carry it out.
 * `not_tested`: QA ended first. `recheck_blocked` and `not_rechecked`: it failed
 * once, and the second attempt could not be carried out or did not happen.
 * `missing_test_data`: it needs records that do not exist, which is not a fault
 * in the change. `login_refused`: the app accepted none of the test accounts that
 * could do it. `login_broken`: the login page or its API did not work, in a
 * project where no login was ever seen working. `missing_data_disputed`: the session agent said the data is
 * there, and QA looked again and still says it is not.
 */
export type FinalizeQaCaseUnverifiedCode =
  | 'blocked'
  | 'missing_test_data'
  | 'missing_data_disputed'
  | 'login_refused'
  | 'login_broken'
  | 'not_tested'
  | 'recheck_blocked'
  | 'not_rechecked';

export interface FinalizeQaCaseAttempt {
  /** The QA run whose result this is; it holds the evidence. */
  qaRunId: string;
  /** Null when the run ended before it reached the case. */
  verdict: 'pass' | 'fail' | 'needs_change' | 'blocked' | null;
}

/** Whether test data is what kept QA from the case, disputed or not. */
export function lacksFinalizeQaTestData(c: Pick<FinalizeQaCaseOutcome, 'reasonCode'>): boolean {
  return c.reasonCode === 'missing_test_data' || c.reasonCode === 'missing_data_disputed';
}

/** Whether QA could not sign in for the case. */
export function lacksFinalizeQaLogin(c: Pick<FinalizeQaCaseOutcome, 'reasonCode'>): boolean {
  return c.reasonCode === 'login_refused' || c.reasonCode === 'login_broken';
}

/** Both sides of a disputed finding, shortened. */
export interface FinalizeQaCaseDispute {
  /** What QA had reported. */
  finding: string;
  /** The session agent's argument. */
  reason: string;
  /** What QA said after testing again. Empty when it did not get that far. */
  answer: string;
}

export interface FinalizeQaCaseOutcome {
  caseId: string;
  /** 1-based position in the plan; the same in every round. */
  number: number;
  title: string;
  result: FinalizeQaCaseResult;
  /** Set when `result` is `not_verified`. */
  reasonCode: FinalizeQaCaseUnverifiedCode | null;
  /** Label of the test account that could not sign in, with a `login_*` code. */
  account?: string | null;
  /** Oldest first; a second one only after a failure. */
  attempts: FinalizeQaCaseAttempt[];
  dispute: FinalizeQaCaseDispute | null;
}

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
  /** Stable code, e.g. a skip code. Null for a plain pass. */
  reasonCode: string | null;
  /** The same as a sentence for a person. */
  reason: string | null;
  /**
   * With `failed`: QA itself also broke before it was through, and why. The
   * failures were confirmed before that, so they still count.
   */
  qaFault?: string | null;
  planId: string | null;
  /** The QA run that tested every case. */
  qaRunId: string | null;
  /** The QA run that tried the failing cases again in the same environment. */
  recheckQaRunId?: string | null;
  /** Per case, in plan order. Absent when no case was judged. */
  cases?: FinalizeQaCaseOutcome[];
  /** `finalize_qa_environments.id`; its row keeps the boot log. */
  environmentId: string | null;
  /** The run's loop round. */
  round: number;
  /** QA fix turns sent so far, over the run and its infra retries. */
  fixRounds?: number;
  /** Epoch ms. */
  recordedAt: number;
}

/**
 * Outcome codes that mean Agent Hub itself failed: an exception in the stage,
 * while drafting the cases, or while starting the QA agent. Or that the engine
 * of the QA agent kept failing (`qa_agent_failed`).
 */
const HUB_FAULT_CODES: ReadonlySet<string> = new Set([
  'error',
  'drafting_unexpected',
  'spawn_failed',
  'qa_agent_failed',
]);

/** Whether QA ended over a fault in Agent Hub, which says nothing about the change. */
export function isFinalizeQaHubFault(
  outcome: Pick<FinalizeQaOutcome, 'status' | 'reasonCode'>,
): boolean {
  return outcome.status === 'not_verified' && HUB_FAULT_CODES.has(outcome.reasonCode ?? '');
}

/** The outcome's reason, which for a fault in Agent Hub says whose fault it is. */
export function finalizeQaReason(
  outcome: Pick<FinalizeQaOutcome, 'status' | 'reasonCode' | 'reason'>,
): string | null {
  if (!isFinalizeQaHubFault(outcome)) return outcome.reason;
  const error = outcome.reason ? ` The error: ${outcome.reason}` : '';
  return `An error inside Agent Hub stopped QA before it was done. That is not a fault in this change, which was not fully tested.${error}`;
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

/** Setup problems that keep QA from running whatever the run or the mode. */
export type FinalizeQaGapCode = Extract<
  FinalizeQaSkipCode,
  'preview_config_unreadable' | 'no_environment' | 'no_qa_agent' | 'browser_tools_off'
>;

export interface FinalizeQaGap {
  code: FinalizeQaGapCode;
  message: string;
}

/**
 * `GET /api/projects/:projectId/finalize/qa-setup`: could Finalize QA run on
 * the default branch as it is now? Independent of the saved mode.
 */
export interface FinalizeQaSetupWire {
  /** The branch that was checked. Null when the project has no readable repo. */
  branch: string | null;
  /** What QA would boot. Null when nothing is set up, or it is unknown. */
  environment: FinalizeQaEnvironmentSource | null;
  /** Everything missing, in the order a run would report it. Empty: QA can run. */
  gaps: FinalizeQaGap[];
  /** Why the preview settings could not be read, when their content is the reason. */
  configError: string | null;
}

export function isWithinFinalizeQaLimit(key: FinalizeQaLimitKey, value: unknown): value is number {
  const { min, max } = FINALIZE_QA_LIMITS[key];
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** A stored limit, or its default when missing or out of range. */
export function finalizeQaLimit(
  settings: FinalizeQaSettings | null | undefined,
  key: FinalizeQaLimitKey,
): number {
  const value = settings?.[key];
  return isWithinFinalizeQaLimit(key, value) ? value : FINALIZE_QA_LIMITS[key].default;
}

/** The stored mode. Missing or unknown reads as `off`. */
export function finalizeQaMode(settings: FinalizeQaSettings | null | undefined): FinalizeQaMode {
  const mode = settings?.mode;
  return mode && FINALIZE_QA_MODES.includes(mode) ? mode : 'off';
}
