/**
 * What a Finalize QA round found, read back from stored rows: the cases with
 * their evidence, or why the app did not start. It feeds the fix turn after a
 * failed round and `finalize.sh qa`. The environment is gone by then.
 */
import type { DbHandle } from '../db.js';
import { parseQaCaseEvidence, type QaCaseEvidence } from '../qa-case-evidence.js';
import { loadQaProjectPasswords } from '../qa-environments.js';
import { redactQaSecrets } from '../qa-secret-redaction.js';
import { parseQaArtifactIds, type QaScreenshot } from '../qa-results.js';
import { qaLoginBlock, type QaLoginBlock } from '../qa-logins.js';
import { qaMissingData, qaRunCaseIds } from '../qa-status.js';
import { qaScreenSizeOf, type QaScreenSize } from '../../shared/utils/qaScreenSize.js';
import {
  parseFinalizeQaOutcome,
  type FinalizeQaCaseOrigin,
  type FinalizeQaCaseOutcome,
  type FinalizeQaOutcome,
} from '../../shared/utils/finalizeQa.js';
import type { ArtifactRow, FinalizeRunRow, QaResultRow, QaRunRow, QaVerdict } from '../types.js';
import { createQaEnvironmentStore } from './qa-environment-store.js';
import { judgeQaCase } from './qa-verdict-policy.js';
import { extractFailureExcerpt } from './step-runner.js';

export interface FinalizeQaAttemptReport {
  /** The QA run the screenshots belong to. */
  qaRunId: string;
  /** Null when the run ended before the case was tested. */
  verdict: QaVerdict | null;
  actual: string;
  /** Which records do not exist, when that is why the case is `blocked`. */
  missingData: string | null;
  /** Which account could not sign in, when that is why the case is `blocked`. */
  login?: QaLoginBlock | null;
  notes: string;
  /** Null when the browser was not recorded while the case ran. */
  evidence: QaCaseEvidence | null;
  screenshots: QaScreenshot[];
}

/** The fields next to `attempts` are those of the newest attempt with a verdict. */
export interface FinalizeQaCaseReport extends Omit<FinalizeQaAttemptReport, 'qaRunId'> {
  /** 1-based position in the plan; the same in every round. */
  number: number;
  title: string;
  steps: string;
  expected: string;
  screenSize: QaScreenSize;
  /** Null on a case from before this was recorded. */
  origin: FinalizeQaCaseOrigin | null;
  result: FinalizeQaCaseOutcome['result'];
  reasonCode: FinalizeQaCaseOutcome['reasonCode'];
  dispute: FinalizeQaCaseOutcome['dispute'];
  /** Oldest first; a second one only after a failure. */
  attempts: FinalizeQaAttemptReport[];
}

export interface FinalizeQaBootFailure {
  detail: string;
  /** The bring-up step it failed in, when the log names one. */
  step: string | null;
  /** Lines around the errors in that step's log. Empty when none were recognized. */
  excerpt: string[];
  tail: string[];
}

export interface FinalizeQaReport {
  outcome: FinalizeQaOutcome | null;
  /** The QA run of the first attempts. Its commit can be older than the outcome's. */
  qaRunId: string | null;
  testedHeadSha: string | null;
  cases: FinalizeQaCaseReport[];
  boot: FinalizeQaBootFailure | null;
}

const BOOT_TAIL_LINES = 40;
const BOOT_EXCERPT_LINES = 80;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const STEP_MARKER = '==> ';

export function describeBootFailure(detail: string | null, log: string): FinalizeQaBootFailure {
  const lines = log
    .replace(ANSI_RE, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const from = lines.map((l) => l.startsWith(STEP_MARKER)).lastIndexOf(true);
  const step = from >= 0 ? lines[from]!.slice(STEP_MARKER.length) : null;
  const own = lines.slice(from + 1);
  return {
    detail: detail ?? 'The environment failed to start.',
    step,
    excerpt: extractFailureExcerpt(own, BOOT_EXCERPT_LINES),
    tail: own.slice(-BOOT_TAIL_LINES),
  };
}

/**
 * The QA runs of the round to report, oldest first. An environment is tested
 * once: every case, then the failing ones again, so its runs are the attempts.
 */
function qaRunsToReport(
  org: DbHandle,
  finalizeRunId: string,
  outcome: FinalizeQaOutcome,
): QaRunRow[] {
  const named = [outcome.qaRunId, outcome.recheckQaRunId].flatMap((id) => {
    const row = id ? org.stmts.getQaRun.get(id) : undefined;
    return row ? [row] : [];
  });
  // While the next round is going its outcome names no QA run yet; what the
  // agent is fixing is still the one before.
  if (named.length > 0 || outcome.status !== 'not_verified') return named;
  return org.db
    .prepare(
      `SELECT * FROM qa_runs WHERE finalize_environment_id = (
         SELECT q.finalize_environment_id FROM qa_runs q
           JOIN finalize_qa_environments e ON e.id = q.finalize_environment_id
          WHERE e.run_id = ? ORDER BY q.iteration DESC LIMIT 1)
        ORDER BY iteration`,
    )
    .all(finalizeRunId) as QaRunRow[];
}

function attemptReport(
  org: DbHandle,
  qaRun: QaRunRow,
  r: QaResultRow | undefined,
): FinalizeQaAttemptReport {
  return {
    qaRunId: qaRun.id,
    verdict: r?.verdict ?? null,
    actual: r?.actual ?? '',
    missingData: r ? qaMissingData(r) : null,
    login: r ? qaLoginBlock(r) : null,
    notes: r?.notes ?? '',
    evidence: parseQaCaseEvidence(r?.evidence),
    screenshots: r ? screenshotsOf(org, qaRun, r.screenshot_artifact_ids) : [],
  };
}

function screenshotsOf(org: DbHandle, qaRun: QaRunRow, rawIds: string): QaScreenshot[] {
  return parseQaArtifactIds(rawIds).flatMap((id) => {
    const row = org.stmts.getArtifact.get(id) as ArtifactRow | undefined;
    return row && row.session_id === qaRun.session_id
      ? [{ id, filename: row.filename, contentType: row.content_type }]
      : [];
  });
}

export function loadFinalizeQaReport(
  org: DbHandle,
  run: Pick<FinalizeRunRow, 'id' | 'qa_outcome'>,
  outcome: FinalizeQaOutcome | null = parseFinalizeQaOutcome(run.qa_outcome),
): FinalizeQaReport {
  const { stmts } = org;
  const report: FinalizeQaReport = {
    outcome,
    qaRunId: null,
    testedHeadSha: outcome?.testedHeadSha ?? null,
    cases: [],
    boot: null,
  };
  if (!outcome) return report;

  if (outcome.reasonCode === 'environment_failed' && outcome.environmentId) {
    const store = createQaEnvironmentStore(org.db);
    const env = store.get(outcome.environmentId);
    const log = env
      ? redactQaSecrets(store.readLog(env.id), loadQaProjectPasswords(env.projectId))
      : '';
    report.boot = describeBootFailure(env?.detail ?? outcome.reason, log);
    return report;
  }

  const qaRuns = qaRunsToReport(org, run.id, outcome).map((qaRun) => ({
    qaRun,
    scope: new Set(qaRunCaseIds(qaRun)),
    results: new Map(stmts.listQaResultsByRun.all(qaRun.id).map((r) => [r.case_id, r])),
  }));
  const first = qaRuns[0]?.qaRun;
  if (!first) return report;
  report.qaRunId = first.id;
  report.testedHeadSha = first.head_sha ?? report.testedHeadSha;
  // Its verdict on each case, unless the outcome is about a newer round.
  const judged = new Map(
    outcome.qaRunId === first.id ? outcome.cases?.map((c) => [c.caseId, c]) : [],
  );
  // A case added for a later fix is not part of this round. Added ones come last,
  // so the numbers stay.
  const planned = stmts.listQaCasesByPlan
    .all(first.plan_id)
    .filter((c) => qaRuns[0]!.scope.has(c.id));
  report.cases = planned.map((c, i) => {
    const attempts = qaRuns
      .filter((r) => r.scope.has(c.id))
      .map((r) => attemptReport(org, r.qaRun, r.results.get(c.id)));
    const { result, reasonCode, dispute } =
      judged.get(c.id) ??
      judgeQaCase({ caseId: c.id, number: i + 1, title: c.title, attempts }, first.head_sha ?? '');
    const { qaRunId: _run, ...newest } =
      attempts.filter((a) => a.verdict !== null).at(-1) ?? attemptReport(org, first, undefined);
    return {
      number: i + 1,
      title: c.title,
      steps: c.steps,
      expected: c.expected,
      screenSize: qaScreenSizeOf(c.screen_size),
      origin: c.origin,
      result,
      reasonCode,
      dispute,
      ...newest,
      attempts,
    };
  });
  return report;
}

/** Whether the caller may read what QA recorded about this Finalize run. */
export type FinalizeQaRunFilter = (run: FinalizeRunRow) => boolean;

/** The QA run and the Finalize run it tested. */
function readableQaRun(
  org: DbHandle,
  mayRead: FinalizeQaRunFilter,
  qaRunId: string,
): { qaRun: QaRunRow; run: FinalizeRunRow } | null {
  const qaRun = org.stmts.getQaRun.get(qaRunId);
  if (!qaRun?.finalize_environment_id) return null;
  const run = org.db
    .prepare(
      `SELECT f.* FROM finalize_qa_environments e JOIN finalize_runs f ON f.id = e.run_id
        WHERE e.id = ?`,
    )
    .get(qaRun.finalize_environment_id) as FinalizeRunRow | undefined;
  return run && mayRead(run) ? { qaRun, run } : null;
}

/**
 * The cases of one round with their evidence, by one of its QA runs, also while
 * it is going. `result` of a case is judged without the disputes, which only
 * the round's own outcome knows.
 */
export function loadFinalizeQaRunReport(
  org: DbHandle,
  mayRead: FinalizeQaRunFilter,
  qaRunId: string,
): { run: FinalizeRunRow; report: FinalizeQaReport } | null {
  const found = readableQaRun(org, mayRead, qaRunId);
  if (!found) return null;
  const { qaRun, run } = found;
  const ids = org.db
    .prepare('SELECT id FROM qa_runs WHERE finalize_environment_id = ? ORDER BY iteration')
    .all(qaRun.finalize_environment_id) as Array<{ id: string }>;
  const headSha = qaRun.head_sha ?? run.head_sha;
  const report = loadFinalizeQaReport(org, run, {
    status: 'not_verified',
    mode: 'advisory',
    headSha,
    testedHeadSha: headSha,
    testedBaseSha: null,
    reasonCode: null,
    reason: null,
    planId: qaRun.plan_id,
    qaRunId: ids[0]!.id,
    recheckQaRunId: ids[1]?.id ?? null,
    environmentId: qaRun.finalize_environment_id,
    round: 0,
    recordedAt: 0,
  });
  return { run, report: { ...report, outcome: null } };
}

/**
 * The artifact, when it is a screenshot of a QA run that tested a Finalize run
 * the caller may read. This is the only way to read an artifact of the hidden
 * QA session.
 */
export function findFinalizeQaScreenshot(
  org: DbHandle,
  mayRead: FinalizeQaRunFilter,
  qaRunId: string,
  artifactId: string,
): ArtifactRow | null {
  const qaRun = readableQaRun(org, mayRead, qaRunId)?.qaRun;
  if (!qaRun) return null;
  const listed = org.stmts.listQaResultsByRun
    .all(qaRun.id)
    .some((r) => parseQaArtifactIds(r.screenshot_artifact_ids).includes(artifactId));
  const row = listed
    ? (org.stmts.getArtifact.get(artifactId) as ArtifactRow | undefined)
    : undefined;
  return row && row.session_id === qaRun.session_id ? row : null;
}
