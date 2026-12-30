/**
 * One round of the Finalize QA stage as people see it: the state the server
 * sends (`server/finalize/qa-progress.ts`) and the words every client shows
 * for it. The same shape describes a round that is running and a finished one.
 *
 * Where it comes from:
 *   - `qa_progress` of `GET /api/sessions/:id/finalize-runs/latest`
 *   - the `finalize_qa_progress` event (`FinalizeQaProgressEvent`)
 *   - the `finalize_qa_round` timeline message, one per finished round
 *     (`parseFinalizeQaRoundMetadata`)
 *
 * Clients show the text from here and never a status or reason code.
 */
import type { AcceptanceCaseDecider } from './acceptanceCases.js';
import type {
  FinalizeQaCaseAttempt,
  FinalizeQaCaseDispute,
  FinalizeQaCaseOrigin,
  FinalizeQaCaseOutcome,
  FinalizeQaMode,
  FinalizeQaOutcome,
} from './finalizeQa.js';
import {
  finalizeQaReason,
  isFinalizeQaHubFault,
  lacksFinalizeQaLogin,
  lacksFinalizeQaTestData,
} from './finalizeQa.js';
import type { QaRunVideoCaseItem } from './qaRunVideo.js';
import { qaCaseScreenLabel, type QaScreenSize } from './qaScreenSize.js';
import { parseFinalizeTimelineMetadata } from './finalizeTimeline.js';

export const FINALIZE_QA_PROGRESS_EVENT = 'finalize_qa_progress';

export interface FinalizeQaProgressEnvironment {
  id: string;
  /** Its own `stopped` also covers a normal end: see `readyAt`. */
  status: 'pending' | 'starting' | 'ready' | 'failed' | 'lost' | 'stopped';
  /** Why it has not been started yet, as a sentence. */
  waitingReason: string | null;
  /** What went wrong, for `failed` and `lost`. */
  detail: string | null;
  /** 1 for the round's first, more when a lost one was replaced. */
  number: number;
  /** Epoch ms. */
  startedAt: number | null;
  readyAt: number | null;
}

export interface FinalizeQaProgressPlan {
  state: 'drafting' | 'ready' | 'nothing_to_test' | 'failed';
  /** `card_plan`: it starts with the acceptance cases approved before the build. */
  source: 'card_plan' | 'agent' | 'rule' | null;
  /** With `card_plan`, why no cases were added to the approved ones. */
  reason: string | null;
  /** Cases left out by the project's case limit. */
  omittedCases: number;
  /** Who approved them. Absent on older rounds. */
  approvedBy?: AcceptanceCaseDecider | null;
}

export interface FinalizeQaProgressCase {
  caseId: string;
  /** 1-based position in the plan. */
  number: number;
  title: string;
  steps: string;
  expected: string;
  /** Absent from a Hub that does not store it. */
  screenSize?: QaScreenSize;
  /** Absent or null where it was not recorded. */
  origin?: FinalizeQaCaseOrigin | null;
  /** Oldest first. A null verdict: planned in that QA run, not judged yet. */
  attempts: FinalizeQaCaseAttempt[];
}

/** What the run did with a finished round. */
export type FinalizeQaFollowUp =
  | { kind: 'none' }
  /** `testData`: the agent was also, or only, asked to add test data. */
  | { kind: 'fix'; fixRound: number; maxFixRounds: number; testData?: boolean }
  /** Failed, with no fix round left. */
  | { kind: 'exhausted' }
  /** The agent and QA disagree, and a person decides. */
  | { kind: 'disputed' }
  /** The branch changed while QA ran, so another round tests the new commit. */
  | { kind: 'superseded' }
  | { kind: 'cancelled'; why: 'checks_failed' | 'superseded' | 'stopped' };

export interface FinalizeQaProgress {
  runId: string;
  round: number;
  headSha: string;
  mode: Exclude<FinalizeQaMode, 'off'>;
  /** The round is still going; `outcome` is null until it ends. */
  active: boolean;
  /** The CI checks of this round still run, and the tests start after them. */
  waitingForChecks: boolean;
  environment: FinalizeQaProgressEnvironment | null;
  plan: FinalizeQaProgressPlan | null;
  qaRunId: string | null;
  recheckQaRunId: string | null;
  /** A QA session is driving a browser that can be watched now. */
  watchable: boolean;
  cases: FinalizeQaProgressCase[];
  outcome: FinalizeQaOutcome | null;
  /** Null until the run has acted on the round. */
  followUp: FinalizeQaFollowUp | null;
  /** Required mode, and automation may not push this result. */
  withheld: boolean;
  /** This commit was tested again in the same round, after a dispute. */
  retest?: boolean;
}

export interface FinalizeQaProgressEvent {
  type: typeof FINALIZE_QA_PROGRESS_EVENT;
  run_id: string;
  session_id: string | null;
  progress: FinalizeQaProgress;
}

export type FinalizeQaTone = 'ok' | 'bad' | 'warn' | 'active' | 'idle';

function isProgress(value: unknown): value is FinalizeQaProgress {
  const p = value as FinalizeQaProgress | null;
  return (
    !!p &&
    typeof p === 'object' &&
    typeof p.runId === 'string' &&
    typeof p.round === 'number' &&
    (p.mode === 'advisory' || p.mode === 'required') &&
    Array.isArray(p.cases) &&
    p.cases.every((c) => !!c && typeof c.title === 'string' && Array.isArray(c.attempts))
  );
}

/** `qa_progress` or an event's `progress`; null for anything else. */
export function readFinalizeQaProgress(value: unknown): FinalizeQaProgress | null {
  return isProgress(value) ? value : null;
}

/** The round a `finalize_qa_round` timeline message records. */
export function parseFinalizeQaRoundMetadata(metadata: unknown): FinalizeQaProgress | null {
  const parsed = parseFinalizeTimelineMetadata(metadata);
  return parsed?.kind === 'finalize_qa_round' ? readFinalizeQaProgress(parsed.progress) : null;
}

/** A `finalize_qa_outcome` note that repeats what the round's own block says. */
export function isFinalizeQaNoteCoveredByRound(metadata: unknown): boolean {
  const parsed = parseFinalizeTimelineMetadata(metadata);
  return parsed?.kind === 'finalize_qa_outcome' && parsed.coveredByRound === true;
}

const IN_FLIGHT = new Set(['queued', 'rebasing', 'reviewing', 'running', 'dispatching', 'pushing']);

/**
 * Whether to show the round as live. A round that ended early (the app did not
 * start) stays up while the CI checks run; its timeline message comes after.
 */
export function showsLiveFinalizeQa(
  progress: FinalizeQaProgress | null | undefined,
  run: { id?: string; status?: string | null; phase?: string | null } | null | undefined,
): progress is FinalizeQaProgress {
  if (!progress || !run || run.id !== progress.runId) return false;
  if (!run.status || !IN_FLIGHT.has(run.status)) return false;
  if (progress.outcome?.status === 'skipped') return false;
  return progress.active || (run.status === 'running' && run.phase === 'tasks');
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isFailure = (verdict: FinalizeQaCaseAttempt['verdict']) =>
  verdict === 'fail' || verdict === 'needs_change';

export interface FinalizeQaCaseText {
  tone: FinalizeQaTone;
  label: string;
}

/** What a judged case came to, in words. */
export function describeFinalizeQaCase(
  c: Pick<FinalizeQaCaseOutcome, 'result' | 'reasonCode' | 'account'>,
): FinalizeQaCaseText {
  switch (c.result) {
    case 'passed':
      return { tone: 'ok', label: 'Passed' };
    case 'flaky':
      return { tone: 'ok', label: 'Passed on the second try' };
    case 'withdrawn':
      return { tone: 'ok', label: 'Passed: QA dropped the finding the agent disputed' };
    case 'failed':
      return { tone: 'bad', label: 'Failed twice' };
    case 'upheld':
      return { tone: 'bad', label: 'Failed: the agent and QA disagree' };
    case 'not_verified':
      break;
  }
  switch (c.reasonCode) {
    case 'missing_test_data':
      return { tone: 'warn', label: 'Not tested: test data is missing' };
    case 'login_refused':
    case 'login_broken':
      return {
        tone: 'warn',
        label: `Not tested: QA could not sign in${c.account ? ` as "${c.account}"` : ''}`,
      };
    case 'missing_data_disputed':
      return {
        tone: 'warn',
        label: 'Not tested: the agent and QA disagree on whether test data is missing',
      };
    case 'not_tested':
      return { tone: 'warn', label: 'Not tested: QA ended first' };
    case 'not_rechecked':
      return { tone: 'warn', label: 'Failed once, and was not tried again' };
    case 'recheck_blocked':
      return { tone: 'warn', label: 'Failed once, and the second try could not be finished' };
    default:
      return { tone: 'warn', label: 'QA could not check this' };
  }
}

function describeOpenCase(c: FinalizeQaProgressCase, active: boolean): FinalizeQaCaseText {
  const [first, second] = c.attempts;
  if (!first?.verdict) {
    return active ? { tone: 'idle', label: 'Waiting' } : { tone: 'idle', label: 'Not tested' };
  }
  if (first.verdict === 'pass') return { tone: 'ok', label: 'Passed' };
  if (first.verdict === 'blocked') return { tone: 'warn', label: 'QA could not check this' };
  if (second?.verdict === 'pass') return { tone: 'ok', label: 'Passed on the second try' };
  if (isFailure(second?.verdict ?? null)) return { tone: 'bad', label: 'Failed twice' };
  if (second?.verdict === 'blocked') {
    return { tone: 'warn', label: 'Failed once, and the second try could not be finished' };
  }
  if (!active) return { tone: 'warn', label: 'Failed once, and was not tried again' };
  return second
    ? { tone: 'active', label: 'Failed once, trying again' }
    : { tone: 'warn', label: 'Failed once, will be tried again' };
}

export interface FinalizeQaCaseView extends FinalizeQaCaseText {
  caseId: string;
  number: number;
  title: string;
  steps: string;
  expected: string;
  /** The screen it is tested at, when that is not the default. */
  screen: string | null;
  /** Where the case comes from, on a plan that has cases approved before the build. */
  origin: { kind: FinalizeQaCaseOrigin; label: string } | null;
  attempts: FinalizeQaCaseAttempt[];
  dispute: FinalizeQaCaseDispute | null;
}

export interface FinalizeQaStageView {
  key: 'app' | 'cases' | 'tests';
  tone: FinalizeQaTone;
  text: string;
  detail: string | null;
}

export interface FinalizeQaRoundView {
  title: string;
  tone: FinalizeQaTone;
  /** The state or result in a few words. */
  headline: string;
  /** Why, as sentences. Null when the headline and the cases say it all. */
  reason: string | null;
  /** What happens to the push and what the person can do. */
  consequence: string | null;
  /** One quiet line is enough: QA did not apply to this run. */
  quiet: boolean;
  stages: FinalizeQaStageView[];
  cases: FinalizeQaCaseView[];
  /** The environment to read the start log of. */
  logEnvironmentId: string | null;
  appDidNotStart: boolean;
}

function appStage(p: FinalizeQaProgress): FinalizeQaStageView | null {
  const env = p.environment;
  const stage = (tone: FinalizeQaTone, text: string, detail: string | null = null) =>
    ({ key: 'app', tone, text, detail }) as const;
  if (!env) return p.active ? stage('active', 'Preparing to start the app') : null;
  if (env.status === 'failed') return stage('bad', 'The app did not start', env.detail);
  if (env.readyAt !== null && env.status !== 'lost') {
    const seconds = env.startedAt === null ? null : (env.readyAt - env.startedAt) / 1000;
    return stage('ok', seconds === null ? 'App started' : `App started in ${duration(seconds)}`);
  }
  if (env.status === 'lost') {
    return p.active
      ? stage('active', 'The machine running the app was lost, starting another')
      : stage('warn', 'The machine running the app was lost', env.detail);
  }
  if (!p.active || env.status === 'stopped') return stage('idle', 'The app start was cancelled');
  if (env.waitingReason) return stage('active', env.waitingReason);
  return stage(
    'active',
    env.number > 1 ? 'Starting the app again on another machine' : 'Starting the app',
  );
}

function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const ORIGIN_LABELS: Record<FinalizeQaCaseOrigin, string> = {
  approved: 'Approved before the build',
  diff: 'Added from the diff',
};
const APPROVED_BY: Record<AcceptanceCaseDecider, string> = {
  user: 'Approved by a person.',
  auto: 'Approved automatically.',
};

function casesStage(p: FinalizeQaProgress): FinalizeQaStageView | null {
  const stage = (tone: FinalizeQaTone, text: string, detail: string | null = null) =>
    ({ key: 'cases', tone, text, detail }) as const;
  const { plan } = p;
  if (!plan) return p.active ? stage('active', 'Preparing the test cases') : null;
  const approved = p.cases.filter((c) => c.origin === 'approved').length;
  const added = p.cases.length - approved;
  const approvedText = `${plural(approved, 'case')} approved before the build`;
  const approvedBy = plan.approvedBy ? APPROVED_BY[plan.approvedBy] : null;
  const omitted =
    plan.omittedCases > 0
      ? `${plural(plan.omittedCases, 'more case')} left out by the project's case limit.`
      : null;
  switch (plan.state) {
    case 'drafting':
      if (approved > 0) {
        return p.active
          ? stage('active', `${approvedText}, checking what else changed`, approvedBy)
          : stage('idle', approvedText, approvedBy);
      }
      return p.active
        ? stage('active', 'Writing the test cases')
        : stage('idle', 'The test cases were not finished');
    case 'nothing_to_test':
      return null;
    case 'failed':
      return stage('warn', 'The test cases could not be written', plan.reason);
    case 'ready':
      if (approved > 0) {
        return stage(
          'ok',
          added > 0 ? `${approvedText}, ${added} added from the diff` : approvedText,
          [approvedBy, plan.reason, omitted].filter(Boolean).join(' ') || null,
        );
      }
      return stage(
        'ok',
        plan.source === 'card_plan'
          ? `${plural(p.cases.length, 'case')} from the card's approved QA plan`
          : `${plural(p.cases.length, 'case')} written for this change`,
        omitted,
      );
  }
}

function testsStage(p: FinalizeQaProgress): FinalizeQaStageView | null {
  if (!p.active || p.plan?.state === 'nothing_to_test') return null;
  const stage = (tone: FinalizeQaTone, text: string) =>
    ({ key: 'tests', tone, text, detail: null }) as const;
  if (p.recheckQaRunId) {
    const again = p.cases.filter((c) => c.attempts.length > 1);
    const done = again.filter((c) => c.attempts[1]!.verdict !== null).length;
    return stage(
      'active',
      `Trying ${plural(again.length, 'failed case')} again: ${done} of ${again.length} done`,
    );
  }
  if (p.qaRunId) {
    const done = p.cases.filter((c) => c.attempts[0]?.verdict).length;
    return stage('active', `Testing in a browser: ${done} of ${p.cases.length} done`);
  }
  const appUp = p.environment?.status === 'ready';
  if (p.waitingForChecks) {
    return stage(
      'idle',
      appUp
        ? 'Tests start when the CI checks pass'
        : 'Tests start when the app is up and the CI checks pass',
    );
  }
  if (!appUp) return stage('idle', 'Tests start when the app is up');
  return p.plan?.state === 'ready'
    ? stage('active', 'Starting the QA agent')
    : stage('idle', 'Tests start when the cases are written');
}

const CANCELLED_REASONS = {
  checks_failed: 'The CI checks failed first. QA starts over after the fix.',
  superseded: 'The branch or its base changed. QA starts over on the new commit.',
  stopped: 'The run ended before QA finished.',
} as const;

/** Whether the round ended without a result of its own. */
function cancelledBecause(p: FinalizeQaProgress): string | null {
  const { outcome, followUp } = p;
  if (p.active || outcome?.status === 'skipped' || outcome?.status === 'nothing_to_test') {
    return null;
  }
  if (followUp?.kind === 'cancelled') return CANCELLED_REASONS[followUp.why];
  return !outcome || outcome.reasonCode === 'round_ended' || outcome.reasonCode === 'in_progress'
    ? CANCELLED_REASONS.stopped
    : null;
}

/** The result in a few words. Also used for the run summary and the pull request. */
export function finalizeQaHeadline(outcome: FinalizeQaOutcome): {
  tone: FinalizeQaTone;
  text: string;
} {
  const cases = outcome.cases ?? [];
  const count = (...results: FinalizeQaCaseOutcome['result'][]) =>
    cases.filter((c) => results.includes(c.result)).length;
  switch (outcome.status) {
    case 'passed': {
      const flaky = count('flaky');
      const all =
        cases.length === 0
          ? 'Passed'
          : cases.length === 1
            ? 'The only case passed'
            : `All ${cases.length} cases passed`;
      if (flaky === 0) return { tone: 'ok', text: all };
      const which = flaky === cases.length && flaky === 1 ? '' : `, ${flaky}`;
      return { tone: 'ok', text: `${all}${which} on the second try` };
    }
    case 'failed':
      return cases.length === 0
        ? { tone: 'bad', text: 'The app did not start' }
        : {
            tone: 'bad',
            text: `${count('failed', 'upheld')} of ${plural(cases.length, 'case')} failed`,
          };
    case 'nothing_to_test':
      return { tone: 'ok', text: 'Nothing to test' };
    case 'not_verified':
      if (isFinalizeQaHubFault(outcome)) return { tone: 'warn', text: 'QA itself is broken' };
      return {
        tone: 'warn',
        text:
          outcome.reasonCode === 'missing_test_data'
            ? `Test data is missing for ${cases.filter(lacksFinalizeQaTestData).length} of ${plural(cases.length, 'case')}`
            : outcome.reasonCode === 'login_refused' || outcome.reasonCode === 'login_broken'
              ? `QA could not sign in: ${cases.filter(lacksFinalizeQaLogin).length} of ${plural(cases.length, 'case')} not tested`
              : 'QA could not check this change',
      };
    case 'skipped':
      return { tone: 'idle', text: 'QA skipped' };
  }
}

/** The outcome's reason where the headline and the case labels do not already give it. */
function reasonOf(p: FinalizeQaProgress, outcome: FinalizeQaOutcome): string | null {
  if (isFinalizeQaHubFault(outcome)) return finalizeQaReason(outcome);
  if (outcome.reasonCode === 'environment_failed') return null;
  if (outcome.reasonCode === 'cases_failed') return null;
  if (outcome.reasonCode === 'flaky' || outcome.reasonCode === 'withdrawn') return null;
  // The stage line holds it.
  if (p.plan?.state === 'failed' && p.plan.reason === outcome.reason) return null;
  return outcome.reason;
}

function consequenceOf(p: FinalizeQaProgress, outcome: FinalizeQaOutcome): string | null {
  const { followUp } = p;
  if (followUp?.kind === 'superseded') {
    return 'The branch changed while QA ran, so QA starts over on the new commit.';
  }
  if (outcome.status !== 'failed' && outcome.status !== 'not_verified') return null;
  if (followUp?.kind === 'fix') {
    const ask = !followUp.testData
      ? 'fix'
      : outcome.status === 'failed'
        ? 'fix what failed and add the missing test data'
        : 'add the missing test data';
    return `Sent to the agent to ${ask} (fix round ${followUp.fixRound} of ${followUp.maxFixRounds}).`;
  }
  // Still being decided.
  if (!followUp) return null;
  if (followUp.kind === 'disputed') {
    return 'The push is held back until you decide. If the agent is right, push anyway. If QA is right, tell the agent to make the change and run Finalize again.';
  }
  const failed = outcome.status === 'failed';
  if (!p.withheld) {
    return `QA is advisory for this project, so the push was not held back.${
      failed ? ' The pull request says what failed.' : ''
    }`;
  }
  return failed
    ? 'QA is required for this project, so nothing was pushed. Fix what failed and run Finalize again, or push anyway.'
    : 'QA is required for this project, so nothing is pushed or merged automatically. Push it yourself, or run Finalize again.';
}

/** Everything a client needs to draw one round. */
export function finalizeQaRoundView(p: FinalizeQaProgress): FinalizeQaRoundView {
  const { outcome } = p;
  const cancelled = cancelledBecause(p);
  const judged = new Map((outcome?.cases ?? []).map((c) => [c.caseId, c]));
  const showOrigin = p.cases.some((c) => c.origin === 'approved');
  const cases = p.cases.map((c): FinalizeQaCaseView => {
    const result = judged.get(c.caseId);
    return {
      caseId: c.caseId,
      number: c.number,
      title: c.title,
      steps: c.steps ?? '',
      expected: c.expected ?? '',
      screen: qaCaseScreenLabel(c.screenSize),
      origin: showOrigin && c.origin ? { kind: c.origin, label: ORIGIN_LABELS[c.origin] } : null,
      attempts: c.attempts,
      dispute: result?.dispute ?? null,
      ...(result ? describeFinalizeQaCase(result) : describeOpenCase(c, p.active)),
    };
  });
  // Nothing was started for these, or it was stopped because it was not needed.
  const kept = !!outcome?.reasonCode?.startsWith('kept');
  const noStages = kept || outcome?.status === 'skipped' || outcome?.status === 'nothing_to_test';
  // A kept pass still says who approved its cases.
  const shown = noStages
    ? [kept && showOrigin ? casesStage(p) : null]
    : [appStage(p), casesStage(p), testsStage(p)];
  const stages = shown.filter((s) => s !== null);
  const result = outcome ? finalizeQaHeadline(outcome) : null;
  // The headline says that it did not start, so the line can say why.
  const [first] = stages;
  if (!cancelled && first?.key === 'app' && first.text === result?.text && first.detail) {
    stages[0] = { ...first, text: first.detail, detail: null };
  }
  const running = stages.find((s) => s.key === 'tests' && s.tone === 'active');
  const head = cancelled
    ? { tone: 'idle' as const, text: 'QA cancelled' }
    : (result ?? { tone: 'active' as const, text: running ? 'Testing' : 'Getting ready' });
  return {
    title: `${p.round > 0 ? `QA · round ${p.round}` : 'QA'}${p.retest ? ', tested again' : ''}`,
    tone: head.tone,
    headline: head.text,
    reason: cancelled ?? (outcome ? reasonOf(p, outcome) : null),
    consequence: outcome && !cancelled ? consequenceOf(p, outcome) : null,
    quiet: outcome?.status === 'skipped',
    stages,
    cases,
    logEnvironmentId:
      !noStages && stages.length > 0 && p.environment?.startedAt != null ? p.environment.id : null,
    appDidNotStart: p.environment?.status === 'failed',
  };
}

/** One line per round for plain-text readers, e.g. a client without the block. */
export function finalizeQaRoundText(p: FinalizeQaProgress): string {
  const view = finalizeQaRoundView(p);
  const quietReason = view.quiet || view.headline === 'QA cancelled' || view.tone === 'ok';
  return [`${view.title} · ${view.headline}`, quietReason ? view.reason : null]
    .filter(Boolean)
    .join('. ');
}

/** The QA result as the end-of-run summary stores it. */
export interface FinalizeQaSummary {
  headline: string;
  tone: FinalizeQaTone;
  reason: string | null;
  cases: Array<
    FinalizeQaCaseText & {
      number: number;
      title: string;
      /** Absent, like `attempts`, on summaries that name no QA run. */
      caseId?: string;
      attempts?: FinalizeQaCaseAttempt[];
    }
  >;
  /** The QA runs behind the result, which have the videos. */
  qaRunId?: string | null;
  recheckQaRunId?: string | null;
}

/** Null when QA did not apply to the run. */
export function summarizeFinalizeQa(
  outcome: FinalizeQaOutcome | null | undefined,
): FinalizeQaSummary | null {
  if (!outcome || outcome.status === 'skipped') return null;
  const { tone, text } = finalizeQaHeadline(outcome);
  const said = ['cases_failed', 'flaky', 'withdrawn'].includes(outcome.reasonCode ?? '');
  return {
    headline: text,
    tone,
    reason: said ? null : finalizeQaReason(outcome),
    cases: (outcome.cases ?? []).map((c) => ({
      number: c.number,
      title: c.title,
      caseId: c.caseId,
      attempts: c.attempts,
      ...describeFinalizeQaCase(c),
    })),
    qaRunId: outcome.qaRunId,
    recheckQaRunId: outcome.recheckQaRunId ?? null,
  };
}

export function parseFinalizeQaSummary(value: unknown): FinalizeQaSummary | null {
  const s = value as FinalizeQaSummary | null;
  return s && typeof s === 'object' && typeof s.headline === 'string' && Array.isArray(s.cases)
    ? s
    : null;
}

/** What QA saw on one try of a case, from `GET /api/sessions/:id/finalize-qa?qaRunId=`. */
export interface FinalizeQaAttemptWire {
  qaRunId: string;
  verdict: FinalizeQaCaseAttempt['verdict'];
  actual: string;
  /** Which records do not exist, when that is why it could not be checked. */
  missingData?: string | null;
  notes: string;
  evidence: { consoleErrors: string[]; failedRequests: string[] } | null;
  screenshots: Array<{ id: string; filename: string; contentType: string }>;
}

export interface FinalizeQaRoundResponse {
  runId: string | null;
  runStatus: string | null;
  report: { cases: Array<{ number: number; attempts: FinalizeQaAttemptWire[] }> } | null;
}

/** The judged tries of one case, oldest first. */
export function finalizeQaAttemptsOf(
  response: FinalizeQaRoundResponse,
  caseNumber: number,
): FinalizeQaAttemptWire[] {
  const found = response.report?.cases.find((c) => c.number === caseNumber);
  return found?.attempts.filter((a) => a.verdict !== null) ?? [];
}

const ATTEMPT_VERDICT = {
  pass: 'passed',
  fail: 'failed',
  needs_change: 'failed',
  blocked: 'could not be checked',
} as const;

/** Names a try and its verdict. Null for the only one: the case's own label says it. */
export function finalizeQaAttemptHeading(
  attempts: ReadonlyArray<Pick<FinalizeQaAttemptWire, 'verdict'>>,
  index: number,
): string | null {
  const verdict = attempts[index]?.verdict;
  if (attempts.length < 2 || !verdict) return null;
  return `${index === 0 ? 'First try' : 'Second try'}: ${ATTEMPT_VERDICT[verdict]}`;
}

const VERDICT_RESULT = {
  pass: { tone: 'ok', result: 'Passed' },
  fail: { tone: 'bad', result: 'Failed' },
  needs_change: { tone: 'bad', result: 'Failed' },
  blocked: { tone: 'warn', result: 'QA could not check this' },
} as const;

/**
 * The cases to list beside the video of one QA run. With a second try, each
 * video shows what QA said on that try, and only the cases it tried.
 */
export function finalizeQaVideoCases(
  cases: ReadonlyArray<
    FinalizeQaCaseText & {
      number: number;
      title: string;
      caseId?: string;
      attempts?: FinalizeQaCaseAttempt[];
    }
  >,
  runId: string,
  severalTries: boolean,
): QaRunVideoCaseItem[] {
  return cases.flatMap((c): QaRunVideoCaseItem[] => {
    if (!c.caseId) return [];
    const item = { caseId: c.caseId, title: `${c.number}. ${c.title}` };
    if (!severalTries) return [{ ...item, result: c.label, tone: c.tone }];
    const attempt = c.attempts?.find((a) => a.qaRunId === runId);
    if (!attempt) return [];
    return [
      {
        ...item,
        ...(attempt.verdict
          ? VERDICT_RESULT[attempt.verdict]
          : { tone: 'idle' as const, result: 'Not tested' }),
      },
    ];
  });
}

/** The fixed words of a round's block. */
export const FINALIZE_QA_TEXT = {
  steps: 'Steps',
  expected: 'Expected',
  screen: 'Screen',
  actual: 'Actual',
  missingData: 'Missing test data',
  notes: 'Notes',
  consoleErrors: 'Console errors',
  failedRequests: 'Failed requests',
  disputeFinding: 'QA reported',
  disputeReason: 'The agent disagreed',
  disputeAnswer: 'QA, after testing again',
  evidenceLoading: 'Loading what QA saw',
  evidenceFailed: 'What QA saw could not be loaded.',
  openLog: 'View start log',
  emptyLog: 'No output yet.',
  watch: 'Watch live',
  stopWatching: 'Stop watching',
  watchWaiting: 'Waiting for the QA agent to open a page',
  watchFrame: 'What the QA agent sees right now',
  viewOnly: 'View only',
} as const;
