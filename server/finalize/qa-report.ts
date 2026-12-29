/**
 * The QA report of a project (`shared/utils/qaReport.ts`): loads the entries of
 * the QA history with their rounds and hands them to `qa-report-facts.ts`.
 * Both read through `qa-history.ts`, so the report and the list agree on what a
 * change is, what it came to and who may see it.
 *
 * What a finished change comes to does not change any more, so it is kept in
 * memory until something new is recorded about it. The first report after a
 * start reads every round of the period, a few changes at a time.
 */
import type { DbHandle } from '../db.js';
import { loadQaProjectPasswords } from '../qa-environments.js';
import { redactQaSecrets } from '../qa-secret-redaction.js';
import type { Project } from '../types.js';
import { finalizeQaMode, parseFinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import type { QaHistoryRound } from '../../shared/utils/qaHistory.js';
import {
  QA_REPORT_MAX_CATCHES,
  type QaReport,
  type QaReportCatch,
  type QaReportGroup,
} from '../../shared/utils/qaReport.js';
import type { QaFixFiles } from './qa-fix-files.js';
import { listQaEntryRows, loadQaEntryRounds, videoLength, type EntryRow } from './qa-history.js';
import type { QaReader } from './qa-read-access.js';
import {
  aggregateQaReport,
  fixKey,
  inQaReportGroup,
  qaChangeFacts,
  type QaCaughtBug,
  type QaChangeFacts,
  type QaRoundFacts,
} from './qa-report-facts.js';

const DAY_MS = 24 * 60 * 60_000;
/** Other requests get their turn after this many changes. */
const AT_A_TIME = 20;
const MAX_CACHED = 5_000;
const SAW_CHARS = 280;

const caches = new WeakMap<DbHandle['db'], Map<string, { of: string; facts: QaChangeFacts }>>();

/** Different as soon as something was recorded about the change since. */
function versionOf(org: DbHandle, row: EntryRow): string {
  const kept = org.db
    .prepare('SELECT COUNT(*) FROM finalize_qa_rounds WHERE run_id = ?')
    .pluck()
    .get(row.id);
  return `${row.id} ${row.result} ${row.at} ${kept}`;
}

function factsOf(org: DbHandle, projectId: string, row: EntryRow): QaChangeFacts {
  let cache = caches.get(org.db);
  if (!cache) caches.set(org.db, (cache = new Map()));
  const of = versionOf(org, row);
  const known = cache.get(row.family_id);
  if (known?.of === of) return known.facts;
  const facts = computeFacts(org, projectId, row);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(row.family_id, { of, facts });
  return facts;
}

function computeFacts(org: DbHandle, projectId: string, row: EntryRow): QaChangeFacts {
  const outcome = parseFinalizeQaOutcome(row.qa_outcome);
  const untested = row.result === 'skipped' || row.result === 'nothing_to_test';
  const rounds = untested ? [] : loadQaEntryRounds(org, projectId, row.family_id).reverse();
  const runIds = [...new Set(rounds.map((r) => r.progress.runId))];
  return qaChangeFacts({
    result: row.result,
    reasonCode: outcome?.reasonCode ?? null,
    fixRounds: outcome?.fixRounds ?? 0,
    rounds: roundFacts(org, rounds, runIds),
    fixes: loadFixes(org, runIds),
  });
}

function roundFacts(
  org: DbHandle,
  rounds: readonly QaHistoryRound[],
  runIds: readonly string[],
): QaRoundFacts[] {
  const checksOfRun = org.db.prepare(
    `SELECT round, head_sha AS head, MAX(recorded_at) AS endedAt, MAX(state = 'failed') AS failed
       FROM finalize_run_job_attempts WHERE run_id = ? GROUP BY round, head_sha ORDER BY round`,
  );
  const checks = new Map(
    runIds.map((id) => [
      id,
      checksOfRun.all(id) as Array<{
        round: number;
        head: string | null;
        endedAt: number | null;
        failed: 0 | 1;
      }>,
    ]),
  );
  const testedMs = org.db.prepare(
    `SELECT ROUND(SUM((julianday(finished_at) - julianday(started_at)) * ${DAY_MS})) FROM qa_runs
      WHERE id IN (?, ?) AND started_at IS NOT NULL AND finished_at IS NOT NULL`,
  );
  return rounds.map(({ at, progress: p }) => {
    // A round whose jobs were all reused has no attempts of its own; those of
    // the same commit are the ones it went by.
    const own = checks.get(p.runId)!.filter((c) => c.head === p.headSha && c.endedAt !== null);
    const check = own.find((c) => c.round === p.round) ?? own.at(-1);
    return {
      runId: p.runId,
      at,
      outcome: p.outcome,
      followUp: p.followUp,
      retest: p.retest === true,
      checks: check ? { endedAt: check.endedAt!, failed: check.failed === 1 } : null,
      environment: p.environment,
      testedMs: p.qaRunId
        ? ((testedMs.pluck().get(p.qaRunId, p.recheckQaRunId) as number | null) ?? null)
        : null,
    };
  });
}

function loadFixes(
  org: DbHandle,
  runIds: readonly string[],
): ReadonlyMap<string, QaFixFiles['changed']> {
  const rows = org.db
    .prepare(
      `SELECT json_extract(labels, '$.since') AS since, json_extract(labels, '$.head') AS head,
              json_extract(labels, '$.changed') AS changed
         FROM finalize_metrics
        WHERE run_id IN (SELECT value FROM json_each(?)) AND metric_name = 'finalize_qa_fix'`,
    )
    .all(JSON.stringify(runIds)) as Array<{
    since: string;
    head: string;
    changed: QaFixFiles['changed'];
  }>;
  return new Map(rows.map((r) => [fixKey(r.since, r.head), r.changed]));
}

interface Change {
  row: EntryRow;
  facts: QaChangeFacts;
}

async function loadChanges(
  org: DbHandle,
  reader: QaReader,
  projectId: string,
  since: number,
): Promise<Change[]> {
  const changes: Change[] = [];
  for (const [i, row] of listQaEntryRows(org, reader, projectId, since).entries()) {
    if (i > 0 && i % AT_A_TIME === 0) await new Promise((next) => setImmediate(next));
    changes.push({ row, facts: factsOf(org, projectId, row) });
  }
  return changes;
}

const since = (days: number) => Date.now() - days * DAY_MS;

export async function loadQaReport(
  org: DbHandle,
  reader: QaReader,
  project: Pick<Project, 'id' | 'finalizeQa'>,
  days: number,
): Promise<QaReport> {
  const from = since(days);
  // Reads the active org, which can be another one after a pause.
  const passwords = loadQaProjectPasswords(project.id);
  const changes = await loadChanges(org, reader, project.id, from);
  const caught = changes
    .flatMap(({ row, facts }) => facts.caught.map((bug) => ({ row, bug })))
    .sort((a, b) => b.bug.at - a.bug.at)
    .slice(0, QA_REPORT_MAX_CATCHES);
  return {
    days,
    from,
    to: Date.now(),
    mode: finalizeQaMode(project.finalizeQa),
    partial: !reader.all,
    ...aggregateQaReport(
      changes.map(({ row, facts }) => ({ facts, missed: row.missed_at !== null })),
    ),
    catches: caught.map(({ row, bug }) => describeCatch(org, row, bug, passwords)),
  };
}

function describeCatch(
  org: DbHandle,
  row: EntryRow,
  bug: QaCaughtBug,
  passwords: readonly string[],
): QaReportCatch {
  const actual = org.db
    .prepare('SELECT actual FROM qa_results WHERE run_id = ? AND case_id = ?')
    .pluck();
  const saw = bug.caseId
    ? bug.failedIn.map((runId) => actual.get(runId, bug.caseId)).find((text) => !!text)
    : '';
  const line = redactQaSecrets(String(saw ?? ''), passwords)
    .replace(/\s+/g, ' ')
    .trim();
  return {
    entryId: row.family_id,
    change: row.name,
    caseId: bug.caseId,
    title: bug.title,
    saw: line.length > SAW_CHARS ? `${line.slice(0, SAW_CHARS).trimEnd()}…` : line,
    at: bug.at,
    videoRunId: bug.failedIn.find((runId) => videoLength(org, [runId]) !== null) ?? null,
  };
}

/** The entries behind a number of the report. */
export async function qaReportEntryIds(
  org: DbHandle,
  reader: QaReader,
  projectId: string,
  group: QaReportGroup,
  days: number,
): Promise<string[]> {
  const changes = await loadChanges(org, reader, projectId, since(days));
  return changes
    .filter(({ row, facts }) => inQaReportGroup(facts, row.missed_at !== null, group))
    .map(({ row }) => row.family_id);
}
