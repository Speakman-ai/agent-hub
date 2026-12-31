/**
 * The numbers of the QA report, from the rounds of each change. Pure: the rows
 * come from `qa-report.ts`, and what each number means in words is
 * `QA_REPORT_DEFINITIONS` in shared/utils/qaReport.ts.
 *
 * Findings are followed per case over the rounds of a change, oldest first. One
 * that failed twice stays open until the case is judged again:
 *
 *   | then                | the files that changed in between | it counts as        |
 *   | ------------------- | --------------------------------- | ------------------- |
 *   | withdrawn           | any                               | wrong               |
 *   | passed (or flaky)   | product code, or not recorded     | caught              |
 *   | passed (or flaky)   | only test data, tests or docs     | test data           |
 *   | passed (or flaky)   | none, or the same commit          | flaky               |
 *   | never passed        |                                   | unsettled           |
 *
 * The files are compared between the last commit it failed on and the one it
 * passed on. A case that lacked test data and was judged on a later commit counts
 * as test data, whatever else changed.
 */
import {
  isFinalizeQaHubFault,
  lacksFinalizeQaTestData,
  type FinalizeQaOutcome,
} from '../../shared/utils/finalizeQa.js';
import type { FinalizeQaFollowUp } from '../../shared/utils/finalizeQaProgress.js';
import type { QaHistoryResult } from '../../shared/utils/qaHistory.js';
import {
  QA_REPORT_MIN_FOR_TENTH,
  type QaReport,
  type QaReportGroup,
  type QaReportOutage,
  type QaReportReason,
  type QaReportSpread,
} from '../../shared/utils/qaReport.js';
import type { QaFixFiles } from './qa-fix-files.js';

/** A finished round, as far as the report needs it. */
export interface QaRoundFacts {
  runId: string;
  /** When its result came in. Epoch ms. */
  at: number;
  /** Null for one that ended without a result. */
  outcome: Pick<
    FinalizeQaOutcome,
    'status' | 'reasonCode' | 'testedHeadSha' | 'cases' | 'qaRunId' | 'qaFault'
  > | null;
  followUp: FinalizeQaFollowUp | null;
  /** The same commit was tested again, after a dispute. */
  retest: boolean;
  /** Null when it is not known. A failed check means QA was not waited for. */
  checks: { endedAt: number; failed: boolean } | null;
  environment: { startedAt: number | null; readyAt: number | null } | null;
  /** How long the QA agent tested. Null when it did not, or it was not stored. */
  testedMs: number | null;
}

export interface QaChangeRounds {
  result: QaHistoryResult;
  /** Outcome code of the newest round. */
  reasonCode: string | null;
  fixRounds: number;
  /** Oldest first. */
  rounds: readonly QaRoundFacts[];
  /** What changed between two tested commits, by `fixKey`. */
  fixes: ReadonlyMap<string, QaFixFiles['changed']>;
}

export const fixKey = (since: string, head: string) => `${since} ${head}`;

export interface QaCaughtBug {
  /** Null when the app did not start. */
  caseId: string | null;
  title: string;
  at: number;
  /** The QA runs that saw it fail, the last one first. */
  failedIn: string[];
  /** It is not recorded which files the fix changed. */
  unchecked: boolean;
}

export interface QaChangeFacts {
  result: QaHistoryResult;
  reason: QaReportReason | null;
  caught: QaCaughtBug[];
  wrong: number;
  flaky: number;
  testData: number;
  unsettled: number;
  /** Null when it was not measured. */
  waitedMs: number | null;
  /** Null when there was no fix round, or it was not measured. */
  fixingMs: number | null;
  startUpMs: number[];
  testingMs: number[];
  /** Rounds that say whether QA itself worked. */
  health: Array<{ at: number; works: boolean }>;
}

/** The group an outcome code of a `not_verified` change belongs to. */
export function qaReportReason(code: string | null): QaReportReason {
  if (isFinalizeQaHubFault({ status: 'not_verified', reasonCode: code })) return 'qa_fault';
  switch (code) {
    case 'login_refused':
    case 'login_broken':
      return 'login';
    case 'missing_test_data':
      return 'missing_data';
    case 'environment_lost':
      return 'machine_lost';
    case 'timeout':
    case 'drafting_timeout':
      return 'timeout';
    case 'cases_blocked':
      return 'blocked';
    case 'failure_unconfirmed':
      return 'unconfirmed';
    default:
      return 'other';
  }
}

/** A pass kept from an earlier round: nothing was tested. */
const wasKept = (o: QaRoundFacts['outcome']) =>
  o?.status === 'passed' && !!o.reasonCode?.startsWith('kept');

const wasCancelled = (r: QaRoundFacts) =>
  !r.outcome || r.outcome.reasonCode === 'round_ended' || r.followUp?.kind === 'cancelled';

/** How long the change waited for this round of QA alone. Null when it is not known. */
function waited(r: QaRoundFacts): number | null {
  if (wasKept(r.outcome)) return 0;
  if (r.retest) {
    const started = r.environment?.startedAt ?? null;
    return started === null ? null : Math.max(0, r.at - started);
  }
  if (r.followUp?.kind === 'cancelled' && r.followUp.why === 'checks_failed') return 0;
  if (!r.checks) return wasCancelled(r) ? 0 : null;
  if (r.checks.failed && wasCancelled(r)) return 0;
  return Math.max(0, r.at - r.checks.endedAt);
}

const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

function asksForFix(r: QaRoundFacts, fixRounds: number): boolean {
  if (r.followUp) return r.followUp.kind === 'fix';
  // A rebuilt round does not say what came next.
  return (
    fixRounds > 0 &&
    (r.outcome?.status === 'failed' || !!r.outcome?.cases?.some(lacksFinalizeQaTestData))
  );
}

interface OpenFinding {
  title: string;
  failedIn: string[];
  /** The last commit it was seen on. */
  head: string;
}

export function qaChangeFacts(change: QaChangeRounds): QaChangeFacts {
  const { rounds } = change;
  const facts: QaChangeFacts = {
    result: change.result,
    reason: change.result === 'not_verified' ? qaReportReason(change.reasonCode) : null,
    ...{ caught: [], wrong: 0, flaky: 0, testData: 0, unsettled: 0 },
    ...{ waitedMs: null, fixingMs: null, startUpMs: [], testingMs: [], health: [] },
  };

  const failing = new Map<string | null, OpenFinding>();
  /** Cases without test data, with the commit that was missing it. */
  const lacking = new Map<string, string>();
  const settle = (key: string | null, r: QaRoundFacts): 'open' | 'settled' => {
    const finding = failing.get(key);
    if (!finding) return 'open';
    failing.delete(key);
    const head = r.outcome!.testedHeadSha;
    const changed = finding.head === head ? 'none' : change.fixes.get(fixKey(finding.head, head));
    if (changed === 'none') facts.flaky += 1;
    else if (changed === 'test_data') facts.testData += 1;
    else {
      facts.caught.push({
        caseId: key,
        title: finding.title,
        at: r.at,
        failedIn: finding.failedIn,
        unchecked: changed === undefined,
      });
    }
    return 'settled';
  };
  const fail = (key: string | null, title: string, failedIn: string[], head: string) =>
    failing.set(key, { title, failedIn, head });

  for (const r of rounds) {
    const { outcome } = r;
    if (r.environment?.startedAt && r.environment.readyAt && !wasKept(outcome)) {
      facts.startUpMs.push(r.environment.readyAt - r.environment.startedAt);
    }
    if (r.testedMs !== null && !wasKept(outcome)) facts.testingMs.push(r.testedMs);
    if (!outcome || wasKept(outcome)) continue;
    const head = outcome.testedHeadSha;
    const cases = outcome.cases ?? [];
    if (outcome.qaFault || isFinalizeQaHubFault(outcome))
      facts.health.push({ at: r.at, works: false });
    else if (cases.length > 0 || outcome.status === 'failed') {
      facts.health.push({ at: r.at, works: true });
    }

    if (outcome.status === 'failed' && cases.length === 0) {
      fail(null, 'The app did not start', [], head);
      continue;
    }
    if (cases.length > 0) settle(null, r);
    for (const c of cases) {
      const attempts = c.attempts.map((a) => a.qaRunId).reverse();
      const lackedAt = lacking.get(c.caseId);
      if (c.result !== 'not_verified') lacking.delete(c.caseId);
      if (lackedAt !== undefined && c.result !== 'not_verified' && lackedAt !== head) {
        facts.testData += 1;
      }
      switch (c.result) {
        case 'failed':
        case 'upheld':
          fail(c.caseId, c.title, attempts, head);
          break;
        case 'withdrawn':
          // The agent can also dispute that test data is missing, which is no failure.
          if (failing.delete(c.caseId) || lackedAt === undefined) facts.wrong += 1;
          break;
        case 'flaky':
          if (settle(c.caseId, r) === 'open') facts.flaky += 1;
          break;
        case 'passed':
          settle(c.caseId, r);
          break;
        case 'not_verified':
          if (lacksFinalizeQaTestData(c)) lacking.set(c.caseId, head);
          break;
      }
    }
  }
  facts.unsettled = failing.size;

  const waits = rounds.map(waited);
  if (rounds.length > 0 && !waits.includes(null)) facts.waitedMs = sum(waits as number[]);

  const fixing = rounds.flatMap((r, i) => {
    if (!asksForFix(r, change.fixRounds)) return [];
    const next = rounds.findIndex((n, j) => j > i && !wasCancelled(n));
    if (next < 0 || waits[next] === null) return [];
    return [Math.max(0, rounds[next]!.at - waits[next]! - r.at)];
  });
  if (fixing.length > 0) facts.fixingMs = sum(fixing);
  return facts;
}

export const wasTested = (f: Pick<QaChangeFacts, 'result'>) =>
  f.result === 'passed' || f.result === 'failed' || f.result === 'not_verified';

/** QA gave a result, which is what the advice takes its shares of. */
const wasJudged = (f: QaChangeFacts) => f.result === 'passed' || f.result === 'failed';

/** One QA broke down on before the first case would pull the time down, not up. */
const wasTimed = (f: QaChangeFacts) =>
  wasTested(f) && f.testingMs.length > 0 && f.waitedMs !== null;

/** Whether a change is behind a number of the report. */
export function inQaReportGroup(f: QaChangeFacts, missed: boolean, group: QaReportGroup): boolean {
  switch (group) {
    case 'tested':
      return wasTested(f);
    case 'caught':
      return f.caught.length > 0;
    case 'wrong':
      return f.wrong > 0;
    case 'flaky':
      return f.flaky > 0;
    case 'test_data':
      return f.testData > 0;
    case 'unsettled':
      return f.unsettled > 0;
    case 'could_not_test':
      return f.result === 'not_verified';
    case 'timed':
      return wasTimed(f);
    case 'fixed':
      return f.fixingMs !== null;
    case 'missed':
      return missed;
    case 'nothing_to_test':
      return f.result === 'nothing_to_test';
    default:
      return f.reason !== null && group === `could_not_test.${f.reason}`;
  }
}

/** Nearest-rank, so every number shown is one that was measured. */
export function qaReportSpread(values: readonly number[]): QaReportSpread {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number) => sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
  return {
    medianMs: at(0.5),
    slowestTenthMs: sorted.length >= QA_REPORT_MIN_FOR_TENTH ? at(0.9) : null,
    longestMs: sorted.at(-1) ?? null,
    count: sorted.length,
  };
}

/** Fewer faults in a row are a hiccup, and only show among the reasons. */
const MIN_OUTAGE_ROUNDS = 3;

export function qaReportOutages(
  changes: ReadonlyArray<Pick<QaChangeFacts, 'health'>>,
): QaReportOutage[] {
  const events = changes
    .flatMap(({ health }, change) => health.map((h) => ({ ...h, change })))
    .sort((a, b) => a.at - b.at);
  const outages: QaReportOutage[] = [];
  let faults: typeof events = [];
  const close = (ongoing: boolean) => {
    if (faults.length >= MIN_OUTAGE_ROUNDS) {
      outages.push({
        from: faults[0]!.at,
        to: faults.at(-1)!.at,
        changes: new Set(faults.map((f) => f.change)).size,
        ongoing,
      });
    }
    faults = [];
  };
  for (const e of events) {
    if (e.works) close(false);
    else faults.push(e);
  }
  close(true);
  return outages;
}

export type QaReportCounts = Omit<
  QaReport,
  'days' | 'from' | 'to' | 'mode' | 'partial' | 'catches'
>;

export function aggregateQaReport(
  changes: ReadonlyArray<{ facts: QaChangeFacts; missed: boolean }>,
): QaReportCounts {
  const all = changes.map((c) => c.facts);
  const count = (group: QaReportGroup) =>
    changes.filter((c) => inQaReportGroup(c.facts, c.missed, group)).length;
  const total = (of: (f: QaChangeFacts) => number) => sum(all.map(of));

  const reasons = new Map<QaReportReason, number>();
  for (const { reason } of all) if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  return {
    tested: count('tested'),
    passed: all.filter((f) => f.result === 'passed').length,
    failed: all.filter((f) => f.result === 'failed').length,
    couldNotTest: count('could_not_test'),
    reasons: [...reasons]
      .map(([reason, n]) => ({ reason, changes: n }))
      .sort((a, b) => b.changes - a.changes),
    outages: qaReportOutages(all),
    nothingToTest: count('nothing_to_test'),
    caught: total((f) => f.caught.length),
    caughtUnchecked: total((f) => f.caught.filter((c) => c.unchecked).length),
    wrong: total((f) => f.wrong),
    wrongChanges: all.filter((f) => wasJudged(f) && f.wrong > 0).length,
    unsettled: total((f) => f.unsettled),
    flaky: total((f) => f.flaky),
    testData: total((f) => f.testData),
    missed: count('missed'),
    missedJudged: changes.filter((c) => c.missed && wasJudged(c.facts)).length,
    waited: qaReportSpread(all.filter(wasTimed).map((f) => f.waitedMs!)),
    fixing: qaReportSpread(all.flatMap((f) => f.fixingMs ?? [])),
    startUp: qaReportSpread(all.flatMap((f) => f.startUpMs)),
    testing: qaReportSpread(all.flatMap((f) => f.testingMs)),
  };
}
