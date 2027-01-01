/**
 * How well the pipeline works, for the `pipeline` object of
 * GET /api/projects/:projectId/stats/pipeline. The figures are described there, on
 * the fields (`routes/project-stats.ts`), and typed in `shared/utils/pipelineMetrics.ts`.
 *
 * `loadPipelineFacts` reads and judges, `computePipelineMetrics` only counts. Nothing
 * is stored: every figure comes from what Finalize, the chat, the board and the spend
 * ledger keep anyway.
 *
 * The unit is a merged change (`mergedChanges`), dated by its merge. Its runs are the
 * Finalize runs of its pull request, those of its branch since the merge before, and
 * their automatic retries. A second Finalize on the same branch is a new run without a
 * link to the first one, so a change that failed, was fixed by hand and was started
 * again is not a first pass.
 */
import { setImmediate as nextTurn } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { buildStatBuckets, type StatBucket } from './project-stats.js';
import { parseInheritedFailures } from './finalize/default-branch-health.js';
import { parseFlakeGate } from './finalize/flake-recovery.js';
import { jobInstanceKey } from './finalize/job-instance-key.js';
import { FINALIZE_TERMINAL_STATUSES } from './finalize/terminal-statuses.js';
import {
  CARD_BRIEF_OPENING,
  HUB_WRITTEN_HEAD_CHARS,
  isHubWrittenMessage,
} from './hub-written-messages.js';
import { branchAgent, mergedChanges, type MergedChange } from './signals/escaped-defect-changes.js';
import { ESCAPED_DEFECT_WINDOW_MS, listEscapedDefects } from './signals/escaped-defects.js';
import {
  isFinalizeQaHubFault,
  parseFinalizeQaOutcome,
  type FinalizeQaOutcome,
} from '../shared/utils/finalizeQa.js';
import {
  NO_COST_DATA,
  NOT_ENOUGH_DATA,
  PIPELINE_BUCKETS,
  PIPELINE_MIN_SAMPLE,
  type CiFirstPass,
  type CostPerCard,
  type HumanTouches,
  type PipelineBucket,
  type PipelineFigure,
  type PipelineMetrics,
  type PipelineMetricsGroup,
  type QaFirstPass,
  type ReviewFirstPass,
} from '../shared/utils/pipelineMetrics.js';

type Db = Database.Database;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A run can start this long before its change merges. */
const LONGEST_RUN_MS = 60 * DAY_MS;
const LONGEST_WINDOW_MS = 750 * DAY_MS;
const MAX_BUCKETS = 370;

// ── The window ────────────────────────────────────────────────────────────

export interface PipelineWindow {
  /** Epoch milliseconds, included. */
  since: number;
  /** Excluded, and never in the future. */
  until: number;
  bucket: PipelineBucket;
}

export type PipelineWindowError =
  | 'invalid_since'
  | 'invalid_until'
  | 'invalid_bucket'
  | 'empty_window'
  | 'window_too_long'
  | 'too_many_buckets';

const TIME_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

/** A UTC day, or a time with its zone. */
function parseTime(value: unknown): number | null {
  if (typeof value !== 'string' || !TIME_RE.test(value)) return null;
  // `Date.parse` moves a day that does not exist, such as 31 February, to the next month.
  const day = value.slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** `months` whole months up to now, unless the query names its own window. */
export function parsePipelineWindow(
  query: { since?: unknown; until?: unknown; bucket?: unknown },
  opts: { months: number; now: Date },
): PipelineWindow | { error: PipelineWindowError } {
  const now = opts.now.getTime();
  const bucket = (query.bucket ?? 'month') as PipelineBucket;
  if (!PIPELINE_BUCKETS.includes(bucket)) return { error: 'invalid_bucket' };
  const since =
    query.since === undefined
      ? startOf(buildStatBuckets('month', opts.months, opts.now)[0]!)
      : parseTime(query.since);
  if (since === null) return { error: 'invalid_since' };
  const until = query.until === undefined ? now : parseTime(query.until);
  if (until === null) return { error: 'invalid_until' };
  const window = { since, until: Math.min(until, now), bucket };
  if (window.since >= window.until) return { error: 'empty_window' };
  if (window.until - since > LONGEST_WINDOW_MS) return { error: 'window_too_long' };
  if (bucketsOf(window).length > MAX_BUCKETS) return { error: 'too_many_buckets' };
  return window;
}

const startOf = (bucket: StatBucket): number => Date.parse(`${bucket.start}T00:00:00Z`);

/** The buckets of the window, the outer ones cut to it. */
function bucketsOf({ since, until, bucket }: PipelineWindow): Array<{ from: number; to: number }> {
  const shortest = { day: 1, week: 7, month: 28 }[bucket] * DAY_MS;
  const count = Math.ceil((until - since) / shortest) + 1;
  const starts = buildStatBuckets(bucket, count, new Date(until - 1)).map(startOf);
  return starts.flatMap((start, i) => {
    const from = Math.max(start, since);
    const to = Math.min(starts[i + 1] ?? until, until);
    return from < to ? [{ from, to }] : [];
  });
}

// ── What a merged change did ──────────────────────────────────────────────

/** `first` or `later`: when the stage passed. Anything else says why it does not count. */
type Verdict<Excluded extends string> = 'first' | 'later' | Excluded;

export type ReviewVerdict = Verdict<keyof ReviewFirstPass['excluded']>;
export type CiVerdict = Verdict<keyof CiFirstPass['excluded']>;
export type QaVerdict = Verdict<keyof QaFirstPass['excluded']>;

/** `verdicts`: those of every review round of the change, oldest first. */
export function judgeReview(verdicts: readonly string[]): ReviewVerdict {
  if (verdicts.length === 0) return 'not_reviewed';
  return verdicts[0] === 'approved' ? 'first' : 'later';
}

export interface CiRunFacts {
  /** The run ended because of the infrastructure, after it got to the checks. */
  infraError: boolean;
  /** Some check ran to an end. */
  checked: boolean;
  /** A check failed in some round, and not because of a flake or the default branch. */
  failed: boolean;
}

export function judgeCi(runs: readonly CiRunFacts[]): CiVerdict {
  if (runs.some((run) => run.infraError)) return 'infra_error';
  if (!runs.some((run) => run.checked)) return 'no_checks';
  return runs.some((run) => run.failed) ? 'later' : 'first';
}

export type QaRoundFacts = Pick<FinalizeQaOutcome, 'status' | 'reasonCode' | 'fixRounds'>;

/** Endings that say nothing about the change. */
const QA_CUT_SHORT: ReadonlySet<string> = new Set(['in_progress', 'round_ended']);

/** `rounds`: the outcome of every QA round of the change, oldest first. */
export function judgeQa(rounds: readonly QaRoundFacts[]): QaVerdict {
  const tested = rounds.filter(
    (round) =>
      round.status !== 'skipped' &&
      !QA_CUT_SHORT.has(round.reasonCode ?? '') &&
      !isFinalizeQaHubFault(round),
  );
  if (tested.length === 0) return 'qa_off';
  // A round without a verdict can still have led to a fix, which the next one counts.
  const decided = tested.find((round) => round.status === 'passed' || round.status === 'failed');
  if (decided) {
    return decided.status === 'passed' && (decided.fixRounds ?? 0) === 0 ? 'first' : 'later';
  }
  return tested.some((round) => round.status === 'nothing_to_test')
    ? 'nothing_to_test'
    : 'not_verified';
}

export interface ChangeFacts {
  cardId: string;
  agentId: string | null;
  mergedAt: number;
  review: ReviewVerdict;
  ci: CiVerdict;
  qa: QaVerdict;
  prUrl: string;
  prNumber: number | null;
  sessionId: string | null;
  /** The run each verdict comes from, and the last one of the change. */
  runIds: Record<'review' | 'ci' | 'qa' | 'last', string | null>;
}

export interface CardFacts {
  /** What people did on the card, or why that is not known. */
  touches: { messages: number; approvals: number } | keyof HumanTouches['excluded'];
  sessionIds: readonly string[];
}

export interface SessionSpend {
  usd: number;
  /** Model runs with a known cost, and without one. */
  priced: number;
  unpriced: number;
}

export interface PipelineFacts {
  changes: readonly ChangeFacts[];
  cards: ReadonlyMap<string, CardFacts>;
  spend: ReadonlyMap<string, SessionSpend>;
  /** Links at high confidence or better, or confirmed by a person. */
  defects: ReadonlyArray<{ linkId: string; defect: string; cardId: string; mergedAt: number }>;
  unmerged: ReadonlyArray<{ agentId: string | null; endedAt: number }>;
}

// ── Counting ──────────────────────────────────────────────────────────────

function figure(numerator: number, denominator: number): PipelineFigure {
  const enough = denominator >= PIPELINE_MIN_SAMPLE;
  return {
    rate: enough ? numerator / denominator : null,
    numerator,
    denominator,
    enough,
    reason: enough ? null : NOT_ENOUGH_DATA,
  };
}

function firstPass<E extends string>(
  verdicts: ReadonlyArray<Verdict<E>>,
  reasons: readonly E[],
): PipelineFigure & { excluded: Record<E, number> } {
  const count = (verdict: Verdict<E>) => verdicts.filter((v) => v === verdict).length;
  const first = count('first');
  return {
    ...figure(first, first + count('later')),
    excluded: Object.fromEntries(reasons.map((r) => [r, count(r)])) as Record<E, number>,
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function humanTouches(cards: readonly CardFacts[]): HumanTouches {
  const excluded = { no_session: 0, session_deleted: 0 };
  const perCard: number[] = [];
  let messages = 0;
  let approvals = 0;
  for (const { touches } of cards) {
    if (typeof touches === 'string') {
      excluded[touches] += 1;
      continue;
    }
    messages += touches.messages;
    approvals += touches.approvals;
    perCard.push(touches.messages + touches.approvals);
  }
  const mean = figure(messages + approvals, perCard.length);
  const zero = perCard.filter((n) => n === 0).length;
  return {
    ...mean,
    messages,
    approvals,
    median: mean.enough ? median(perCard) : null,
    zero_touch_cards: zero,
    zero_touch_share: mean.enough ? zero / perCard.length : null,
    excluded,
  };
}

function costPerCard(
  cards: readonly CardFacts[],
  spend: ReadonlyMap<string, SessionSpend>,
): CostPerCard {
  // A session that built two of the cards is paid for once.
  const sessions = new Set<string>();
  let known = 0;
  for (const { sessionIds } of cards) {
    if (!sessionIds.some((id) => (spend.get(id)?.priced ?? 0) > 0)) continue;
    known += 1;
    for (const id of sessionIds) sessions.add(id);
  }
  const excluded = { no_cost_data: cards.length - known };
  if (known === 0) {
    const reason = cards.length === 0 ? NOT_ENOUGH_DATA : NO_COST_DATA;
    const none = { rate: null, numerator: null, denominator: 0, enough: false, reason };
    return { ...none, complete: false, excluded };
  }
  let usd = 0;
  let unpriced = 0;
  for (const id of sessions) {
    usd += spend.get(id)?.usd ?? 0;
    unpriced += spend.get(id)?.unpriced ?? 0;
  }
  return { ...figure(usd, known), complete: unpriced === 0, excluded };
}

interface Slice {
  changes: readonly ChangeFacts[];
  defects: PipelineFacts['defects'];
  unmerged: PipelineFacts['unmerged'];
}

function summarize(facts: PipelineFacts, slice: Slice, provisional: boolean): PipelineMetricsGroup {
  const { changes } = slice;
  const cardIds = new Set(changes.map((c) => c.cardId));
  const cards = [...cardIds].map((id) => facts.cards.get(id)!);
  const defects = slice.defects.filter((d) => cardIds.has(d.cardId));
  return {
    merged_cards: cards.length,
    merged_changes: changes.length,
    unmerged_runs: slice.unmerged.length,
    review_first_pass: firstPass(
      changes.map((c) => c.review),
      ['not_reviewed'],
    ),
    ci_first_pass: firstPass(
      changes.map((c) => c.ci),
      ['infra_error', 'no_checks'],
    ),
    qa_first_pass: firstPass(
      changes.map((c) => c.qa),
      ['qa_off', 'nothing_to_test', 'not_verified'],
    ),
    human_touches: humanTouches(cards),
    escaped_defects: {
      ...figure(new Set(defects.map((d) => d.defect)).size, cards.length),
      cards_with_defects: new Set(defects.map((d) => d.cardId)).size,
      provisional,
    },
    cost_per_card: costPerCard(cards, facts.spend),
  };
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function computePipelineMetrics(
  facts: PipelineFacts,
  window: PipelineWindow,
  now: Date,
): PipelineMetrics {
  const maturingSince = now.getTime() - ESCAPED_DEFECT_WINDOW_MS;
  const between = (from: number, to: number): Slice => ({
    changes: facts.changes.filter((c) => c.mergedAt >= from && c.mergedAt < to),
    defects: facts.defects.filter((d) => d.mergedAt >= from && d.mergedAt < to),
    unmerged: facts.unmerged.filter((u) => u.endedAt >= from && u.endedAt < to),
  });
  const { since, until } = window;
  const all = between(since, until);
  const agents = new Set([...all.changes, ...all.unmerged].map((x) => x.agentId));
  return {
    window: {
      since: iso(since),
      until: iso(until),
      bucket: window.bucket,
      min_sample: PIPELINE_MIN_SAMPLE,
      maturing_since: iso(maturingSince),
    },
    overall: summarize(facts, all, until > maturingSince),
    by_agent: [...agents]
      .map((agentId) => ({
        agent_id: agentId,
        ...summarize(
          facts,
          {
            changes: all.changes.filter((c) => c.agentId === agentId),
            defects: all.defects,
            unmerged: all.unmerged.filter((u) => u.agentId === agentId),
          },
          until > maturingSince,
        ),
      }))
      .sort(
        (a, b) =>
          b.merged_cards - a.merged_cards ||
          b.unmerged_runs - a.unmerged_runs ||
          (a.agent_id ?? '').localeCompare(b.agent_id ?? ''),
      ),
    series: bucketsOf(window).map(({ from, to }) => ({
      start: iso(from),
      end: iso(to),
      ...summarize(facts, between(from, to), to > maturingSince),
    })),
  };
}

// ── Reading ───────────────────────────────────────────────────────────────

interface RunRow {
  id: string;
  card_id: string;
  session_id: string | null;
  branch: string;
  pr_url: string | null;
  status: string;
  phase: string | null;
  trigger_source: string;
  started_at: number;
  ended_at: number | null;
  retry_of_run_id: string | null;
  qa_outcome: string | null;
  flake_recovered_jobs: string | null;
  inherited_failures: string | null;
}

function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Finalize runs of the project, oldest first, without those that check the default branch. */
function readRuns(db: Db, projectId: string, from: number): RunRow[] {
  return db
    .prepare(
      `SELECT id, card_id, session_id, branch, pr_url, status, phase, trigger_source, started_at,
              ended_at, retry_of_run_id, qa_outcome, flake_recovered_jobs, inherited_failures
         FROM finalize_runs
        WHERE project_id = ? AND started_at >= ? AND trigger_source NOT IN ('git_push', 'scheduled')
        ORDER BY started_at, rowid`,
    )
    .all(projectId, from) as RunRow[];
}

/** Runs by their family: a run and its automatic retries, oldest first. */
function families(runs: readonly RunRow[]): Map<string, RunRow[]> {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const rootOf = (run: RunRow): string => {
    const seen = new Set<string>();
    let first = run;
    while (first.retry_of_run_id && !seen.has(first.id)) {
      seen.add(first.id);
      const parent = byId.get(first.retry_of_run_id);
      if (!parent) break;
      first = parent;
    }
    return first.id;
  };
  return groupBy(runs, rootOf);
}

/** The runs of every change. A run belongs to one change: the first merged after it started. */
function runsOfChanges(
  changes: readonly MergedChange[],
  byFamily: ReadonlyMap<string, readonly RunRow[]>,
): Map<MergedChange, RunRow[]> {
  const familyOf = new Map<string, readonly RunRow[]>();
  const all = [...byFamily.values()].flat();
  for (const family of byFamily.values()) for (const run of family) familyOf.set(run.id, family);
  const byUrl = groupBy(
    all.filter((run) => run.pr_url),
    (run) => run.pr_url,
  );
  const unpushedByBranch = groupBy(
    all.filter((run) => !run.pr_url),
    (run) => run.branch,
  );
  const taken = new Set<string>();
  const result = new Map<MergedChange, RunRow[]>();
  for (const change of [...changes].sort((a, b) => a.mergedAt - b.mergedAt)) {
    const own: RunRow[] = [];
    const take = (runs: readonly RunRow[] = []) => {
      for (const run of runs) {
        if (taken.has(run.id) || run.started_at > change.mergedAt) continue;
        taken.add(run.id);
        own.push(run);
      }
    };
    take(byUrl.get(change.prUrl));
    const branches = new Set(own.map((run) => run.branch));
    if (change.branch !== null) branches.add(change.branch);
    for (const branch of branches) take(unpushedByBranch.get(branch));
    for (const run of [...own]) take(familyOf.get(run.id));
    result.set(
      change,
      own.sort((a, b) => a.started_at - b.started_at),
    );
  }
  return result;
}

/** `@ids` as rows, read first so that the other table is found by its index. */
const EACH_ID = 'json_each(@ids) ids CROSS JOIN';
const BATCH = 200;

/**
 * Reads for some of the ids at a time and lets the Hub answer others in between: a
 * year of a busy project is about a second of reading. Rows of one id stay in the
 * order they were read in.
 */
async function inBatches<T>(
  ids: Iterable<string | number>,
  read: (ids: string) => T[],
): Promise<T[]> {
  const all = [...new Set(ids)];
  const rows: T[] = [];
  for (let i = 0; i < all.length; i += BATCH) {
    for (const row of read(JSON.stringify(all.slice(i, i + BATCH)))) rows.push(row);
    await nextTurn();
  }
  return rows;
}

const idsOf = (runs: readonly RunRow[]): string[] => runs.map((run) => run.id);

async function readReviewVerdicts(db: Db, runs: readonly RunRow[]): Promise<Map<string, string[]>> {
  const stmt = db.prepare(
    `SELECT r.run_id, r.verdict
       FROM ${EACH_ID} finalize_review_rounds r ON r.run_id = ids.value
      ORDER BY r.created_at, r.round`,
  );
  const rows = await inBatches(
    idsOf(runs),
    (ids) => stmt.all({ ids }) as Array<{ run_id: string; verdict: string }>,
  );
  return new Map(
    [...groupBy(rows, (r) => r.run_id)].map(([id, rounds]) => [id, rounds.map((r) => r.verdict)]),
  );
}

interface FailedAttempt {
  run_id: string;
  job_id: string;
  matrix_key: string;
  round: number;
  head_sha: string | null;
}

/**
 * Whether a job failed that the change is to blame for. What Finalize recorded about a
 * job speaks only of its last failure: a flake is one that passed next without a fix,
 * and a failure of the default branch is the one the run ended with. Failures on
 * earlier commits count, since a fix can have come after them.
 */
function failedByChange(run: RunRow, failures: readonly FailedAttempt[]): boolean {
  const flakes = new Map(
    parseFlakeGate(run.flake_recovered_jobs).jobs.map((job) => [
      jobInstanceKey(job.jobId, job.matrixKey),
      Math.max(...(job.failedRounds ?? [])),
    ]),
  );
  const inherited = new Set(
    (parseInheritedFailures(run.inherited_failures)?.instances ?? []).map((job) =>
      jobInstanceKey(job.jobId, job.matrixKey),
    ),
  );
  const byJob = groupBy(failures, (a) => jobInstanceKey(a.job_id, a.matrix_key));
  return [...byJob].some(([job, attempts]) => {
    const excused = inherited.has(job)
      ? Math.max(...attempts.map((a) => a.round))
      : flakes.get(job);
    const commit = attempts.find((a) => a.round === excused)?.head_sha;
    return attempts.some((a) => a.round !== excused && !(commit && a.head_sha === commit));
  });
}

async function readCiFacts(db: Db, runs: readonly RunRow[]): Promise<Map<string, CiRunFacts>> {
  const ranIn = async (
    table: 'finalize_run_job_attempts' | 'finalize_run_steps',
    runIds: readonly string[],
    states = `'passed', 'failed'`,
  ): Promise<Set<string>> => {
    const stmt = db
      .prepare(
        `SELECT ids.value FROM json_each(@ids) ids
          WHERE EXISTS (SELECT 1 FROM ${table} t
                         WHERE t.run_id = ids.value AND t.state IN (${states}))`,
      )
      .pluck();
    return new Set(await inBatches(runIds, (ids) => stmt.all({ ids }) as string[]));
  };
  const attempted = await ranIn('finalize_run_job_attempts', idsOf(runs));
  // Steps only have their latest state, and a failed cache step fails no job. So they
  // decide only for runs without the history of each round.
  const others = idsOf(runs).filter((id) => !attempted.has(id));
  const stepped = await ranIn('finalize_run_steps', others);
  const stepFailed = await ranIn('finalize_run_steps', others, `'failed'`);
  // Without the jobs that passed on the same commit: nothing was fixed there.
  const failed = db.prepare(
    `SELECT a.run_id, a.job_id, a.matrix_key, a.round, a.head_sha
       FROM ${EACH_ID} finalize_run_job_attempts a ON a.run_id = ids.value
      WHERE a.state = 'failed'
        AND NOT EXISTS (SELECT 1 FROM finalize_run_job_attempts p
                         WHERE p.run_id = a.run_id AND p.job_id = a.job_id
                           AND p.matrix_key = a.matrix_key AND p.head_sha = a.head_sha
                           AND p.state = 'passed')`,
  );
  const failures = groupBy(
    await inBatches(attempted, (ids) => failed.all({ ids }) as FailedAttempt[]),
    (a) => a.run_id,
  );

  return new Map(
    runs.map((run) => {
      const checked = stepped.has(run.id) || attempted.has(run.id);
      return [
        run.id,
        {
          infraError: run.status === 'infra_error' && (checked || run.phase === 'tasks'),
          checked,
          failed: attempted.has(run.id)
            ? failedByChange(run, failures.get(run.id) ?? [])
            : // Stopping a run kills its steps, which then count as failed.
              stepFailed.has(run.id) && run.status !== 'cancelled',
        },
      ];
    }),
  );
}

async function readQaRounds(db: Db, runs: readonly RunRow[]): Promise<Map<string, QaRoundFacts[]>> {
  const tested = runs.filter((run) => run.qa_outcome);
  // `qa_outcome` is the newest result, also of a round that was cut short and never saved.
  // Only the saved rounds before it are read, because a round holds all of its cases.
  const earlier = db.prepare(
    `SELECT q.run_id, json_extract(q.progress, '$.outcome.status') AS status,
            json_extract(q.progress, '$.outcome.reasonCode') AS reasonCode,
            json_extract(q.progress, '$.outcome.fixRounds') AS fixRounds
       FROM ${EACH_ID} finalize_qa_rounds q ON q.run_id = ids.value
       JOIN finalize_runs f ON f.id = q.run_id
      WHERE q.recorded_at IS NOT
            CASE WHEN json_valid(f.qa_outcome) THEN json_extract(f.qa_outcome, '$.recordedAt') END
      ORDER BY q.recorded_at`,
  );
  const rows = await inBatches(
    idsOf(tested),
    (ids) => earlier.all({ ids }) as Array<QaRoundFacts & { run_id: string }>,
  );
  const rounds = new Map<string, QaRoundFacts[]>(
    groupBy(
      rows.filter((row) => row.status),
      (row) => row.run_id,
    ),
  );
  for (const run of tested) {
    const newest = parseFinalizeQaOutcome(run.qa_outcome);
    if (newest) rounds.set(run.id, [...(rounds.get(run.id) ?? []), newest]);
  }
  return rounds;
}

/** The sessions that worked on each card, with those a run or a merge names. */
async function readCardSessions(
  db: Db,
  named: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Map<string, Set<string>>> {
  const stmt = db.prepare(
    `SELECT c.id AS card_id, c.session_id FROM ${EACH_ID} kanban_cards c ON c.id = ids.value
      WHERE c.session_id IS NOT NULL
     UNION
     SELECT s.worker_card_id, s.id FROM ${EACH_ID} sessions s ON s.worker_card_id = ids.value
     UNION
     SELECT f.card_id, f.session_id FROM ${EACH_ID} finalize_runs f ON f.card_id = ids.value
      WHERE f.session_id IS NOT NULL`,
  );
  const rows = await inBatches(
    named.keys(),
    (ids) => stmt.all({ ids }) as Array<{ card_id: string; session_id: string }>,
  );
  const sessions = new Map([...named].map(([cardId, ids]) => [cardId, new Set(ids)]));
  for (const row of rows) sessions.get(row.card_id)!.add(row.session_id);
  return sessions;
}

/**
 * Messages people wrote per session, without its first message: that one is the
 * request, whoever wrote it. With `marked` only messages marked as a person's count.
 */
async function readPersonMessages(
  db: Db,
  sessionIds: readonly string[],
  marked: boolean,
): Promise<Map<string, number>> {
  const stmt = db.prepare(
    `SELECT m.session_id,
            CASE WHEN substr(m.content, 1, ${CARD_BRIEF_OPENING.length}) = '${CARD_BRIEF_OPENING}'
                 THEN m.content ELSE substr(m.content, 1, ${HUB_WRITTEN_HEAD_CHARS}) END AS content,
            COALESCE(m.metadata LIKE '%"sentByPerson":true%', 0) AS person
       FROM ${EACH_ID} messages m ON m.session_id = ids.value
      WHERE m.role = 'user'
      ORDER BY m.session_id, m.created_at, m.rowid`,
  );
  const rows = await inBatches(sessionIds, (ids) =>
    // Judged here, so that the texts are not kept.
    (stmt.all({ ids }) as Array<{ session_id: string; content: string; person: 0 | 1 }>).map(
      (row) => ({
        sessionId: row.session_id,
        byPerson: row.person === 1 || (!marked && !isHubWrittenMessage(row.content)),
      }),
    ),
  );
  return new Map(
    [...groupBy(rows, (row) => row.sessionId)].map(([id, [, ...later]]) => [
      id,
      later.filter((row) => row.byPerson).length,
    ]),
  );
}

interface TouchSources {
  /** Holds the approval requests (`orgs.db`). */
  orgsDb: Db;
  /** Names a review of a person can have. Agents sign with their own. */
  personNames: readonly string[];
}

/** What people approved, per card: a name for each, so that none counts twice. */
async function readApprovals(
  db: Db,
  projectId: string,
  sources: TouchSources,
  changes: readonly MergedChange[],
  cardSessions: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Map<string, Set<string>>> {
  const approvals = new Map([...cardSessions.keys()].map((id) => [id, new Set<string>()]));
  const cardsOfSession = new Map<string, string[]>();
  for (const [cardId, sessions] of cardSessions) {
    for (const id of sessions) cardsOfSession.set(id, [...(cardsOfSession.get(id) ?? []), cardId]);
  }
  const add = (cardIds: Iterable<string>, name: string) => {
    for (const id of cardIds) approvals.get(id)?.add(name);
  };

  // Acceptance cases a person approved, or decided the card does not need.
  const plans = db
    .prepare(
      `SELECT id, card_id, session_id FROM qa_plans
        WHERE project_id = ? AND kind = 'card' AND decided_by = 'user'`,
    )
    .all(projectId) as Array<{ id: string; card_id: string | null; session_id: string | null }>;
  for (const plan of plans) {
    add(
      plan.card_id ? [plan.card_id] : (cardsOfSession.get(plan.session_id ?? '') ?? []),
      `cases:${plan.id}`,
    );
  }

  // Answers to what an agent asked to do. Rules answer the rest.
  const asked = sources.orgsDb.prepare(
    `SELECT a.id, a.session_id
       FROM ${EACH_ID} approval_requests a ON a.session_id = ids.value
      WHERE a.resolution IN ('allow_once', 'always_allow', 'allow_session', 'deny')`,
  );
  const answers = await inBatches(
    cardsOfSession.keys(),
    (ids) => asked.all({ ids }) as Array<{ id: string; session_id: string }>,
  );
  for (const answer of answers) add(cardsOfSession.get(answer.session_id)!, `ask:${answer.id}`);

  const cardOfPull = new Map(
    changes.flatMap((c) =>
      c.prUrl === `/projects/${projectId}/pulls/${c.prNumber}`
        ? [[c.prNumber!, c.cardId] as const]
        : [],
    ),
  );
  const names = JSON.stringify(sources.personNames);
  const approving = db.prepare(
    `SELECT r.id, r.pr_number
       FROM ${EACH_ID} pull_request_reviews r
            ON r.project_id = @projectId AND r.pr_number = ids.value
      WHERE r.state = 'approved' AND r.reviewer IN (SELECT value FROM json_each(@names))`,
  );
  const reviews = await inBatches(
    cardOfPull.keys(),
    (ids) => approving.all({ projectId, ids, names }) as Array<{ id: string; pr_number: number }>,
  );
  for (const review of reviews) add([cardOfPull.get(review.pr_number)!], `review:${review.id}`);
  return approvals;
}

async function readSpend(
  db: Db,
  sessionIds: readonly string[],
): Promise<Map<string, SessionSpend>> {
  const stmt = db.prepare(
    `SELECT t.session_id AS id, COALESCE(SUM(COALESCE(t.cost_usd, t.estimated_usd)), 0) AS usd,
            COUNT(COALESCE(t.cost_usd, t.estimated_usd)) AS priced, COUNT(*) AS turns
       FROM ${EACH_ID} model_spend_turns t ON t.session_id = ids.value
      GROUP BY t.session_id`,
  );
  const rows = await inBatches(
    sessionIds,
    (ids) => stmt.all({ ids }) as Array<{ id: string; usd: number; priced: number; turns: number }>,
  );
  return new Map(
    rows.map(({ id, usd, priced, turns }) => [id, { usd, priced, unpriced: turns - priced }]),
  );
}

export interface PipelineFactsOptions extends TouchSources {
  projectId: string;
  window: Pick<PipelineWindow, 'since' | 'until'>;
  now: Date;
  /** The project marks the messages of people (`message-person.ts`). */
  marksPersonMessages: boolean;
}

/** `db` is that of the active organization, where the links are read too. */
export async function loadPipelineFacts(
  db: Db,
  opts: PipelineFactsOptions,
): Promise<PipelineFacts> {
  const { projectId, now } = opts;
  const { since, until } = opts.window;
  // Before the first wait, during which the active organization can change. A defect
  // comes after the merge that caused it.
  const links = listEscapedDefects({ projectId, since, minConfidence: 'high' });
  // Merges outside the window too: a run belongs to the merge it led to, wherever that is.
  const from = since - LONGEST_RUN_MS;
  const merged = mergedChanges({ db }, projectId, from, now.getTime());
  await nextTurn();
  const byFamily = families(readRuns(db, projectId, from));
  const runsOf = runsOfChanges(merged, byFamily);
  const mergedRuns = new Set(idsOf([...runsOf.values()].flat()));
  await nextTurn();

  const changes = merged.filter((change) => change.mergedAt >= since && change.mergedAt < until);
  const runs = changes.flatMap((change) => runsOf.get(change)!);
  const reviews = await readReviewVerdicts(db, runs);
  const ci = await readCiFacts(db, runs);
  const qa = await readQaRounds(db, runs);

  const named = new Map<string, Set<string>>();
  for (const change of changes) {
    const sessions = named.get(change.cardId) ?? new Set<string>();
    named.set(change.cardId, sessions);
    if (change.sessionId) sessions.add(change.sessionId);
    for (const run of runsOf.get(change)!) if (run.session_id) sessions.add(run.session_id);
  }
  const cardSessions = await readCardSessions(db, named);
  const sessionIds = [...new Set([...cardSessions.values()].flatMap((ids) => [...ids]))];
  const existing = db.prepare(`SELECT s.id FROM ${EACH_ID} sessions s ON s.id = ids.value`).pluck();
  const left = new Set(await inBatches(sessionIds, (ids) => existing.all({ ids }) as string[]));
  const messages = await readPersonMessages(db, sessionIds, opts.marksPersonMessages);
  const approvals = await readApprovals(db, projectId, opts, changes, cardSessions);

  const cards = new Map<string, CardFacts>();
  for (const [cardId, sessions] of cardSessions) {
    const ids = [...sessions];
    // The messages go with the session.
    const deleted = ids.some((id) => !left.has(id));
    const touches = {
      messages: ids.reduce((sum, id) => sum + (messages.get(id) ?? 0), 0),
      approvals: approvals.get(cardId)!.size,
    };
    cards.set(cardId, {
      touches: ids.length === 0 ? 'no_session' : deleted ? 'session_deleted' : touches,
      sessionIds: ids,
    });
  }

  const sessionAgent = db.prepare('SELECT agent_id FROM sessions WHERE id = ?').pluck();
  const terminal = new Set<string>(FINALIZE_TERMINAL_STATUSES);
  const unmerged = [...byFamily.values()].flatMap((family) => {
    const last = family.at(-1)!;
    if (last.ended_at === null || last.ended_at < since || last.ended_at >= until) return [];
    if (!terminal.has(last.status) || last.trigger_source === 'pr_push') return [];
    if (family.some((run) => mergedRuns.has(run.id))) return [];
    const agent = last.session_id
      ? (sessionAgent.get(last.session_id) as string | undefined)
      : undefined;
    return [{ agentId: agent ?? branchAgent(last.branch), endedAt: last.ended_at }];
  });

  return {
    changes: changes.map((change) => {
      const own = runsOf.get(change)!;
      return {
        cardId: change.cardId,
        agentId: change.agentId,
        mergedAt: change.mergedAt,
        review: judgeReview(own.flatMap((run) => reviews.get(run.id) ?? [])),
        ci: judgeCi(own.map((run) => ci.get(run.id)!)),
        qa: judgeQa(own.flatMap((run) => qa.get(run.id) ?? [])),
        prUrl: change.prUrl,
        prNumber: change.prNumber,
        sessionId: change.sessionId,
        runIds: {
          review: own.find((run) => reviews.has(run.id))?.id ?? null,
          ci: own.find((run) => ci.get(run.id)!.failed)?.id ?? null,
          qa:
            own.find((run) => {
              const verdict = judgeQa(qa.get(run.id) ?? []);
              return verdict === 'first' || verdict === 'later';
            })?.id ?? null,
          last: own.at(-1)?.id ?? null,
        },
      };
    }),
    cards,
    spend: await readSpend(db, sessionIds),
    defects: links.flatMap(({ id, defect, cause }) =>
      cause.mergedAt === null
        ? []
        : [
            {
              linkId: id,
              defect: `${defect.kind}\n${defect.id}`,
              cardId: cause.cardId,
              mergedAt: Date.parse(cause.mergedAt),
            },
          ],
    ),
    unmerged,
  };
}
