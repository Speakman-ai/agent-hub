/**
 * What Finalize QA tested in a project (`shared/utils/qaHistory.ts`): the list,
 * the rounds of one entry, and what an old link points at.
 *
 * The list comes from `finalize_runs.qa_outcome`, which stays when a session is
 * deleted. One entry is a run family: a run and its infra retries, by the id of
 * the first one, and its result is that of the newest run QA got to.
 *
 * Rounds come from `finalize_qa_rounds`. A round that is not there is rebuilt
 * from what its environment and QA runs left: the ones from before rounds were
 * kept, and the one going on now. A rebuilt round lacks what only the run knew,
 * so it has no number, no disputes and nothing about what happened next.
 */
import type { DbHandle } from '../db.js';
import { parseNativePrUrl } from '../native-pr/url.js';
import { qaLoginBlock } from '../qa-logins.js';
import { getUserById } from '../users-store.js';
import { isOldQaPlan } from '../qa-old-data-removal.js';
import { qaMissingData, qaRunCaseIds } from '../qa-status.js';
import type { FinalizeRunRow } from '../types.js';
import { parseFinalizeQaOutcome, type FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import {
  finalizeQaHeadline,
  finalizeQaRoundView,
  readFinalizeQaProgress,
  type FinalizeQaProgress,
} from '../../shared/utils/finalizeQaProgress.js';
import type {
  QaHistoryDetail,
  QaHistoryEntry,
  QaHistoryFilter,
  QaHistoryLink,
  QaHistoryPage,
  QaHistoryResult,
  QaHistoryRound,
  QaMiss,
} from '../../shared/utils/qaHistory.js';
import { qaScreenSizeOf } from '../../shared/utils/qaScreenSize.js';
import { runChain } from './late-finding-follow-up.js';
import { createQaEnvironmentStore, type QaEnvironment } from './qa-environment-store.js';
import { approvedByOf, environmentRuns, loadFinalizeQaProgress } from './qa-progress.js';
import {
  mayReadFinalizeQaRun,
  QA_READABLE_SQL,
  qaReaderParams,
  type QaReader,
} from './qa-read-access.js';
import { judgeQaCase, judgeQaRound } from './qa-verdict-policy.js';
import { FINALIZE_SETTLED_STATUSES_SQL } from './terminal-statuses.js';

const PLAN_TITLE_PREFIX = 'Finalize QA: ';
/** Open runs are few; this only bounds a broken state. */
const MAX_OPEN = 50;

/** The first run of the family of a `finalize_runs` row named `f`, as `runChain` finds it. */
export const FAMILY_SQL = `(
  WITH RECURSIVE up(id, parent, depth) AS (
    SELECT f.id, f.retry_of_run_id, 0
    UNION ALL
    SELECT p.id, p.retry_of_run_id, up.depth + 1
      FROM finalize_runs p JOIN up ON p.id = up.parent WHERE up.depth < 50
  ) SELECT id FROM up ORDER BY depth DESC LIMIT 1)`;

/** The pull request a run of the branch went to: its own, else the first one still open then. */
const PULL_SQL = `COALESCE(
  NULLIF(f.pr_url, ''),
  (SELECT '/projects/' || pr.project_id || '/pulls/' || pr.number FROM pull_requests pr
    WHERE pr.project_id = f.project_id AND pr.head_branch = f.branch
      AND COALESCE(pr.merged_at, pr.closed_at, f.started_at) >= f.started_at
    ORDER BY pr.number LIMIT 1))`;

const nameSql = (run: string, pull: string) => `COALESCE(
  (SELECT NULLIF(c.title, '') FROM kanban_cards c WHERE c.id = ${run}.card_id),
  (SELECT NULLIF(pr.title, '') FROM pull_requests pr
    WHERE pr.project_id = ${run}.project_id
      AND ${pull} = '/projects/' || pr.project_id || '/pulls/' || pr.number),
  (SELECT NULLIF(s.name, '') FROM sessions s WHERE s.id = ${run}.session_id),
  (SELECT CASE WHEN p.title LIKE '${PLAN_TITLE_PREFIX}%'
               THEN substr(p.title, ${PLAN_TITLE_PREFIX.length + 1}) ELSE NULLIF(p.title, '') END
     FROM finalize_qa_plans fp JOIN qa_plans p ON p.id = fp.plan_id
    WHERE fp.family_run_id = ${run}.family_id),
  (SELECT r.change_name FROM finalize_qa_rounds r
    WHERE r.run_id = ${run}.id AND r.change_name <> '' ORDER BY r.recorded_at DESC LIMIT 1),
  ${run}.branch)`;

/** Endings that say nothing about the change, as in `cancelledBecause`. */
const RESULT_SQL = `CASE
  WHEN reason_code = 'in_progress' AND open = 1 THEN 'running'
  WHEN reason_code IN ('in_progress', 'round_ended') THEN 'cancelled'
  ELSE qa_status END`;

/** One row per family the reader may see. `narrow` limits the runs that are looked at. */
const entriesSql = (narrow = '') => `
  WITH runs AS (
    SELECT f.id, f.rowid AS seq, f.project_id, f.card_id, f.session_id, f.branch, f.started_at,
           f.ended_at, f.pr_url, f.triggered_by_user_id, f.qa_outcome,
           (f.ended_at IS NULL AND f.status NOT IN ${FINALIZE_SETTLED_STATUSES_SQL}) AS open,
           json_extract(f.qa_outcome, '$.status') AS qa_status,
           json_extract(f.qa_outcome, '$.reasonCode') AS reason_code,
           json_extract(f.qa_outcome, '$.recordedAt') AS recorded_at,
           ${FAMILY_SQL} AS family_id
      FROM finalize_runs f
     WHERE f.project_id = @projectId AND f.qa_outcome IS NOT NULL AND json_valid(f.qa_outcome)
       ${narrow}
  ), newest AS (
    SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY family_id ORDER BY started_at DESC, seq DESC) AS nth
        FROM runs)
     WHERE nth = 1
  ), seen AS (
    SELECT f.*, ${PULL_SQL} AS pull FROM newest f WHERE ${QA_READABLE_SQL}
  ), entries AS (
    SELECT v.*, ${nameSql('v', 'v.pull')} AS name, ${RESULT_SQL} AS result,
           m.note AS missed_note, m.marked_by_user_id AS missed_by, m.marked_at AS missed_at,
           CASE WHEN open = 1 THEN started_at
                ELSE COALESCE(recorded_at, ended_at, started_at) END AS at
      FROM seen v LEFT JOIN finalize_qa_misses m ON m.family_run_id = v.family_id
  )
  SELECT * FROM entries`;

export interface EntryRow {
  id: string;
  family_id: string;
  project_id: string;
  session_id: string | null;
  open: 0 | 1;
  qa_outcome: string;
  pull: string | null;
  name: string;
  result: QaHistoryResult;
  at: number;
  missed_note: string | null;
  missed_by: string | null;
  missed_at: number | null;
}

/** A miss as people see it. */
function missOf(row: EntryRow): QaMiss | null {
  if (row.missed_at === null) return null;
  const by = row.missed_by ? (getUserById(row.missed_by)?.username ?? null) : null;
  return { note: row.missed_note ?? '', by, at: row.missed_at };
}

/** Runs can go on for days, so one that ended lately may have started this long before. */
const LONGEST_RUN_MS = 14 * 24 * 60 * 60_000;

/** The finished entries whose result came in since then, newest first. */
export function listQaEntryRows(
  org: DbHandle,
  reader: QaReader,
  projectId: string,
  since: number,
): EntryRow[] {
  return org.db
    .prepare(
      `${entriesSql('AND f.started_at >= @started')}
        WHERE open = 0 AND at >= @since ORDER BY at DESC, family_id DESC`,
    )
    .all({
      ...qaReaderParams(reader),
      ...{ projectId, since, started: since - LONGEST_RUN_MS },
    }) as EntryRow[];
}

function toEntry(org: DbHandle, reader: QaReader, row: EntryRow): QaHistoryEntry | null {
  const outcome = parseFinalizeQaOutcome(row.qa_outcome);
  if (!outcome) return null;
  let { tone, text: headline } = finalizeQaHeadline(outcome);
  let casesPassed = 0;
  let casesTotal = 0;
  if (row.result === 'running') {
    const run = org.stmts.getFinalizeRun.get(row.id) as FinalizeRunRow;
    const progress = loadFinalizeQaProgress(org, run);
    if (progress) {
      const view = finalizeQaRoundView(progress);
      ({ tone, headline } = view);
      casesTotal = view.cases.length;
      casesPassed = view.cases.filter((c) => c.tone === 'ok').length;
    }
  } else if (row.result === 'cancelled') {
    [tone, headline] = ['idle', 'QA cancelled'];
  } else {
    const cases = outcome.cases ?? [];
    casesTotal = cases.length;
    casesPassed = cases.filter((c) => ['passed', 'flaky', 'withdrawn'].includes(c.result)).length;
  }
  const quiet = row.result === 'nothing_to_test' || row.result === 'skipped';
  const session = row.session_id
    ? (org.db
        .prepare('SELECT id, agent_id, owner_user_id, deleted_at FROM sessions WHERE id = ?')
        .get(row.session_id) as
        | { id: string; agent_id: string; owner_user_id: string | null; deleted_at: string | null }
        | undefined)
    : undefined;
  const mayOpen =
    session && !session.deleted_at && (reader.all || session.owner_user_id === reader.userId);
  return {
    id: row.family_id,
    name: row.name,
    open: row.open === 1,
    result: row.result,
    tone,
    headline,
    reason: quiet ? outcome.reason : null,
    mode: outcome.mode,
    casesPassed,
    casesTotal,
    fixRounds: outcome.fixRounds ?? 0,
    at: row.at,
    headSha: outcome.headSha,
    videoMs: videoLength(org, [outcome.qaRunId, outcome.recheckQaRunId]),
    pullRequest: row.pull
      ? { url: row.pull, number: parseNativePrUrl(row.pull)?.number ?? null }
      : null,
    session: mayOpen ? { id: session.id, agentId: session.agent_id } : null,
    missed: missOf(row),
  };
}

/** Null when there is none to watch. */
export function videoLength(
  org: DbHandle,
  runIds: Array<string | null | undefined>,
): number | null {
  const { ms } = org.db
    .prepare(
      `SELECT SUM(p.duration_ms) AS ms
         FROM qa_run_video_parts p JOIN qa_run_videos v ON v.run_id = p.run_id
        WHERE p.run_id IN (?, ?) AND p.status = 'stored' AND v.expired_at IS NULL`,
    )
    .get(runIds[0] ?? null, runIds[1] ?? null) as { ms: number | null };
  return ms;
}

const FILTER_SQL: Record<QaHistoryFilter, string> = {
  tested: `result NOT IN ('nothing_to_test', 'skipped')`,
  all: '1',
  passed: `result = 'passed'`,
  failed: `result = 'failed'`,
  not_verified: `result = 'not_verified'`,
  cancelled: `result = 'cancelled'`,
  nothing_to_test: `result = 'nothing_to_test'`,
  skipped: `result = 'skipped'`,
};

/** `<at>_<family id>` of the last entry of a page. */
function parseCursor(cursor: string | null | undefined): { at: number; id: string } | null {
  const match = /^(\d+)_(.+)$/.exec(cursor ?? '');
  return match ? { at: Number(match[1]), id: match[2]! } : null;
}

export function listQaHistory(
  org: DbHandle,
  reader: QaReader,
  opts: {
    projectId: string;
    filter: QaHistoryFilter;
    search?: string;
    cursor?: string | null;
    limit: number;
    /** Only these entries. */
    ids?: readonly string[];
  },
): QaHistoryPage {
  const after = parseCursor(opts.cursor);
  const search = (opts.search ?? '').trim();
  const where = `WHERE open = @open AND ${FILTER_SQL[opts.filter]}
    AND (@ids IS NULL OR family_id IN (SELECT value FROM json_each(@ids)))
    AND (@search = '' OR name LIKE @like ESCAPE '\\')
    AND (@at IS NULL OR at < @at OR (at = @at AND family_id < @after))
    ORDER BY at DESC, family_id DESC LIMIT @limit`;
  const read = (open: 0 | 1, limit: number) =>
    org.db.prepare(`${entriesSql()} ${where}`).all({
      ...qaReaderParams(reader),
      projectId: opts.projectId,
      open,
      search,
      like: `%${search.replace(/[\\%_]/g, '\\$&')}%`,
      at: open ? null : (after?.at ?? null),
      after: after?.id ?? '',
      ids: opts.ids ? JSON.stringify(opts.ids) : null,
      limit,
    }) as EntryRow[];
  const entries = (rows: EntryRow[]) =>
    rows.flatMap((row) => {
      const entry = toEntry(org, reader, row);
      return entry ? [entry] : [];
    });
  const rows = read(0, opts.limit + 1);
  const page = rows.slice(0, opts.limit);
  const last = page.at(-1);
  return {
    open: after ? [] : entries(read(1, MAX_OPEN)),
    entries: entries(page),
    nextCursor: rows.length > opts.limit && last ? `${last.at}_${last.family_id}` : null,
  };
}

/** Every run of the family, oldest first. */
function familyRuns(org: DbHandle, projectId: string, familyId: string): FinalizeRunRow[] {
  return org.db
    .prepare(
      `WITH RECURSIVE down(id, depth) AS (
         SELECT id, 0 FROM finalize_runs
          WHERE id = @familyId AND project_id = @projectId
         UNION
         SELECT r.id, down.depth + 1 FROM finalize_runs r JOIN down ON r.retry_of_run_id = down.id
          WHERE down.depth < 50
       )
       SELECT * FROM finalize_runs WHERE id IN (SELECT id FROM down) ORDER BY started_at, rowid`,
    )
    .all({ familyId, projectId }) as FinalizeRunRow[];
}

/** Null when there is no such entry for this reader. */
export function loadQaHistoryDetail(
  org: DbHandle,
  reader: QaReader,
  projectId: string,
  familyId: string,
): QaHistoryDetail | null {
  const runs = familyRuns(org, projectId, familyId);
  if (runs.length === 0) return null;
  const row = org.db
    .prepare(
      `${entriesSql('AND f.id IN (SELECT value FROM json_each(@ids))')} WHERE family_id = @familyId`,
    )
    .get({
      ...qaReaderParams(reader),
      projectId,
      familyId,
      ids: JSON.stringify(runs.map((r) => r.id)),
    }) as EntryRow | undefined;
  const entry = row && toEntry(org, reader, row);
  return entry ? { entry, rounds: loadRounds(org, runs) } : null;
}

/** Every round of an entry, newest first. */
export function loadQaEntryRounds(
  org: DbHandle,
  projectId: string,
  familyId: string,
): QaHistoryRound[] {
  return loadRounds(org, familyRuns(org, projectId, familyId));
}

function loadRounds(org: DbHandle, runs: FinalizeRunRow[]): QaHistoryRound[] {
  const rounds: QaHistoryRound[] = [];
  const environments = new Set<string>();
  const add = (run: FinalizeRunRow, at: number, progress: FinalizeQaProgress) => {
    rounds.push({ key: `${run.id}:${at}`, at, progress });
    if (progress.environment) environments.add(progress.environment.id);
  };
  const newest = runs.filter((r) => r.qa_outcome).at(-1);
  for (const run of runs) {
    const kept = org.db
      .prepare('SELECT recorded_at AS at, progress FROM finalize_qa_rounds WHERE run_id = ?')
      .all(run.id) as Array<{ at: number; progress: string }>;
    for (const { at, progress } of kept) {
      const read = readFinalizeQaProgress(JSON.parse(progress));
      if (read) add(run, at, read);
    }
    const outcome = parseFinalizeQaOutcome(run.qa_outcome);
    // A retry repeats why QA was skipped.
    if (!outcome || (outcome.status === 'skipped' && run !== newest)) continue;
    const at = outcome.recordedAt ?? run.ended_at ?? run.started_at;
    if (kept.some((r) => r.at === at)) continue;
    const progress = loadFinalizeQaProgress(org, run);
    if (progress) add(run, at, progress);
  }
  const store = createQaEnvironmentStore(org.db);
  for (const run of runs) {
    for (const env of store.listForRun(run.id)) {
      if (environments.has(env.id)) continue;
      const progress = rebuildRound(org, run, env);
      if (progress) add(run, env.settledAt ?? env.createdAt, progress);
    }
  }
  return rounds.sort((a, b) => b.at - a.at);
}

/** A finished round that only its environment still tells of. Null when it came to nothing. */
function rebuildRound(
  org: DbHandle,
  run: FinalizeRunRow,
  env: QaEnvironment,
): FinalizeQaProgress | null {
  // One that was lost was replaced within the round, or ended it without a result.
  if (env.status === 'lost') return null;
  const qaRuns = environmentRuns(org, env.id);
  const [first, second] = qaRuns;
  if (!first && env.status !== 'failed') return null;
  const mode = parseFinalizeQaOutcome(run.qa_outcome)?.mode ?? 'advisory';

  const tries = qaRuns.map((r) => ({
    id: r.id,
    scope: new Set(qaRunCaseIds(r)),
    results: new Map(org.stmts.listQaResultsByRun.all(r.id).map((x) => [x.case_id, x])),
  }));
  // Cases added in a later fix round were not part of this one.
  const planned = first
    ? org.stmts.listQaCasesByPlan.all(first.plan_id).filter((c) => tries[0]!.scope.has(c.id))
    : [];
  const approvedBy = approvedByOf(org, first?.plan_id);
  const cases = planned.map((c, i) => ({
    row: c,
    number: i + 1,
    attempts: tries
      .filter((t) => t.scope.has(c.id))
      .map((t) => {
        const r = t.results.get(c.id);
        return {
          qaRunId: t.id,
          verdict: r?.verdict ?? null,
          actual: r?.actual ?? '',
          missingData: r ? qaMissingData(r) : null,
          login: r ? qaLoginBlock(r) : null,
        };
      }),
  }));
  const judged = cases.map(({ row, number, attempts }) =>
    judgeQaCase({ caseId: row.id, number, title: row.title, attempts }, env.headSha),
  );
  const verdict = first
    ? judgeQaRound(judged)
    : ({ status: 'failed', reasonCode: 'environment_failed', reason: env.detail } as const);
  const outcome: FinalizeQaOutcome = {
    ...verdict,
    mode,
    headSha: env.headSha,
    testedHeadSha: env.headSha,
    testedBaseSha: null,
    planId: first?.plan_id ?? null,
    qaRunId: first?.id ?? null,
    recheckQaRunId: second?.id ?? null,
    ...(first
      ? {
          cases: judged.map(({ actual: _a, missingData: _m, login: _l, ...stored }) => stored),
        }
      : {}),
    environmentId: env.id,
    round: 0,
    recordedAt: env.settledAt ?? env.createdAt,
  };
  return {
    runId: run.id,
    round: 0,
    headSha: env.headSha,
    mode,
    active: false,
    waitingForChecks: false,
    environment: {
      id: env.id,
      status: env.status,
      waitingReason: null,
      detail: env.detail,
      number: 1,
      startedAt: env.launchedAt,
      readyAt: env.readyAt,
    },
    plan: first
      ? {
          state: 'ready',
          source: approvedBy ? 'card_plan' : null,
          reason: null,
          omittedCases: 0,
          approvedBy,
        }
      : null,
    qaRunId: first?.id ?? null,
    recheckQaRunId: second?.id ?? null,
    watchable: false,
    cases: cases.map(({ row, number, attempts }) => ({
      caseId: row.id,
      number,
      title: row.title,
      steps: row.steps,
      expected: row.expected,
      screenSize: qaScreenSizeOf(row.screen_size),
      origin: row.origin,
      attempts: attempts.map(({ qaRunId, verdict: v }) => ({ qaRunId, verdict: v })),
    })),
    outcome,
    followUp: null,
    withheld: false,
  };
}

/** Keep a finished round. Never throws: the run goes on without the record. */
export function saveFinalizeQaRound(org: DbHandle, progress: FinalizeQaProgress): void {
  const { outcome, runId } = progress;
  if (!outcome || outcome.status === 'skipped') return;
  try {
    org.db
      .prepare(
        `WITH run AS (
           SELECT f.*, ${FAMILY_SQL} AS family_id, ${PULL_SQL} AS pull
             FROM finalize_runs f WHERE f.id = @runId)
         INSERT INTO finalize_qa_rounds (run_id, recorded_at, project_id, change_name, progress)
         SELECT run.id, @at, run.project_id, ${nameSql('run', 'run.pull')}, @progress
           FROM run WHERE 1
         ON CONFLICT (run_id, recorded_at) DO UPDATE SET progress = excluded.progress`,
      )
      .run({ runId, at: outcome.recordedAt, progress: JSON.stringify(progress) });
  } catch (err) {
    console.error(`[finalize-qa] keeping a round of run=${runId} failed:`, err);
  }
}

/** What a link with a plan, and usually one of its runs, points at. */
export function resolveQaHistoryLink(
  org: DbHandle,
  reader: QaReader,
  projectId: string,
  to: { planId: string | null; runId: string | null },
): QaHistoryLink {
  const { db } = org;
  const tested = to.runId
    ? (db
        .prepare(
          `SELECT f.id FROM qa_runs q
             JOIN finalize_qa_environments e ON e.id = q.finalize_environment_id
             JOIN finalize_runs f ON f.id = e.run_id
            WHERE q.id = ? AND f.project_id = ?`,
        )
        .get(to.runId, projectId) as { id: string } | undefined)
    : undefined;
  const planned = to.planId
    ? (db
        .prepare(
          'SELECT family_run_id AS id FROM finalize_qa_plans WHERE plan_id = ? AND project_id = ?',
        )
        .get(to.planId, projectId) as { id: string } | undefined)
    : undefined;
  const run = tested ?? planned;
  if (run) {
    const id = runChain(org.stmts, run.id)[0]!;
    return mayReadFinalizeQaRun(org, reader, run.id) &&
      loadQaHistoryDetail(org, reader, projectId, id)
      ? { kind: 'entry', id }
      : { kind: 'not_found' };
  }
  return to.planId && isOldQaPlan(db, projectId, to.planId)
    ? { kind: 'removed_plan' }
    : { kind: 'not_found' };
}

/** Mark an entry as missed by QA, or change the note. */
export function markQaMiss(
  org: DbHandle,
  miss: { projectId: string; entryId: string; note: string; userId: string | null },
): void {
  org.db
    .prepare(
      `INSERT INTO finalize_qa_misses
         (family_run_id, project_id, note, marked_by_user_id, marked_at)
       VALUES (@entryId, @projectId, @note, @userId, @at)
       ON CONFLICT (family_run_id) DO UPDATE SET
         note = excluded.note, marked_by_user_id = excluded.marked_by_user_id,
         marked_at = excluded.marked_at`,
    )
    .run({ ...miss, at: Date.now() });
}

export function clearQaMiss(org: DbHandle, projectId: string, entryId: string): void {
  org.db
    .prepare('DELETE FROM finalize_qa_misses WHERE family_run_id = ? AND project_id = ?')
    .run(entryId, projectId);
}
