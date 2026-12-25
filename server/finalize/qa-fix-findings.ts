/**
 * What a Finalize QA round found, read back from stored rows: the cases with
 * their evidence, or why the app did not start. It feeds the fix turn after a
 * failed round and `finalize.sh qa`. The environment is gone by then.
 */
import type { DbHandle } from '../db.js';
import { parseQaCaseEvidence, type QaCaseEvidence } from '../qa-case-evidence.js';
import { loadQaProjectPasswords, redactQaSecrets } from '../qa-environments.js';
import { parseQaArtifactIds, type QaScreenshot } from '../qa-results.js';
import { parseFinalizeQaOutcome, type FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import type { ArtifactRow, FinalizeRunRow, QaRunRow, QaVerdict } from '../types.js';
import { createQaEnvironmentStore } from './qa-environment-store.js';
import { extractFailureExcerpt } from './step-runner.js';

export interface FinalizeQaCaseReport {
  /** 1-based position in the plan; the same in every round. */
  number: number;
  title: string;
  steps: string;
  expected: string;
  /** Null when the round ended before the case was tested. */
  verdict: QaVerdict | null;
  actual: string;
  notes: string;
  /** Null when the browser was not recorded while the case ran. */
  evidence: QaCaseEvidence | null;
  screenshots: QaScreenshot[];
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
  /** The QA run the cases are from. Its commit can be older than the outcome's. */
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

/** The newest QA run against one of the Finalize run's environments. */
function newestQaRun(org: DbHandle, finalizeRunId: string): QaRunRow | undefined {
  return org.db
    .prepare(
      `SELECT q.* FROM qa_runs q
         JOIN finalize_qa_environments e ON e.id = q.finalize_environment_id
        WHERE e.run_id = ? ORDER BY q.iteration DESC LIMIT 1`,
    )
    .get(finalizeRunId) as QaRunRow | undefined;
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

  // While the next round is going its outcome names no QA run yet; what the
  // agent is fixing is still the one before.
  const qaRun = outcome.qaRunId
    ? stmts.getQaRun.get(outcome.qaRunId)
    : outcome.status === 'not_verified'
      ? newestQaRun(org, run.id)
      : undefined;
  if (!qaRun) return report;
  report.qaRunId = qaRun.id;
  report.testedHeadSha = qaRun.head_sha ?? report.testedHeadSha;
  const results = new Map(stmts.listQaResultsByRun.all(qaRun.id).map((r) => [r.case_id, r]));
  report.cases = stmts.listQaCasesByPlan.all(qaRun.plan_id).map((c, i) => {
    const r = results.get(c.id);
    return {
      number: i + 1,
      title: c.title,
      steps: c.steps,
      expected: c.expected,
      verdict: r?.verdict ?? null,
      actual: r?.actual ?? '',
      notes: r?.notes ?? '',
      evidence: parseQaCaseEvidence(r?.evidence),
      screenshots: r ? screenshotsOf(org, qaRun, r.screenshot_artifact_ids) : [],
    };
  });
  return report;
}

/**
 * The artifact, when it is a screenshot of a QA run that tested one of this
 * session's own Finalize runs. This is the only way a session reads an
 * artifact of the hidden QA session.
 */
export function findFinalizeQaScreenshot(
  org: DbHandle,
  sessionId: string,
  qaRunId: string,
  artifactId: string,
): ArtifactRow | null {
  const qaRun = org.db
    .prepare(
      `SELECT q.* FROM qa_runs q
         JOIN finalize_qa_environments e ON e.id = q.finalize_environment_id
         JOIN finalize_runs f ON f.id = e.run_id
        WHERE q.id = ? AND f.session_id = ?`,
    )
    .get(qaRunId, sessionId) as QaRunRow | undefined;
  if (!qaRun) return null;
  const listed = org.stmts.listQaResultsByRun
    .all(qaRun.id)
    .some((r) => parseQaArtifactIds(r.screenshot_artifact_ids).includes(artifactId));
  const row = listed
    ? (org.stmts.getArtifact.get(artifactId) as ArtifactRow | undefined)
    : undefined;
  return row && row.session_id === qaRun.session_id ? row : null;
}
