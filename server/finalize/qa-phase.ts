/**
 * The QA stage of a Finalize run. The orchestrator calls it and reads the
 * result; everything about how QA happens is here.
 *
 * One round tests one validated commit:
 *   `startRound`   review approved: boot the environment and draft the cases,
 *                  next to the CI checks.
 *   `missingData`  next to the checks too: what the drafted cases need and the
 *                  seed lacks, so that the session can add it before CI ends.
 *   `finishRound`  checks passed: wait for both, run QA, return the outcome.
 *   `endRound`     the round is over for another reason (checks failed, Stop,
 *                  a terminal, the next round): stop whatever it started.
 *
 * `runRound` owns all of it. Its `finally` is the only place that tears a round
 * down, and it runs however the round ends.
 *
 * Nothing here throws, bills active time or fails the run. Every wait ends: the
 * parts have their own limits, and the ones below cover a part that hangs.
 *
 * Testing a commit is one QA run over every case, then a second one, by a fresh
 * QA session in the same environment, over the cases that failed. What the
 * attempts come to is `qa-verdict-policy.ts`. Each attempt is its own QA run, so
 * neither overwrites the other's verdict or evidence. The second session is told
 * that it is a second attempt but not what the first one saw: a session that
 * reads its own earlier verdict tends to repeat it. One extra session per failed
 * round, for all failing cases together, costs less than a fix turn, a review
 * and a CI run over a wrong verdict.
 *
 * A `failed` outcome, and one with test data missing, goes back to the session as
 * a fix turn, which the orchestrator sends right after `finishRound`. `planFix` decides whether there
 * is one left and what it says. The rounds are counted here, over the Finalize
 * run and its infra retries, and nowhere else. The agent can answer a finding
 * with a dispute (`recordDisputes`), which stays with its case until QA decides.
 */
import { closeBrowserSession } from '../browser.js';
import { approvedAcceptanceCases } from '../card-acceptance-cases.js';
import { currentDbHandle, withDbHandle } from '../db.js';
import type { PreviewConfig } from '../deploy/deploy-preview-config.js';
import { readPreviewConfigAtSha } from '../preview/pr-environment-runtime-setup.js';
import { findProjectQaAgent } from '../qa-agent-prompt.js';
import { waitForQaRun } from '../qa-environment-runs.js';
import { launchQaRun, type QaRunLaunchDeps } from '../qa-run-launch.js';
import { finishQaRunVideos } from '../qa-run-video.js';
import { isLocalBundledServer } from '../local-mode.js';
import { qaLoginBlock } from '../qa-logins.js';
import { qaMissingData } from '../qa-status.js';
import type {
  FinalizeRunMode,
  FinalizeRunRow,
  Project,
  QaCaseRow,
  QaPlanRow,
  RouteDeps,
  SessionRow,
} from '../types.js';
import {
  finalizeQaReason,
  isFinalizeQaHubFault,
  lacksFinalizeQaTestData,
  parseFinalizeQaOutcome,
  type FinalizeQaCaseOutcome,
  type FinalizeQaEnvironmentSource,
  type FinalizeQaMode,
  type FinalizeQaOutcome,
} from '../../shared/utils/finalizeQa.js';
import type {
  FinalizeQaFollowUp,
  FinalizeQaProgress,
} from '../../shared/utils/finalizeQaProgress.js';
import { worktreeGitRunner, type GitRunner } from './base-drift.js';
import type { CancelSignal } from './fix-dispatch.js';
import { evaluateQaPushGate } from './push-gate.js';
import { recordQaFix } from './metrics.js';
import { qaPassStillCounts, type QaTestedCommit } from './qa-carry-over.js';
import { detectQaDisputes, renderQaDispute, type QaDispute } from './qa-dispute.js';
import {
  CannotVerify,
  QA_START_LIMIT_MS,
  bootQaEnvironment,
  closeHeldQaRun,
  errorText,
  refreshQaEnvironment,
  runHeldQaRun,
  stopHeldEnvironments,
  unlessAborted,
  within,
  type HeldQaResources,
} from './qa-environment-session.js';
import { finalizeQaEnvironments } from './qa-environment-setup.js';
import type { QaEnvironment, QaEnvironmentService } from './qa-environment.js';
import { describeQaFix, qaFilesChangedBetween } from './qa-fix-files.js';
import { loadFinalizeQaReport, type FinalizeQaReport } from './qa-fix-findings.js';
import type { QaFixFindings, QaTestDataRequest } from './qa-fix-message.js';
import { saveFinalizeQaRound } from './qa-history.js';
import { decideFinalizeQa, resolveFinalizeQaPolicy } from './qa-gate-policy.js';
import { writeFinalizeQaOutcome } from './qa-outcome.js';
import { createFinalizeQaProgressPublisher, loadFinalizeQaProgress } from './qa-progress.js';
import {
  FINALIZE_QA_DRAFT_TIMEOUT_MS,
  prepareFinalizeQaPlan,
  type FinalizeQaPlanDeps,
} from './qa-plan-source.js';
import {
  agentCanAddTestData,
  qaTestDataSource,
  testDataSetupForPerson,
  type QaTestDataSource,
} from './qa-test-data.js';
import {
  decideQaFollowUp,
  failedUnconfirmed,
  judgeQaCase,
  judgeQaEnvironment,
  judgeQaRound,
  qaCaseNeedsRecheck,
  type JudgedQaCase,
  type QaAttempt,
  type QaStop,
} from './qa-verdict-policy.js';

const MINUTE_MS = 60_000;

/**
 * Drafting has its own limit, but only counts it once the drafting turn was
 * accepted, and reading the change comes before that.
 */
export const PLAN_LIMIT_MS = FINALIZE_QA_DRAFT_TIMEOUT_MS + QA_START_LIMIT_MS;
/**
 * How often a running round's stored state is looked at for something new to
 * send. The runner, the drafting agent and the QA agent each write their own
 * rows, so one look at the rows covers all of them.
 */
const PROGRESS_INTERVAL_MS = 2_000;

const SECOND_ATTEMPT_NOTE = `### Second attempt

Another QA session has already tried these cases in this same environment. Form your own verdict from what you see: do not look up its results. What it did is still in the database, so a record may already exist or a list may be longer than a case expects. Work around that with new names and new records. If something it left makes a case impossible to carry out, mark the case \`blocked\` and say what is in the way.`;

export type FinalizeQaDeps = QaRunLaunchDeps &
  FinalizeQaPlanDeps &
  Pick<RouteDeps, 'broadcast' | 'handleCancel'>;

/** Replaced in tests. */
export interface FinalizeQaSeams {
  environments: () => QaEnvironmentService;
  readPreviewConfig: typeof readPreviewConfigAtSha;
  preparePlan: typeof prepareFinalizeQaPlan;
  launch: typeof launchQaRun;
  waitForRun: typeof waitForQaRun;
  git: (sourcePath: string) => GitRunner;
  closeBrowser: (registryId: string) => Promise<unknown>;
  progressIntervalMs: number;
}

const production = (): FinalizeQaSeams => ({
  environments: finalizeQaEnvironments,
  readPreviewConfig: readPreviewConfigAtSha,
  preparePlan: prepareFinalizeQaPlan,
  launch: launchQaRun,
  waitForRun: waitForQaRun,
  git: (sourcePath) => worktreeGitRunner(sourcePath),
  closeBrowser: closeBrowserSession,
  progressIntervalMs: PROGRESS_INTERVAL_MS,
});

export interface FinalizeQaContext {
  project: Project;
  runMode: FinalizeRunMode;
  /** Automation started this run, rather than a person asking for a fresh one. */
  automated: boolean;
  /** The run's Stop signal. */
  signal?: CancelSignal;
}

export interface FinalizeQaRound {
  round: number;
  /** The validated commit, in full. */
  headSha: string;
  /** Its merge base with the target branch, when known. */
  baseSha: string | null;
  /**
   * The commit is the previously tested one merged with what the base gained,
   * nothing else, and the round only runs a few short jobs on it. The earlier
   * result stands, whatever it was.
   */
  carriesOver?: boolean;
}

export interface FinalizeQaRoundResult {
  outcome: FinalizeQaOutcome;
  /** False when the run row does not hold `outcome`. */
  persisted: boolean;
  /** Required mode, and the outcome does not let automation push or merge. */
  withholdsAutomation: boolean;
  /** An earlier round's result, taken over by {@link FinalizeQaRound.carriesOver}: nothing was tested. */
  carriedOver?: boolean;
}

/** The QA stage of one Finalize run row. */
export interface FinalizeQaStage {
  startRound(round: FinalizeQaRound): void;
  /**
   * Data to ask the session for before the open round is tested, or null when
   * its plan needs none. Settles once the cases are drafted or the round ends.
   * A case is asked about once per Finalize run. Only the drafting agent's
   * reading of the seed: whether a case can be tested is up to QA.
   */
  missingData(): Promise<QaTestDataRequest | null>;
  /** `onWaiting` is called once if there is still something to wait for. */
  finishRound(onWaiting: () => void): Promise<FinalizeQaRoundResult>;
  /**
   * Resolves once the round's teardown has been requested, with what the round
   * came to, or null when none was open. Safe to repeat.
   */
  endRound(): Promise<FinalizeQaRoundResult | null>;
  /** The newest round as people see it, for its timeline message. Also keeps it for the QA page. */
  describeRound(
    result: FinalizeQaRoundResult,
    followUp: FinalizeQaFollowUp,
  ): FinalizeQaProgress | null;
  /** What to do about a finished round. `dispatch` counts as a fix round. */
  planFix(result: FinalizeQaRoundResult): FinalizeQaFixPlan;
  /**
   * Take the disputes out of the session agent's reply to the last dispatched
   * fix turn. Returns how many name a case that turn asked something about.
   */
  recordDisputes(reply: string): number;
}

export type FinalizeQaFixPlan =
  /** Nothing failed, and there is nothing to ask the agent for. */
  | { kind: 'none' }
  /** `result` is the round's, now counting this fix round. */
  | { kind: 'dispatch'; findings: QaFixFindings; result: FinalizeQaRoundResult }
  /** Required mode: QA upheld what the agent disputed, so a person decides. */
  | { kind: 'disputed' }
  /** Failed, and there is no fix round left (or nothing to ask the agent for). */
  | { kind: 'exhausted' };

export interface FinalizeQa {
  mode: Exclude<FinalizeQaMode, 'off'>;
  /** One stage per run row; an infra retry gets its own. */
  stageFor(run: { runId: string; sessionId: string; sourcePath: string }): FinalizeQaStage;
}

type Verdict = Pick<FinalizeQaOutcome, 'status' | 'reasonCode' | 'reason'> &
  Partial<
    Pick<
      FinalizeQaOutcome,
      | 'testedHeadSha'
      | 'testedBaseSha'
      | 'planId'
      | 'qaRunId'
      | 'recheckQaRunId'
      | 'environmentId'
      | 'cases'
    >
  >;

const verdict = (
  status: FinalizeQaOutcome['status'],
  reasonCode: string | null = null,
  reason: string | null = null,
): Verdict => ({ status, reasonCode, reason });
const notVerified = (code: string, reason: string) => verdict('not_verified', code, reason);

/** Says nothing about the commit: the round never got to its end. */
const wasCutShort = (outcome: FinalizeQaOutcome): boolean =>
  outcome.reasonCode === 'in_progress' || outcome.reasonCode === 'round_ended';

/** Both sides of what QA upheld, for the session message and the pull request. */
export function describeUpheldDisputes(outcome: Pick<FinalizeQaOutcome, 'cases'>): string[] {
  return (outcome.cases ?? []).flatMap((c) =>
    c.result === 'upheld' && c.dispute
      ? [
          `- Case ${c.number}, "${c.title}"\n  Agent: ${c.dispute.reason}\n  QA: ${c.dispute.answer}`,
        ]
      : [],
  );
}

/** What the session's timeline says about an outcome a person should know of, or null. */
export function describeFinalizeQaOutcome(result: FinalizeQaRoundResult): string | null {
  const { outcome } = result;
  if (outcome.status === 'passed') {
    const worthKnowing = outcome.reasonCode === 'flaky' || outcome.reasonCode === 'withdrawn';
    return worthKnowing ? `Finalize QA passed. ${outcome.reason ?? ''}`.trim() : null;
  }
  if (outcome.status !== 'failed' && outcome.status !== 'not_verified') return null;
  const failed = outcome.status === 'failed';
  const rounds = outcome.fixRounds ?? 0;
  const after = rounds > 0 ? ` after ${rounds} fix round${rounds === 1 ? '' : 's'}` : '';
  const head = failed
    ? `Finalize QA failed${after}.`
    : isFinalizeQaHubFault(outcome)
      ? 'Finalize QA itself is broken.'
      : `Finalize QA could not verify this commit${after}.`;
  const tail = !result.withholdsAutomation
    ? 'QA is advisory for this project, so it does not hold back the push.' +
      (failed ? ' The pull request says what failed.' : '')
    : failed
      ? 'QA is required, so the run ends here and nothing is pushed. Fix what failed and run Finalize again.'
      : 'QA is required, so nothing is pushed or merged automatically. Push it yourself, or run Finalize again.';
  const disputes = describeUpheldDisputes(outcome);
  return [
    [head, finalizeQaReason(outcome), tail].filter(Boolean).join(' '),
    ...(disputes.length > 0 ? ['', ...disputes] : []),
  ].join('\n');
}

/** The session message when a dispute ends the run. */
export function describeQaDisputeStop(outcome: FinalizeQaOutcome): string {
  return [
    'Finalize QA stopped: the agent and QA disagree, so a person needs to decide. QA is required, so nothing is pushed.',
    '',
    ...describeUpheldDisputes(outcome),
    '',
    'If the agent is right, push anyway. If QA is right, tell the agent to make the change and run Finalize again.',
  ].join('\n');
}

/**
 * What one round has started and must stop, by id. Rows of the Finalize run
 * can belong to its other rounds, so nothing here goes by the run.
 */
interface Held extends HeldQaResources {
  /** The newest environment's QA runs; kept once closed, for the record. */
  qaRunId: string | null;
  recheckQaRunId: string | null;
  planId: string | null;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface ActiveRound extends FinalizeQaRound {
  abort: AbortController;
  checksPassed: Deferred<void>;
  missingData: Deferred<QaTestDataRequest | null>;
  settled: boolean;
  carriedOver?: boolean;
  done: Promise<FinalizeQaRoundResult>;
}

/**
 * The QA stage for one Finalize run and its infra retries, or null when the
 * project has it off (nothing else is looked at then). Call it before the run
 * first awaits: the organization active now is the one the stage works in.
 */
export function beginFinalizeQa(
  deps: FinalizeQaDeps,
  ctx: FinalizeQaContext,
  seams: Partial<FinalizeQaSeams> = {},
): FinalizeQa | null {
  const policy = resolveFinalizeQaPolicy(ctx.project.finalizeQa);
  const { mode } = policy;
  if (mode === 'off') return null;
  const org = currentDbHandle();
  const use: FinalizeQaSeams = { ...production(), ...seams };
  /** The newest pass of this Finalize run, its retries included. */
  let lastPass: FinalizeQaOutcome | null = null;
  /** What the newest round came to, for a round that carries it over. */
  let lastOutcome: FinalizeQaOutcome | null = null;
  /** Commits QA failed, for the record of what was changed since. */
  const failedCommits = new Map<string, QaTestedCommit>();
  /** Cases the newest judged round saw fail or had no data for; the next round tests them first. */
  let failingCaseIds: string[] = [];
  /** Cases whose data was asked for before QA ran. */
  const askedEarly = new Set<string>();
  /** Disputed findings QA has not settled in the agent's favour, by case id. */
  const disputes = new Map<string, QaDispute>();
  let fixRounds = 0;

  return {
    mode,
    stageFor: (run) => createStage(run),
  };

  function createStage(run: {
    runId: string;
    sessionId: string;
    sourcePath: string;
  }): FinalizeQaStage {
    let current: ActiveRound | null = null;
    let lastRound = 0;
    /** The newest round tests the commit of the one before it again. */
    let retest = false;
    const publish = createFinalizeQaProgressPublisher(org, deps.broadcast, run.runId);
    /**
     * Over all rounds: the service hands back the old, stopped environment for
     * an attempt number it has seen at the same commit.
     */
    let environmentsStarted = 0;
    /** What the last dispatched fix turn reported, which is what it can dispute. */
    let dispatched: { report: FinalizeQaReport; headSha: string; testData: boolean } | null = null;
    /** Where the newest tested environment gets its data. */
    let dataSource: QaTestDataSource = { kind: 'no_seed_command', agentMaySet: false };

    function outcomeOf(at: FinalizeQaRound, v: Verdict, held?: Held): FinalizeQaOutcome {
      return {
        mode: mode as FinalizeQa['mode'],
        headSha: at.headSha,
        testedHeadSha: at.headSha,
        testedBaseSha: at.baseSha,
        planId: held?.planId ?? null,
        qaRunId: held?.qaRunId ?? null,
        recheckQaRunId: held?.recheckQaRunId ?? null,
        environmentId: held?.environmentIds.at(-1) ?? null,
        round: at.round,
        fixRounds,
        recordedAt: Date.now(),
        ...v,
      };
    }

    function settle(outcome: FinalizeQaOutcome): FinalizeQaRoundResult {
      const gate = evaluateQaPushGate({
        required: mode === 'required',
        outcome,
        headSha: outcome.headSha,
      });
      return {
        outcome,
        persisted: writeFinalizeQaOutcome(org.db, run.runId, outcome),
        withholdsAutomation: gate.kind === 'refuse',
      };
    }

    async function endRound(): Promise<FinalizeQaRoundResult | null> {
      const round = current;
      if (!round) return null;
      round.abort.abort(new Error('the round ended'));
      const result = await round.done;
      if (current === round) current = null;
      return result;
    }

    return {
      endRound,

      startRound(at) {
        void endRound();
        retest = at.round === lastRound;
        lastRound = at.round;
        const round: ActiveRound = {
          ...at,
          abort: new AbortController(),
          checksPassed: deferred(),
          missingData: deferred(),
          settled: false,
          done: null as never,
        };
        current = round;
        if (ctx.runMode === 'review') {
          // Decided without a lookup: only a run with checks gets QA.
          const skip = decideFinalizeQa({
            project: ctx.project,
            runMode: 'review',
            previewConfig: 'absent',
            qaAgent: null,
          });
          const reason = skip.kind === 'skip' ? skip.reason : null;
          round.settled = true;
          round.missingData.resolve(null);
          round.done = Promise.resolve(
            settle(outcomeOf(at, verdict('skipped', reason?.code, reason?.message))),
          );
          return;
        }
        // Replaced when the round ends. Until then, and if this process dies,
        // the row says there is no result for this commit.
        settle(outcomeOf(at, notVerified('in_progress', 'QA has not finished.')));
        publish();
        const progressTimer = setInterval(publish, use.progressIntervalMs);
        progressTimer.unref?.();
        const stopListening = ctx.signal?.onAbort(() => round.abort.abort(new Error('stopped')));
        void noteChangedFiles(at);
        round.done = runRound(round)
          .then((outcome) => {
            round.settled = true;
            if (outcome.status === 'passed') lastPass = outcome;
            if (!wasCutShort(outcome)) lastOutcome = outcome;
            if (outcome.cases) settleCases(outcome.cases);
            if (outcome.status === 'failed' && round.baseSha) {
              const { headSha, baseSha } = round;
              failedCommits.set(headSha, { headSha, baseSha });
            }
            // The next round's row must not go back to this one's.
            return current === round
              ? { ...settle(outcome), ...(round.carriedOver ? { carriedOver: true } : {}) }
              : { outcome, persisted: false, withholdsAutomation: mode === 'required' };
          })
          .finally(() => {
            stopListening?.();
            clearInterval(progressTimer);
            publish();
          });
      },

      missingData: () => current?.missingData.promise ?? Promise.resolve(null),

      describeRound(result, followUp) {
        try {
          const row = org.stmts.getFinalizeRun.get(run.runId) as FinalizeRunRow | undefined;
          const progress =
            row &&
            loadFinalizeQaProgress(org, { ...row, qa_outcome: JSON.stringify(result.outcome) });
          if (!progress) return null;
          const described: FinalizeQaProgress = {
            ...progress,
            followUp,
            withheld: result.withholdsAutomation,
            ...(retest ? { retest } : {}),
          };
          saveFinalizeQaRound(org, described);
          return described;
        } catch (err) {
          console.error(`[finalize-qa] run=${run.runId}: describing the round failed:`, err);
          return null;
        }
      },

      async finishRound(onWaiting) {
        const round = current;
        if (!round) {
          const none = { round: 0, headSha: '', baseSha: null };
          return {
            outcome: outcomeOf(none, notVerified('not_started', 'QA was not started.')),
            persisted: false,
            withholdsAutomation: mode === 'required',
          };
        }
        round.checksPassed.resolve();
        if (!round.settled) onWaiting();
        const result = await round.done;
        if (current === round) current = null;
        return result;
      },

      planFix(result) {
        const next = decideQaFollowUp({
          mode: mode as FinalizeQa['mode'],
          outcome: result.outcome,
          fixRounds,
          maxFixRounds: policy.maxFixRounds,
          canAddTestData: agentCanAddTestData(dataSource),
        });
        if (next !== 'fix') return { kind: next };
        let report: FinalizeQaReport;
        try {
          report = loadFinalizeQaReport(org, { id: run.runId, qa_outcome: null }, result.outcome);
        } catch (err) {
          // Without the evidence there is nothing to ask the agent for. Only a
          // failed round may end the run over it.
          console.error(`[finalize-qa] run=${run.runId}: reading the results failed:`, err);
          return { kind: result.outcome.status === 'failed' ? 'exhausted' : 'none' };
        }
        fixRounds += 1;
        const testData =
          agentCanAddTestData(dataSource) &&
          !!result.outcome.cases?.some((c) => c.reasonCode === 'missing_test_data');
        dispatched = { report, headSha: result.outcome.testedHeadSha, testData };
        const outcome = { ...result.outcome, fixRounds };
        return {
          kind: 'dispatch',
          findings: {
            report,
            fixRound: fixRounds,
            maxFixRounds: policy.maxFixRounds,
            testData: testData ? { source: dataSource, projectId: ctx.project.id } : null,
          },
          result: settle(outcome),
        };
      },

      recordDisputes(reply) {
        if (!dispatched) return 0;
        const { report, headSha, testData } = dispatched;
        const raised = detectQaDisputes(reply);
        const cases = (report.outcome?.cases ?? []).filter(
          (c) =>
            (c.result === 'failed' || (testData && c.reasonCode === 'missing_test_data')) &&
            raised.has(c.number),
        );
        for (const c of cases) {
          const reported = report.cases.find((r) => r.number === c.number);
          const missing = c.result !== 'failed';
          disputes.set(c.caseId, {
            about: missing ? 'missing_data' : 'failure',
            finding: (missing ? reported?.missingData : reported?.actual) ?? '',
            reason: raised.get(c.number)!,
            headSha,
          });
        }
        return cases.length;
      },
    };

    /** Remember what the next round needs from this one's cases. */
    function settleCases(cases: readonly FinalizeQaCaseOutcome[]): void {
      failingCaseIds = cases
        .filter(
          (c) =>
            c.result === 'failed' ||
            c.result === 'upheld' ||
            failedUnconfirmed(c) ||
            lacksFinalizeQaTestData(c),
        )
        .map((c) => c.caseId);
      for (const c of cases) {
        // Upheld or not decided: it still belongs next to the case.
        if (c.result !== 'upheld' && c.result !== 'not_verified') disputes.delete(c.caseId);
      }
    }

    /** For the QA report: what the change's files differ in from the commits that failed. */
    async function noteChangedFiles({ baseSha, headSha }: FinalizeQaRound): Promise<void> {
      if (!baseSha) return;
      for (const failed of [...failedCommits.values()]) {
        if (failed.headSha === headSha) continue;
        try {
          const git = use.git(run.sourcePath);
          const paths = await qaFilesChangedBetween(git, failed, { baseSha, headSha });
          recordQaFix(
            { stmts: org.stmts },
            {
              ...{ projectId: ctx.project.id, runId: run.runId },
              ...{ since: failed.headSha, head: headSha, fix: describeQaFix(paths) },
            },
          );
        } catch (err) {
          console.warn(`[finalize-qa] run=${run.runId}: changed files unknown: ${errorText(err)}`);
        }
      }
    }

    async function runRound(round: ActiveRound): Promise<FinalizeQaOutcome> {
      const { signal } = round.abort;
      const held: Held = {
        environments: null,
        environmentIds: [],
        qaRunId: null,
        recheckQaRunId: null,
        openQaRunId: null,
        planId: null,
      };
      try {
        return outcomeOf(round, await testCommit(round, held), held);
      } catch (err) {
        if (signal.aborted) {
          const reason = 'The Finalize round ended before QA finished.';
          return outcomeOf(round, notVerified('round_ended', reason), held);
        }
        const code = err instanceof CannotVerify ? err.code : 'error';
        if (code === 'error') console.error(`[finalize-qa] run=${run.runId} failed:`, err);
        return outcomeOf(round, notVerified(code, errorText(err)), held);
      } finally {
        round.missingData.resolve(null);
        const cut = signal.aborted;
        closeQaRun(held);
        // A few seconds at most, and only while a video is being completed.
        await finishQaRunVideos([held.qaRunId, held.recheckQaRunId]);
        // Before the abort below, which would record every stop as `cancelled`.
        stopHeldEnvironments(held, cut ? 'cancelled' : 'qa_finished');
        // Stops the drafting session, a wait nobody needs any more, and an
        // environment whose row was not written yet.
        round.abort.abort(new Error('the round ended'));
      }
    }

    function closeQaRun(held: Held): void {
      closeHeldQaRun({
        org,
        deps,
        projectId: ctx.project.id,
        held,
        closeBrowser: use.closeBrowser,
      });
    }

    async function testCommit(round: ActiveRound, held: Held): Promise<Verdict> {
      const { signal } = round.abort;
      const { headSha, baseSha } = round;
      const earlier = round.carriesOver ? (lastOutcome ?? outcomeOfPreviousRun()) : null;
      if (earlier) round.carriedOver = true;
      if (earlier && earlier.status !== 'passed') {
        const { status, reasonCode, reason, testedHeadSha, testedBaseSha } = earlier;
        const { planId, qaRunId, recheckQaRunId, environmentId, cases } = earlier;
        return {
          ...verdict(status, reasonCode, reason),
          ...{ testedHeadSha, testedBaseSha, planId, qaRunId, recheckQaRunId, environmentId },
          ...(cases ? { cases } : {}),
        };
      }
      const kept = earlier ?? (await unlessAborted(keptPass(round), signal));
      if (kept) {
        return {
          ...(kept.testedHeadSha === headSha
            ? verdict('passed', 'kept', 'QA already passed on this commit.')
            : verdict(
                'passed',
                'kept_after_rebase',
                `Kept from ${kept.testedHeadSha.slice(0, 12)}: the branch's own changes are the same, and ${
                  round.carriedOver
                    ? 'what the base gained merges with them cleanly'
                    : 'the base moved only on other files'
                }.`,
              )),
          testedHeadSha: kept.testedHeadSha,
          testedBaseSha: kept.testedBaseSha,
          planId: kept.planId,
          qaRunId: kept.qaRunId,
          recheckQaRunId: kept.recheckQaRunId ?? null,
          environmentId: kept.environmentId,
          ...(kept.cases ? { cases: kept.cases } : {}),
        };
      }
      if (!baseSha) {
        return notVerified('base_unknown', 'The commit this branch starts from is unknown.');
      }

      const preview = await unlessAborted(previewConfigAt(headSha), signal);
      const decision = decideFinalizeQa({
        project: ctx.project,
        runMode: ctx.runMode,
        previewConfig: preview === null ? 'absent' : preview === 'unresolved' ? preview : 'present',
        qaAgent: findProjectQaAgent(ctx.project),
      });
      if (decision.kind === 'skip') {
        const { code, message } = decision.reason;
        // Not a choice the project made, so it must not read as one.
        return code === 'preview_config_unreadable'
          ? notVerified(code, message)
          : verdict('skipped', code, message);
      }

      dataSource = qaTestDataSource({
        preview: preview === 'unresolved' ? null : preview,
        devServer: ctx.project.prEnv?.devServer,
        localInstall: isLocalBundledServer(),
      });

      const environments = withDbHandle(org, use.environments);
      held.environments = environments;
      // This round's own budget, whatever earlier rounds used.
      let booted = 0;
      const boot = () => {
        booted += 1;
        return bootEnvironment(environments, round, decision.environment, held);
      };
      const booting = boot();
      booting.catch(() => {});

      const session = org.stmts.getSession.get(run.sessionId) as SessionRow | undefined;
      const ownerUserId = session?.owner_user_id ?? null;
      const prepared = await within(
        (stop) =>
          use.preparePlan(deps, {
            project: ctx.project,
            runId: run.runId,
            sessionId: run.sessionId,
            sourcePath: run.sourcePath,
            baseSha,
            headSha,
            maxCases: policy.maxCases,
            ownerUserId,
            org,
            signal: stop,
          }),
        PLAN_LIMIT_MS,
        signal,
        'Drafting the QA cases',
      );
      if (prepared.kind === 'nothing_to_test') {
        return verdict('nothing_to_test', `decided_by_${prepared.source}`, prepared.reason);
      }
      if (prepared.kind === 'failed') {
        return notVerified(`drafting_${prepared.code}`, prepared.error);
      }
      held.planId = prepared.plan.id;
      round.missingData.resolve(requestMissingData(prepared.cases, headSha));

      let env = await booting;
      for (;;) {
        // Before the status is judged: a stop on purpose is not a lost machine.
        if (env.stopReason === 'stopped_by_admin') {
          return notVerified(
            'environment_stopped',
            'An admin stopped the QA environment, so QA could not verify this commit.',
          );
        }
        const usable = judgeQaEnvironment(env.status, booted);
        if (usable === 'app_failed') {
          return verdict(
            'failed',
            'environment_failed',
            `The app did not start at this commit. ${env.detail ?? ''}`.trim(),
          );
        }
        if (usable === 'lost') {
          return notVerified(
            'environment_lost',
            `The QA environment was lost ${booted} times. ${env.detail ?? ''}`.trim(),
          );
        }
        if (usable === 'replace') {
          env = await boot();
          continue;
        }
        await unlessAborted(round.checksPassed.promise, signal);
        // It may have died, or reached its deadline, while the checks ran.
        env = await refreshQaEnvironment(environments, env, signal);
        if (env.status !== 'ready') continue;

        const result = await testEnvironment(prepared, env, held, ownerUserId, round, signal);
        closeQaRun(held);
        // Every case was seen working, whatever became of the machine since.
        if (result.status === 'passed') return result;
        // Any other verdict only counts if the environment outlived the test.
        // If not, the top of the loop decides, as for one that never came up.
        env = await refreshQaEnvironment(environments, env, signal);
        if (env.status !== 'ready') continue;
        return result;
      }
    }

    /** What `missingData` answers for these cases. */
    function requestMissingData(
      cases: readonly QaCaseRow[],
      headSha: string,
    ): QaTestDataRequest | null {
      if (policy.maxFixRounds === 0 || !agentCanAddTestData(dataSource)) return null;
      const lacking = cases.flatMap((c, i) =>
        c.missing_data && !askedEarly.has(c.id)
          ? [{ id: c.id, number: i + 1, title: c.title, steps: c.steps, data: c.missing_data }]
          : [],
      );
      if (lacking.length === 0) return null;
      for (const { id } of lacking) askedEarly.add(id);
      // The commit that adds the data is the first chance to test them.
      failingCaseIds = [...new Set([...failingCaseIds, ...lacking.map((c) => c.id)])];
      return {
        headSha,
        cases: lacking.map(({ id: _id, data, ...c }) => ({ ...c, missingData: data })),
        source: dataSource,
        projectId: ctx.project.id,
      };
    }

    async function previewConfigAt(headSha: string): Promise<PreviewConfig | null | 'unresolved'> {
      // Not `probePreviewConfigAtSha`: it reads an invalid deploy.yaml as no
      // preview stack, which would test the dev server, or nothing, instead.
      try {
        return await use.readPreviewConfig(ctx.project, headSha, run.sourcePath, org);
      } catch (err) {
        console.warn(
          `[finalize-qa] run=${run.runId}: preview settings unreadable: ${errorText(err)}`,
        );
        return 'unresolved';
      }
    }

    /** A pass that still counts for this commit, though it was recorded on another. */
    async function keptPass(round: FinalizeQaRound): Promise<FinalizeQaOutcome | null> {
      const pass = lastPass ?? (ctx.automated ? passOfPreviousRun() : null);
      if (!pass?.testedBaseSha || !round.baseSha) return null;
      const counts = await qaPassStillCounts(
        use.git(run.sourcePath),
        { baseSha: pass.testedBaseSha, headSha: pass.testedHeadSha },
        { baseSha: round.baseSha, headSha: round.headSha },
      );
      return counts ? pass : null;
    }

    /**
     * The session's previous run, when that passed QA. Only automation reuses
     * it: a person who runs Finalize again asked for a new result.
     */
    function passOfPreviousRun(): FinalizeQaOutcome | null {
      const outcome = outcomeOfPreviousRun();
      return outcome?.status === 'passed' ? outcome : null;
    }

    /** What QA said in the session's previous run, unless cases were approved since. */
    function outcomeOfPreviousRun(): FinalizeQaOutcome | null {
      const row = org.db
        .prepare(
          `SELECT qa_outcome FROM finalize_runs
            WHERE session_id = ? AND id != ? AND qa_outcome IS NOT NULL
            ORDER BY started_at DESC, rowid DESC LIMIT 1`,
        )
        .get(run.sessionId, run.runId) as { qa_outcome: string } | undefined;
      const earlier = parseFinalizeQaOutcome(row?.qa_outcome);
      if (!earlier || wasCutShort(earlier)) return null;
      // Cases approved after its plan was made have not been run.
      const plan = earlier.planId ? org.stmts.getQaPlan.get(earlier.planId) : undefined;
      const plannedAt = plan
        ? Date.parse(`${plan.created_at.replace(' ', 'T')}Z`)
        : earlier.recordedAt;
      const approved = withDbHandle(org, () =>
        approvedAcceptanceCases(run.sessionId, ctx.project.id),
      );
      const approvedAt = Date.parse(approved?.decision?.at ?? '');
      return approvedAt > plannedAt ? null : earlier;
    }

    function bootEnvironment(
      environments: QaEnvironmentService,
      round: ActiveRound,
      environment: FinalizeQaEnvironmentSource,
      held: Held,
    ): Promise<QaEnvironment> {
      return bootQaEnvironment(
        environments,
        {
          runId: run.runId,
          sessionId: run.sessionId,
          project: ctx.project,
          environment,
          sourcePath: run.sourcePath,
          headSha: round.headSha,
          attempt: ++environmentsStarted,
          qaTimeoutMinutes: policy.timeoutMinutes,
        },
        held,
        round.abort.signal,
      );
    }

    /** Every case once, then the failing ones again, within the QA time limit. */
    async function testEnvironment(
      prepared: { plan: QaPlanRow; cases: QaCaseRow[] },
      env: QaEnvironment,
      held: Held,
      ownerUserId: string | null,
      round: FinalizeQaRound,
      signal: AbortSignal,
    ): Promise<Verdict> {
      held.qaRunId = null;
      held.recheckQaRunId = null;
      const minutes = policy.timeoutMinutes;
      const limit = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const attempts = new Map<string, QaAttempt[]>(prepared.cases.map((c) => [c.id, []]));

      /** One QA run over `caseIds`. Null when it ran its course. */
      const attempt = async (
        caseIds: readonly string[],
        opts: Parameters<typeof launchQaRun>[2],
      ): Promise<QaStop | null> => {
        const run = await runHeldQaRun({
          org,
          deps,
          use,
          plan: prepared.plan,
          opts,
          held,
          signal: AbortSignal.any([signal, limit.signal]),
          onCreated: (created) => {
            if (opts.scope === 'full') held.qaRunId = created.id;
            else held.recheckQaRunId = created.id;
          },
          onStarted: () => (timer ??= setTimeout(() => limit.abort(), minutes * MINUTE_MS)),
        });
        signal.throwIfAborted();
        const results = new Map(
          run.qaRunId
            ? org.stmts.listQaResultsByRun.all(run.qaRunId).map((r) => [r.case_id, r])
            : [],
        );
        for (const id of run.qaRunId ? caseIds : []) {
          const r = results.get(id);
          attempts.get(id)!.push({
            qaRunId: run.qaRunId!,
            verdict: r?.verdict ?? null,
            actual: r?.actual ?? '',
            missingData: r ? qaMissingData(r) : null,
            login: r ? qaLoginBlock(r) : null,
          });
        }
        return limit.signal.aborted && run.stop
          ? { code: 'timeout', reason: `QA did not finish within ${minutes} minutes.` }
          : run.stop;
      };

      const base = {
        environmentId: env.id,
        startedBy: ownerUserId,
        ownerUserId,
        caseNotes: new Map([...disputes].map(([id, d]) => [id, renderQaDispute(d)])),
      };
      try {
        let stop = await attempt([...attempts.keys()], {
          ...base,
          scope: 'full',
          firstCaseIds: failingCaseIds,
        });
        const again = [...attempts].filter(([, a]) => qaCaseNeedsRecheck(a)).map(([id]) => id);
        if (!stop && again.length > 0) {
          closeQaRun(held);
          // A machine that died under the test makes working cases fail.
          const alive = await refreshQaEnvironment(held.environments!, env, signal);
          // If it is gone the caller replaces it and starts over.
          if (judgeQaEnvironment(alive.status, 0) === 'usable') {
            stop = await attempt(again, {
              ...base,
              scope: 'failed_only',
              caseIds: again,
              seedNote: SECOND_ATTEMPT_NOTE,
            });
          }
        }
        const judged = prepared.cases.map((c, i) =>
          judgeQaCase(
            {
              caseId: c.id,
              number: i + 1,
              title: c.title,
              attempts: attempts.get(c.id)!,
              dispute: disputes.get(c.id),
            },
            round.headSha,
          ),
        );
        return {
          ...judgeQaRound(judged, stop, testDataSetupForPerson(dataSource)),
          cases: judged.map(storedCase),
        };
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

/** The texts stay in the QA run's results. */
function storedCase({
  actual: _actual,
  missingData: _missing,
  login: _login,
  ...stored
}: JudgedQaCase): FinalizeQaCaseOutcome {
  return stored;
}
