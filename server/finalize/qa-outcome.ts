/**
 * The stored result of a Finalize run's QA stage, and what it means for
 * automation: every automated push or merge asks here, right before it acts.
 * The rule itself is `evaluateQaPushGate`.
 *
 * QA counts as required when the run started in `required` mode or the project
 * is in it now, so turning it on also holds back runs that parked before.
 * A person's push or merge never asks.
 */
import type Database from 'better-sqlite3';
import { parseFinalizeQaOutcome, type FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import type { FinalizeRunRow, Project, Stmts } from '../types.js';
import { evaluateQaPushGate } from './push-gate.js';
import { resolveFinalizeQaPolicy } from './qa-gate-policy.js';

/** Store the outcome on the run. False when it was not stored. */
export function writeFinalizeQaOutcome(
  db: Database.Database,
  runId: string,
  outcome: FinalizeQaOutcome,
): boolean {
  try {
    const res = db
      .prepare('UPDATE finalize_runs SET qa_outcome = ? WHERE id = ?')
      .run(JSON.stringify(outcome), runId);
    return res.changes === 1;
  } catch (err) {
    console.error(`[finalize-qa] could not store the outcome of run=${runId}:`, err);
    return false;
  }
}

type QaProject = Pick<Project, 'finalizeQa'>;
type RunWithQa = Pick<
  FinalizeRunRow,
  'session_id' | 'mode' | 'qa_outcome' | 'validated_head_sha' | 'head_sha'
>;

/**
 * The run whose QA stage covers `run`'s commit: a review-only run has none, so
 * its session's checks run for the same commit answers for it.
 */
function qaBearingRun(
  stmts: Pick<Stmts, 'getLatestChecksRunForSession'>,
  run: RunWithQa,
): RunWithQa | null {
  if (run.mode !== 'review') return run;
  if (!run.session_id) return null;
  const checks = stmts.getLatestChecksRunForSession.get(run.session_id) as RunWithQa | undefined;
  return checks?.validated_head_sha && checks.validated_head_sha === run.validated_head_sha
    ? checks
    : null;
}

/** Free text from cases and agents: kept on one line, and from pinging anyone. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').replaceAll('@', '@\u200b');

/**
 * What the pull request says when this commit ships although QA failed on it.
 * Null when it did not fail, undefined when no QA stage covers the commit.
 * Reads the same run as the push gate, so a review-only run neither hides nor
 * removes the result of its session's checks run.
 */
export function qaPrNote(
  stmts: Pick<Stmts, 'getLatestChecksRunForSession'>,
  run: RunWithQa,
  headSha: string,
): string | null | undefined {
  const outcome = parseFinalizeQaOutcome(qaBearingRun(stmts, run)?.qa_outcome);
  if (!outcome) return undefined;
  if (outcome.status !== 'failed' || outcome.headSha !== headSha) return null;
  const rounds = outcome.fixRounds ?? 0;
  const after = rounds > 0 ? ` after ${rounds} fix round${rounds === 1 ? '' : 's'}` : '';
  const reason = oneLine(outcome.reason ?? 'No details were recorded.');
  const disputes = (outcome.cases ?? []).flatMap((c) =>
    c.result === 'upheld' && c.dispute
      ? [
          '',
          `The agent and QA disagree on "${oneLine(c.title)}":`,
          '',
          `> Agent: ${oneLine(c.dispute.reason)}`,
          '>',
          `> QA: ${oneLine(c.dispute.answer)}`,
        ]
      : [],
  );
  return [
    '## QA',
    `Finalize QA failed on ${headSha.slice(0, 12)}${after}, and the change was pushed with this known.`,
    '',
    `> ${reason}`,
    ...disputes,
  ].join('\n');
}

function refusal(
  stmts: Pick<Stmts, 'getLatestChecksRunForSession'>,
  project: QaProject,
  run: RunWithQa,
  headSha: string,
): string | null {
  const source = qaBearingRun(stmts, run);
  const raw = source?.qa_outcome ?? null;
  const outcome = parseFinalizeQaOutcome(raw);
  const required =
    resolveFinalizeQaPolicy(project.finalizeQa).mode === 'required' ||
    outcome?.mode === 'required' ||
    // Something was stored and cannot be read, so its mode is unknown.
    (raw !== null && outcome === null);
  const gate = evaluateQaPushGate({ required, outcome, headSha });
  return gate.kind === 'refuse' ? gate.detail : null;
}

/** Why automation may not push this run, or null. */
export function qaRefusesAutomatedPush(
  stmts: Pick<Stmts, 'getLatestChecksRunForSession'>,
  project: QaProject,
  run: RunWithQa,
  headSha: string = run.validated_head_sha ?? run.head_sha,
): string | null {
  return refusal(stmts, project, run, headSha);
}

/** Whether required QA decides over automated merges of this PR now. */
export function qaRequiredForPr(
  stmts: Pick<Stmts, 'listPushedFinalizeRunsByPrUrl'>,
  project: QaProject,
  prUrl: string,
): boolean {
  if (resolveFinalizeQaPolicy(project.finalizeQa).mode === 'required') return true;
  const runs = stmts.listPushedFinalizeRunsByPrUrl.all(prUrl) as RunWithQa[];
  return runs.some(({ qa_outcome: raw }) => {
    // Stored but unreadable: the mode is unknown.
    return !!raw && parseFinalizeQaOutcome(raw)?.mode !== 'advisory';
  });
}

/**
 * Why automation may not merge a commit that Finalize runs published, or null.
 * One run with a good result is enough. A commit no Finalize run published is
 * not judged: it never had a QA stage, and branch protection covers it.
 */
export function qaRefusesAutomatedMerge(
  stmts: Pick<Stmts, 'getLatestChecksRunForSession' | 'listFinalizeRunsByPushedHeadSha'>,
  project: QaProject & Pick<Project, 'id'>,
  headSha: string,
): string | null {
  const runs = stmts.listFinalizeRunsByPushedHeadSha.all(project.id, headSha) as RunWithQa[];
  let first: string | null = null;
  for (const run of runs) {
    const why = refusal(stmts, project, run, headSha);
    if (!why) return null;
    first ??= why;
  }
  return first;
}
