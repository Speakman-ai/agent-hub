/**
 * What Finalize QA results mean. Pure: every rule that decides whether a verdict
 * counts is in this file, and nothing else decides it.
 *
 * A case (`judgeQaCase`):
 *
 *   | 1st attempt | 2nd attempt      | disputed before | result                    |
 *   | ----------- | ---------------- | --------------- | ------------------------- |
 *   | pass        | none needed      | no              | passed                    |
 *   | pass        | none needed      | yes             | withdrawn                 |
 *   | fail        | pass             | either          | flaky                     |
 *   | fail        | fail             | no              | failed                    |
 *   | fail        | fail             | yes             | upheld, or failed (below) |
 *   | fail        | blocked          | either          | not_verified              |
 *   | fail        | did not happen   | either          | not_verified              |
 *   | blocked     | none needed      | either          | not_verified              |
 *   | no data     | none needed      | no              | not_verified, ask for it  |
 *   | no data     | none needed      | yes             | not_verified (below)      |
 *   | no login    | none needed      | either          | not_verified (below)      |
 *   | not reached | none needed      | either          | not_verified              |
 *
 * "fail" is `fail` or `needs_change`. A second attempt that data left by the
 * first one kept from running is `blocked`: it neither confirms nor clears.
 *
 * "no data" is `blocked` with the reason `missing_test_data`. It is never a
 * failure, but like one it is sent to the session agent, to add the data. Only
 * a first attempt counts for that: before a second one, the first may have used
 * the data up. "Disputed before" is about the same kind of report: an agent that
 * said the data is there has not disputed the failure QA then finds with it.
 * Disputed and still missing is left to a person (`missing_data_disputed`), by
 * the rule that makes a disputed failure `upheld`, but does not end the run.
 *
 * "no login" is `blocked` because no test account could do the case. Whose fault
 * that is depends on how the app answered (`qa-logins.ts` checks it against the
 * recorded traffic before a result is stored):
 *
 *   | the login                        | worked before | stored as | result              |
 *   | -------------------------------- | ------------- | --------- | ------------------- |
 *   | refused the username or password | either        | blocked   | `login_refused`     |
 *   | server error or broken page      | no            | blocked   | `login_broken`      |
 *   | server error or broken page      | yes           | fail      | like any other fail |
 *
 * A refusal is about the account and never goes to the session agent, also when
 * the change is what removed the account: the app said no, which is not a crash.
 * A login that worked before and now crashes is most likely the change, so it
 * needs a second attempt and then gets a fix turn. Neither `login_*` result does.
 * On a second attempt a login problem is `blocked` like any other.
 *
 * A round (`judgeQaRound`) is `failed` with one failed or upheld case, else
 * `not_verified` with one unverified case, else `passed`. A round that failed
 * counts only if its environment outlived it (`judgeQaEnvironment`).
 */
import type { QaLoginBlock } from '../qa-logins.js';
import type { QaVerdict } from '../types.js';
import type {
  FinalizeQaCaseOutcome,
  FinalizeQaCaseUnverifiedCode,
  FinalizeQaMode,
  FinalizeQaOutcome,
} from '../../shared/utils/finalizeQa.js';
import {
  isFinalizeQaHubFault,
  lacksFinalizeQaLogin,
  lacksFinalizeQaTestData,
} from '../../shared/utils/finalizeQa.js';
import { upholdsQaDispute, type QaDispute } from './qa-dispute.js';

/** An environment lost to infrastructure is replaced once per round. */
export const MAX_QA_ENVIRONMENTS = 2;

/** `app_failed` is the change's fault; `lost` never is. */
export function judgeQaEnvironment(
  status: string,
  booted: number,
): 'usable' | 'app_failed' | 'replace' | 'lost' {
  if (status === 'ready') return 'usable';
  if (status === 'failed') return 'app_failed';
  return booted < MAX_QA_ENVIRONMENTS ? 'replace' : 'lost';
}

export interface QaAttempt {
  qaRunId: string;
  /** Null when the QA run ended before it reached the case. */
  verdict: QaVerdict | null;
  actual: string;
  /** Set when it is `blocked` because records it needs do not exist. */
  missingData: string | null;
  /** Set when it is `blocked` because no account could sign in. */
  login?: QaLoginBlock | null;
}

export interface QaCaseFacts {
  caseId: string;
  number: number;
  title: string;
  attempts: readonly QaAttempt[];
  dispute?: QaDispute;
}

const failed = (a: QaAttempt | undefined) => a?.verdict === 'fail' || a?.verdict === 'needs_change';

/** A failing case needs a second attempt before it counts. */
export function qaCaseNeedsRecheck(attempts: readonly Pick<QaAttempt, 'verdict'>[]): boolean {
  return attempts.length === 1 && failed(attempts[0] as QaAttempt);
}

/**
 * QA reports again what the agent disputed. At the commit the dispute was about, the
 * app is the same, so this is the disputed finding. At another commit it can be
 * a new problem in the same case, so QA has to say it upholds the finding;
 * otherwise it is an ordinary one and gets a fix turn.
 */
function isUpheld(facts: QaCaseFacts, headSha: string, about: QaDispute['about']): boolean {
  const { dispute, attempts } = facts;
  if (dispute?.about !== about) return false;
  return dispute.headSha === headSha || attempts.some((a) => upholdsQaDispute(a.actual));
}

export interface JudgedQaCase extends FinalizeQaCaseOutcome {
  /** What QA wrote about the attempt that settled it. */
  actual: string;
  /** Which records do not exist, when that is why it is not verified. */
  missingData: string | null;
  /** Why no account could sign in, when that is why it is not verified. */
  login?: QaLoginBlock | null;
}

const DISPUTE_TEXT_CHARS = 600;
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

export function judgeQaCase(facts: QaCaseFacts, headSha: string): JudgedQaCase {
  const { attempts, dispute } = facts;
  const [first, second] = attempts;
  const last = attempts.at(-1);
  const judged = (
    result: FinalizeQaCaseOutcome['result'],
    reasonCode: FinalizeQaCaseUnverifiedCode | null = null,
  ): JudgedQaCase => ({
    caseId: facts.caseId,
    number: facts.number,
    title: facts.title,
    result,
    reasonCode,
    attempts: attempts.map(({ qaRunId, verdict }) => ({ qaRunId, verdict })),
    dispute: dispute
      ? {
          finding: oneLine(dispute.finding, DISPUTE_TEXT_CHARS),
          reason: oneLine(dispute.reason, DISPUTE_TEXT_CHARS),
          answer: oneLine(last?.actual || last?.missingData || '', DISPUTE_TEXT_CHARS),
        }
      : null,
    actual: last?.actual ?? '',
    missingData: first?.missingData ?? null,
  });

  if (first?.verdict === 'pass') return judged(dispute ? 'withdrawn' : 'passed');
  if (!first?.verdict) return judged('not_verified', 'not_tested');
  if (first.verdict === 'blocked' && first.missingData) {
    const disputed = isUpheld(facts, headSha, 'missing_data');
    return judged('not_verified', disputed ? 'missing_data_disputed' : 'missing_test_data');
  }
  if (first.verdict === 'blocked' && first.login) {
    const { login } = first;
    return { ...judged('not_verified', login.reason), account: login.account, login };
  }
  if (first.verdict === 'blocked') return judged('not_verified', 'blocked');
  if (!second?.verdict) return judged('not_verified', 'not_rechecked');
  if (second.verdict === 'pass') return judged('flaky');
  if (second.verdict === 'blocked') return judged('not_verified', 'recheck_blocked');
  return judged(isUpheld(facts, headSha, 'failure') ? 'upheld' : 'failed');
}

/** Failed once, and no second attempt settled it. */
export function failedUnconfirmed(c: Pick<FinalizeQaCaseOutcome, 'reasonCode'>): boolean {
  return c.reasonCode === 'not_rechecked' || c.reasonCode === 'recheck_blocked';
}

/** Why QA ended before it was through. */
export interface QaStop {
  code: string;
  reason: string;
}

export type QaRoundVerdict = Pick<
  FinalizeQaOutcome,
  'status' | 'reasonCode' | 'reason' | 'qaFault'
>;

const MISSING_LISTED = 5;

/** Which data is missing, per case, and what a person must do about it, if they must. */
function describeMissingData(cases: readonly JudgedQaCase[], setup: string | null): string[] {
  if (cases.length === 0) return [];
  const more = cases.length - MISSING_LISTED;
  return [
    'Not tested because test data is missing, which is not a fault found in the change:',
    ...cases
      .slice(0, MISSING_LISTED)
      .map((c) => `${c.title} (needs: ${oneLine(c.missingData ?? '', 300).replace(/\.$/, '')}).`),
    ...(more > 0 ? [`And ${more} more.`] : []),
    ...(setup && cases.some((c) => c.reasonCode === 'missing_test_data') ? [setup] : []),
  ];
}

/** Which accounts could not sign in, what the app said, and what that kept QA from. */
function describeNoLogin(cases: readonly JudgedQaCase[], total: number): string[] {
  const [first] = cases;
  if (!first) return [];
  const accounts = [...new Set(cases.map((c) => c.account).filter(Boolean))];
  const refused = cases.some((c) => c.reasonCode === 'login_refused');
  return [
    `QA could not sign in as ${accounts.map((a) => `"${a}"`).join(', ')}, so ${cases.length} of ${total} cases were not tested.`,
    oneLine(first.login?.detail ?? '', 300),
    refused
      ? "This is about the test account, not the change. An Admin can correct it under the project's Finalize QA test accounts."
      : 'No account was ever seen signing in to this project, so this may be the environment and not the change.',
  ].filter(Boolean);
}

export function judgeQaRound(
  cases: readonly JudgedQaCase[],
  stop: QaStop | null = null,
  /** What a person must set up before test data can be added, when they must. */
  dataSetup: string | null = null,
): QaRoundVerdict {
  const total = cases.length;
  const qaFault =
    stop && isFinalizeQaHubFault({ status: 'not_verified', reasonCode: stop.code })
      ? stop.reason
      : null;
  const by = (...results: FinalizeQaCaseOutcome['result'][]) =>
    cases.filter((c) => results.includes(c.result));
  const titles = (list: readonly JudgedQaCase[]) => list.map((c) => c.title).join('; ');

  const noData = cases.filter(lacksFinalizeQaTestData);
  const missing = describeMissingData(noData, dataSetup);
  const noLogin = cases.filter(lacksFinalizeQaLogin);
  const login = describeNoLogin(noLogin, total);
  const upheld = by('upheld');
  const bad = by('failed', 'upheld');
  if (bad.length > 0) {
    const reason = [
      `${bad.length} of ${total} cases failed: ${titles(bad)}.`,
      upheld.length > 0 &&
        `The agent disputed this, and QA tested it again and upheld it: ${titles(upheld)}.`,
      qaFault &&
        `An error inside Agent Hub then stopped QA, so the other cases were not fully tested. The error: ${qaFault}`,
      ...login,
      ...missing,
    ];
    return {
      status: 'failed',
      reasonCode: 'cases_failed',
      reason: reason.filter(Boolean).join(' '),
      ...(qaFault ? { qaFault } : {}),
    };
  }

  const open = by('not_verified');
  const flaky = by('flaky');
  const withdrawn = by('withdrawn');
  if (open.length > 0 || total === 0) {
    const unconfirmed = open.filter(failedUnconfirmed);
    // A fault in QA blocked its cases, so they have nothing to add to its reason,
    // which has to read the same each time: the health alert goes by it.
    const blocked = qaFault ? [] : open.filter((c) => c.reasonCode === 'blocked');
    const why = blocked.find((c) => c.actual)?.actual;
    const reason = [
      stop?.reason,
      ...login,
      `${total - open.length} of ${total} cases could be verified.`,
      unconfirmed.length > 0 &&
        `Failed once, and no second attempt confirmed it: ${titles(unconfirmed)}.`,
      ...missing,
      blocked.length > 0 && `Could not be tested: ${titles(blocked)}.`,
      why && oneLine(why, 300),
    ];
    return {
      status: 'not_verified',
      reasonCode:
        stop?.code ??
        (unconfirmed.length > 0
          ? 'failure_unconfirmed'
          : noLogin.length > 0
            ? noLogin[0]!.reasonCode
            : noData.length > 0
              ? 'missing_test_data'
              : 'cases_blocked'),
      reason: reason.filter(Boolean).join(' '),
    };
  }

  const notes = [
    flaky.length > 0 && `Failed once and passed when tried again: ${titles(flaky)}.`,
    withdrawn.length > 0 && `QA withdrew what the agent disputed: ${titles(withdrawn)}.`,
  ].filter(Boolean);
  return {
    status: 'passed',
    reasonCode: flaky.length > 0 ? 'flaky' : withdrawn.length > 0 ? 'withdrawn' : null,
    reason: notes.length > 0 ? notes.join(' ') : null,
  };
}

/**
 * What a finished round leads to.
 *   `none`      nothing failed, and there is no missing test data to ask for (any
 *               more). Data still missing leaves the round `not_verified`.
 *   `fix`       a fix turn for what failed and is not upheld, and for the test
 *               data that is missing, if the agent is able to add any.
 *   `disputed`  required mode: the agent and QA disagree, so a person decides.
 *   `exhausted` failed with nothing left to ask the agent. Required mode ends
 *               the run; advisory mode goes on with the failure on record.
 */
export function decideQaFollowUp(input: {
  mode: Exclude<FinalizeQaMode, 'off'>;
  outcome: Pick<FinalizeQaOutcome, 'status' | 'cases'>;
  fixRounds: number;
  maxFixRounds: number;
  /** Whether the project has a place where the agent can add test data. */
  canAddTestData: boolean;
}): 'none' | 'fix' | 'disputed' | 'exhausted' {
  const { mode, outcome } = input;
  const cases = outcome.cases ?? [];
  const failedRound = outcome.status === 'failed';
  const asksForData =
    input.canAddTestData && cases.some((c) => c.reasonCode === 'missing_test_data');
  if (mode === 'required' && cases.some((c) => c.result === 'upheld')) return 'disputed';
  // A failed round without cases is an app that did not start.
  const hasFailures =
    failedRound && (cases.length === 0 || cases.some((c) => c.result === 'failed'));
  if ((hasFailures || asksForData) && input.fixRounds < input.maxFixRounds) return 'fix';
  return failedRound ? 'exhausted' : 'none';
}
