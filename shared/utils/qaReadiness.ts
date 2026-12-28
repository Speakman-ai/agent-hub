/**
 * "Can Finalize QA test this project?" The wire format of
 * `/api/projects/:projectId/qa/readiness` and the words web and mobile use.
 */

/** Lowest first. */
export const QA_READINESS_LEVELS = ['none', 'app_runs', 'testable', 'production_like'] as const;

/**
 * `none`: the app does not start. `app_runs`: it starts, but signing in, a main
 * screen or its data does not work. `testable`: all of it works.
 * `production_like`: testable, on data like production's.
 */
export type QaReadinessLevel = (typeof QA_READINESS_LEVELS)[number];

export const QA_READINESS_LEVEL_LABELS: Record<QaReadinessLevel, string> = {
  none: 'Not ready',
  app_runs: 'App runs',
  testable: 'Testable',
  production_like: 'Production-like',
};

/** In the order they are checked. */
export const QA_READINESS_CHECK_IDS = [
  'boot',
  'seed',
  'sign_in',
  'other_accounts',
  'screens',
  'data',
] as const;
export type QaReadinessCheckId = (typeof QA_READINESS_CHECK_IDS)[number];

export const QA_READINESS_CHECK_LABELS: Record<QaReadinessCheckId, string> = {
  boot: 'The app starts',
  seed: 'The seed ran',
  sign_in: 'The main test account signs in',
  other_accounts: 'Other test accounts sign in',
  screens: 'Main screens load',
  data: 'Main screens show data',
};

/**
 * `skipped`: does not apply to this project, which is fine. `not_checked`: an
 * earlier failure kept it from being tried. `warning`: something to fix that does
 * not keep QA from testing the project.
 */
export const QA_READINESS_CHECK_STATUSES = [
  'passed',
  'failed',
  'warning',
  'skipped',
  'not_checked',
] as const;
export type QaReadinessCheckStatus = (typeof QA_READINESS_CHECK_STATUSES)[number];

/** Why signing in failed, when what the browser recorded says so. */
export type QaSignInBlocker = 'secure_cookie' | 'allow_list' | 'wrong_password' | 'no_account';

export interface QaReadinessCheckResult {
  id: QaReadinessCheckId;
  status: QaReadinessCheckStatus;
  /** What was seen, as a sentence. */
  detail: string;
  /** What to do about it. Set when `status` is `failed` or `warning`. */
  nextStep: string | null;
  /** Only on `sign_in`, or on `screens` when the app turned the browser away. */
  blocker?: QaSignInBlocker;
}

export interface QaReadinessScreen {
  name: string;
  route: string;
  loaded: boolean;
  hasData: boolean;
  /** Empty on purpose, such as a trash folder. */
  emptyByDesign: boolean;
  /** What records it lacks, or what it showed instead of loading. */
  missing: string | null;
  /** Read it from `/qa/readiness/:checkId/screenshots/:artifactId`. */
  screenshotArtifactId: string | null;
}

/**
 * `could_not_check`: infrastructure or the QA agent let it down, which says
 * nothing about the project. Only a `finished` check has a level.
 */
export type QaReadinessStatus = 'running' | 'finished' | 'could_not_check' | 'cancelled';
export type QaReadinessStep = 'setup' | 'boot' | 'test';

export interface QaReadinessCheck {
  id: string;
  projectId: string;
  /** The session whose own commit was checked. Null: the default branch. */
  sessionId: string | null;
  branch: string | null;
  headSha: string;
  status: QaReadinessStatus;
  /** How far it got. */
  step: QaReadinessStep;
  /** Why the environment has not started yet, while it waits for a slot. */
  waitingReason: string | null;
  level: QaReadinessLevel | null;
  checks: QaReadinessCheckResult[];
  screens: QaReadinessScreen[];
  /** The QA run that opened the screens; it has the video. Null when it did not get that far. */
  qaRunId: string | null;
  /** Why there is no result, for `could_not_check`. */
  error: { code: string; message: string } | null;
  /** Set once a session's result counts for the project, because its work merged. */
  promotedAt: number | null;
  startedAt: number;
  finishedAt: number | null;
}

/** The check that keeps Finalize QA from being turned on. */
export interface QaReadinessGap {
  /** Null when the project was never checked. */
  check: QaReadinessCheckId | null;
  message: string;
  nextStep: string;
}

export interface QaBrokenLogin {
  accountId: string;
  label: string;
  /** What the app said, as a sentence. */
  detail: string;
  /** Epoch ms. */
  at: number;
}

export interface QaReadinessState {
  /** From `result`. Null when there is none. */
  level: QaReadinessLevel | null;
  /**
   * The environment, seed, test accounts or data setting changed since `result`,
   * or a test account was refused since.
   */
  outOfDate: boolean;
  /** Accounts a QA run found refused after `result`, and that did not sign in since. */
  brokenLogins?: QaBrokenLogin[];
  /** The newest finished check that counts: of the default branch, or of the session asked for. */
  result: QaReadinessCheck | null;
  /** The project's one running check, whatever it checks. */
  running: QaReadinessCheck | null;
  /** The newest check that ended, also when it has no result. */
  lastAttempt: QaReadinessCheck | null;
  /** Whether Finalize QA may be turned on. Always about the default branch. */
  canTurnOn: boolean;
  /** Why not. */
  gap: QaReadinessGap | null;
}

/** `qa_update` broadcast action sent whenever a check changes; carries `check`. */
export const QA_READINESS_EVENT_ACTION = 'readiness_updated';

/** Error code when turning Finalize QA on is refused; the body also has `gap`. */
export const FINALIZE_QA_NOT_READY_CODE = 'finalize_qa_not_ready';

export function isQaTestable(level: QaReadinessLevel | null | undefined): boolean {
  return level === 'testable' || level === 'production_like';
}

const failedCheck = (check: Pick<QaReadinessCheck, 'checks'>) =>
  check.checks.find((c) => c.status === 'failed') ?? null;

/** What stands between a result and turning QA on, or null when nothing does. */
export function qaReadinessGap(
  result: Pick<QaReadinessCheck, 'level' | 'checks'> | null,
): QaReadinessGap | null {
  if (!result) {
    return {
      check: null,
      message: 'It has not been checked yet whether QA can test this project.',
      nextStep: 'Run the readiness check.',
    };
  }
  if (isQaTestable(result.level)) return null;
  const failed = failedCheck(result);
  if (!failed) {
    return {
      check: null,
      message: 'The last readiness check did not get to "Testable".',
      nextStep: 'Run the readiness check again.',
    };
  }
  return {
    check: failed.id,
    message: `The readiness check failed at "${QA_READINESS_CHECK_LABELS[failed.id]}". ${failed.detail}`,
    nextStep: failed.nextStep ?? 'Run the readiness check again.',
  };
}

/** One line on how a check is going, or how it ended. */
export function qaReadinessStatusLine(check: QaReadinessCheck): string {
  switch (check.status) {
    case 'running':
      if (check.waitingReason) return check.waitingReason;
      if (check.step === 'test') return 'The QA agent is looking at the app.';
      return check.step === 'boot' ? 'Starting the app.' : 'Reading the setup.';
    case 'could_not_check':
      return `The check could not finish. ${check.error?.message ?? ''}`.trim();
    case 'cancelled':
      return 'The check was cancelled.';
    case 'finished':
      return check.level ? `Result: ${QA_READINESS_LEVEL_LABELS[check.level]}.` : 'Finished.';
  }
}

export const QA_READINESS_POLL_MS = 3_000;
/** The gap in the server's refusal to turn Finalize QA on, or null for any other error. */
export function finalizeQaRefusal(error: unknown): QaReadinessGap | null {
  const { code, body } = (error ?? {}) as { code?: string; body?: { gap?: QaReadinessGap } };
  return code === FINALIZE_QA_NOT_READY_CODE ? (body?.gap ?? null) : null;
}
