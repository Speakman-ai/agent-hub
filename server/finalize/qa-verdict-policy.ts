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
 *   | not reached | none needed      | either          | not_verified              |
 *
 * "fail" is `fail` or `needs_change`. A second attempt that data left by the
 * first one kept from running is `blocked`: it neither confirms nor clears.
 *
 * A round (`judgeQaRound`) is `failed` with one failed or upheld case, else
 * `not_verified` with one unverified case, else `passed`. A round that failed
 * counts only if its environment outlived it (`judgeQaEnvironment`).
 */
import { isQaFindingVerdict } from '../qa-findings.js';
import type { QaVerdict } from '../types.js';
import type {
  FinalizeQaCaseOutcome,
  FinalizeQaCaseUnverifiedCode,
  FinalizeQaMode,
  FinalizeQaOutcome,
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
}

export interface QaCaseFacts {
  caseId: string;
  number: number;
  title: string;
  attempts: readonly QaAttempt[];
  dispute?: QaDispute;
}

const failed = (a: QaAttempt | undefined) => !!a?.verdict && isQaFindingVerdict(a.verdict);

/** A failing case needs a second attempt before it counts. */
export function qaCaseNeedsRecheck(attempts: readonly Pick<QaAttempt, 'verdict'>[]): boolean {
  return attempts.length === 1 && failed(attempts[0] as QaAttempt);
}

/**
 * A disputed case that fails again. At the commit the dispute was about, the
 * app is the same, so this is the disputed finding. At another commit it can be
 * a new problem in the same case, so QA has to say it upholds the finding;
 * otherwise it is an ordinary failure and gets a fix turn.
 */
function isUpheld(facts: QaCaseFacts, headSha: string): boolean {
  const { dispute, attempts } = facts;
  if (!dispute) return false;
  return dispute.headSha === headSha || attempts.some((a) => upholdsQaDispute(a.actual));
}

export interface JudgedQaCase extends FinalizeQaCaseOutcome {
  /** What QA wrote about the attempt that settled it. */
  actual: string;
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
          answer: oneLine(last?.actual ?? '', DISPUTE_TEXT_CHARS),
        }
      : null,
    actual: last?.actual ?? '',
  });

  if (first?.verdict === 'pass') return judged(dispute ? 'withdrawn' : 'passed');
  if (!first?.verdict) return judged('not_verified', 'not_tested');
  if (first.verdict === 'blocked') return judged('not_verified', 'blocked');
  if (!second?.verdict) return judged('not_verified', 'not_rechecked');
  if (second.verdict === 'pass') return judged('flaky');
  if (second.verdict === 'blocked') return judged('not_verified', 'recheck_blocked');
  return judged(isUpheld(facts, headSha) ? 'upheld' : 'failed');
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

export type QaRoundVerdict = Pick<FinalizeQaOutcome, 'status' | 'reasonCode' | 'reason'>;

export function judgeQaRound(
  cases: readonly JudgedQaCase[],
  stop: QaStop | null = null,
): QaRoundVerdict {
  const total = cases.length;
  const by = (...results: FinalizeQaCaseOutcome['result'][]) =>
    cases.filter((c) => results.includes(c.result));
  const titles = (list: readonly JudgedQaCase[]) => list.map((c) => c.title).join('; ');

  const upheld = by('upheld');
  const bad = by('failed', 'upheld');
  if (bad.length > 0) {
    const reason = [
      `${bad.length} of ${total} cases failed: ${titles(bad)}.`,
      upheld.length > 0 &&
        `The agent disputed this, and QA tested it again and upheld it: ${titles(upheld)}.`,
    ];
    return {
      status: 'failed',
      reasonCode: 'cases_failed',
      reason: reason.filter(Boolean).join(' '),
    };
  }

  const open = by('not_verified');
  const flaky = by('flaky');
  const withdrawn = by('withdrawn');
  if (open.length > 0 || total === 0) {
    const unconfirmed = open.filter(failedUnconfirmed);
    const blocked = open.filter((c) => c.reasonCode === 'blocked');
    const why = blocked.find((c) => c.actual)?.actual;
    const reason = [
      stop?.reason,
      `${total - open.length} of ${total} cases could be verified.`,
      unconfirmed.length > 0 &&
        `Failed once, and no second attempt confirmed it: ${titles(unconfirmed)}.`,
      blocked.length > 0 && `Could not be tested: ${titles(blocked)}.`,
      why && oneLine(why, 300),
    ];
    return {
      status: 'not_verified',
      reasonCode: stop?.code ?? (unconfirmed.length > 0 ? 'failure_unconfirmed' : 'cases_blocked'),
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
 *   `none`      nothing failed.
 *   `fix`       a fix turn for what failed and is not upheld.
 *   `disputed`  required mode: the agent and QA disagree, so a person decides.
 *   `exhausted` failed with nothing left to ask the agent. Required mode ends
 *               the run; advisory mode goes on with the failure on record.
 */
export function decideQaFollowUp(input: {
  mode: Exclude<FinalizeQaMode, 'off'>;
  outcome: Pick<FinalizeQaOutcome, 'status' | 'cases'>;
  fixRounds: number;
  maxFixRounds: number;
}): 'none' | 'fix' | 'disputed' | 'exhausted' {
  const { mode, outcome } = input;
  if (outcome.status !== 'failed') return 'none';
  const cases = outcome.cases ?? [];
  if (mode === 'required' && cases.some((c) => c.result === 'upheld')) return 'disputed';
  // A failed round without cases is an app that did not start.
  const fixable = cases.length === 0 || cases.some((c) => c.result === 'failed');
  return fixable && input.fixRounds < input.maxFixRounds ? 'fix' : 'exhausted';
}
