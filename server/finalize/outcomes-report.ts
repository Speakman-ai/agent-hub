/**
 * Read side of the outcome ledger: per-group pass rate, mean fix rounds, top
 * review-finding categories and top tool errors over a time window.
 *
 * `loadOutcomeLedger` reads the three sources with plain portable SQL;
 * `aggregateOutcomes` is pure so callers (the Stats route, lesson crediting,
 * the reflector) can reuse it on in-memory rows.
 *
 * Attribution rules:
 *  - A run is an outcome row (`finalize_run_completed` with a `final_status`
 *    snapshot) observed inside the window. Legacy completion events without the
 *    snapshot carry no attribution and are skipped.
 *  - Review findings count when their run is one of those runs, across every
 *    review round of the run.
 *  - `label` grouping splits the card's comma-separated labels, so one run
 *    counts once under each of its labels. Group totals can therefore sum to
 *    more than the overall totals, which count each run once.
 *  - Tool errors are taken from the same window. Under `agent` they group by
 *    their own agent id. Under `model` / `label` they group through the session
 *    of an in-window run; errors from sessions without such a run are left out
 *    of the groups but still count in the overall totals.
 *  - A null group key means the attribute was unknown (no agent, no model, or
 *    a run with no card labels).
 */
import type Database from 'better-sqlite3';

export const OUTCOME_GROUP_BYS = ['agent', 'model', 'label'] as const;
export type OutcomeGroupBy = (typeof OUTCOME_GROUP_BYS)[number];

export function isOutcomeGroupBy(value: unknown): value is OutcomeGroupBy {
  return typeof value === 'string' && (OUTCOME_GROUP_BYS as readonly string[]).includes(value);
}

/** Statuses where the run's checks passed. `ready_to_push` is parked after a green run. */
export const OUTCOME_PASS_STATUSES: ReadonlySet<string> = new Set([
  'pushed',
  'succeeded',
  'ready_to_push',
]);

export const OUTCOME_TOP_N = 5;

export interface OutcomeRunInput {
  run_id: string;
  session_id: string | null;
  agent_id: string | null;
  model: string | null;
  /** Comma-separated; '' or null both mean no labels. */
  card_labels: string | null;
  final_status: string;
  fix_round_count: number | null;
}

export interface OutcomeFindingInput {
  run_id: string;
  category: string;
}

export interface OutcomeToolErrorInput {
  tool: string;
  agent_id: string | null;
  session_id: string | null;
}

export interface OutcomeLedger {
  runs: OutcomeRunInput[];
  findings: OutcomeFindingInput[];
  toolErrors: OutcomeToolErrorInput[];
}

export interface OutcomeStats {
  runs: number;
  passed: number;
  failed: number;
  cancelled: number;
  /** passed / (runs - cancelled); null when no run settled. */
  pass_rate: number | null;
  /** Mean fix dispatches over runs that recorded a count; null when none did. */
  mean_fix_rounds: number | null;
  review_findings: number;
  top_review_categories: Array<{ category: string; count: number }>;
  tool_errors: number;
  top_tool_errors: Array<{ tool: string; count: number }>;
}

export interface OutcomeGroup extends OutcomeStats {
  key: string | null;
}

export interface OutcomesReport {
  totals: OutcomeStats;
  groups: OutcomeGroup[];
  /** Tool errors in `totals` that no group received (only possible for model / label). */
  unattributed_tool_errors: number;
}

export function splitCardLabels(raw: string | null): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ];
}

function runKeys(run: OutcomeRunInput, groupBy: OutcomeGroupBy): Array<string | null> {
  if (groupBy === 'agent') return [run.agent_id || null];
  if (groupBy === 'model') return [run.model || null];
  const labels = splitCardLabels(run.card_labels);
  return labels.length ? labels : [null];
}

class Accumulator {
  runs = 0;
  passed = 0;
  cancelled = 0;
  fixSum = 0;
  fixCount = 0;
  categories = new Map<string, number>();
  findingCount = 0;
  tools = new Map<string, number>();
  toolCount = 0;

  addRun(run: OutcomeRunInput): void {
    this.runs += 1;
    if (OUTCOME_PASS_STATUSES.has(run.final_status)) this.passed += 1;
    else if (run.final_status === 'cancelled') this.cancelled += 1;
    if (run.fix_round_count != null && Number.isFinite(run.fix_round_count)) {
      this.fixSum += run.fix_round_count;
      this.fixCount += 1;
    }
  }

  addFinding(category: string): void {
    this.findingCount += 1;
    this.categories.set(category, (this.categories.get(category) ?? 0) + 1);
  }

  addToolError(tool: string): void {
    this.toolCount += 1;
    this.tools.set(tool, (this.tools.get(tool) ?? 0) + 1);
  }

  stats(topN: number): OutcomeStats {
    const settled = this.runs - this.cancelled;
    return {
      runs: this.runs,
      passed: this.passed,
      failed: settled - this.passed,
      cancelled: this.cancelled,
      pass_rate: settled > 0 ? this.passed / settled : null,
      mean_fix_rounds: this.fixCount > 0 ? this.fixSum / this.fixCount : null,
      review_findings: this.findingCount,
      top_review_categories: top(this.categories, topN).map(([category, count]) => ({
        category,
        count,
      })),
      tool_errors: this.toolCount,
      top_tool_errors: top(this.tools, topN).map(([tool, count]) => ({ tool, count })),
    };
  }
}

function top(counts: Map<string, number>, n: number): Array<[string, number]> {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
}

export function aggregateOutcomes(
  ledger: OutcomeLedger,
  groupBy: OutcomeGroupBy,
  opts: { topN?: number } = {},
): OutcomesReport {
  const topN = opts.topN ?? OUTCOME_TOP_N;
  const totals = new Accumulator();
  const groups = new Map<string | null, Accumulator>();
  const group = (key: string | null): Accumulator => {
    let acc = groups.get(key);
    if (!acc) {
      acc = new Accumulator();
      groups.set(key, acc);
    }
    return acc;
  };

  const keysByRun = new Map<string, Array<string | null>>();
  const keysBySession = new Map<string, Set<string | null>>();
  for (const run of ledger.runs) {
    if (keysByRun.has(run.run_id)) continue;
    const keys = runKeys(run, groupBy);
    keysByRun.set(run.run_id, keys);
    totals.addRun(run);
    for (const key of keys) group(key).addRun(run);
    if (run.session_id) {
      let set = keysBySession.get(run.session_id);
      if (!set) keysBySession.set(run.session_id, (set = new Set()));
      for (const key of keys) set.add(key);
    }
  }

  for (const finding of ledger.findings) {
    const keys = keysByRun.get(finding.run_id);
    if (!keys) continue;
    totals.addFinding(finding.category);
    for (const key of keys) group(key).addFinding(finding.category);
  }

  let unattributedToolErrors = 0;
  for (const err of ledger.toolErrors) {
    totals.addToolError(err.tool);
    const keys =
      groupBy === 'agent'
        ? [err.agent_id || null]
        : err.session_id
          ? [...(keysBySession.get(err.session_id) ?? [])]
          : [];
    if (keys.length === 0) unattributedToolErrors += 1;
    for (const key of keys) group(key).addToolError(err.tool);
  }

  const out: OutcomeGroup[] = [...groups.entries()].map(([key, acc]) => ({
    key,
    ...acc.stats(topN),
  }));
  out.sort((a, b) => {
    if (b.runs !== a.runs) return b.runs - a.runs;
    if (a.key === null) return b.key === null ? 0 : 1;
    if (b.key === null) return -1;
    return a.key.localeCompare(b.key);
  });
  return {
    totals: totals.stats(topN),
    groups: out,
    unattributed_tool_errors: unattributedToolErrors,
  };
}

const RUNS_IN_WINDOW = `
  FROM finalize_metrics
  WHERE project_id = ? AND metric_name = 'finalize_run_completed'
    AND final_status IS NOT NULL AND run_id IS NOT NULL
    AND observed_at >= ? AND observed_at < ?`;

/** Reads the ledger rows for one project and `[fromMs, toMs)` window. */
export function loadOutcomeLedger(
  db: Database.Database,
  args: { projectId: string; fromMs: number; toMs: number },
): OutcomeLedger {
  const window = [args.projectId, args.fromMs, args.toMs];
  const runs = db
    .prepare(
      `SELECT run_id, session_id, agent_id, model, card_labels, final_status, fix_round_count
       ${RUNS_IN_WINDOW}
       ORDER BY observed_at ASC, id ASC`,
    )
    .all(...window) as OutcomeRunInput[];
  const findings = db
    .prepare(
      `SELECT run_id, category FROM finalize_review_findings
        WHERE project_id = ? AND run_id IN (SELECT run_id ${RUNS_IN_WINDOW})`,
    )
    .all(args.projectId, ...window) as OutcomeFindingInput[];
  const toolErrors = db
    .prepare(
      `SELECT tool, agent_id, session_id FROM tool_errors
        WHERE project_id = ? AND observed_at >= ? AND observed_at < ?`,
    )
    .all(...window) as OutcomeToolErrorInput[];
  return { runs, findings, toolErrors };
}

export const OUTCOME_RUN_RESULTS = ['passed', 'failed', 'cancelled', 'changes_requested'] as const;
export type OutcomeRunResult = (typeof OUTCOME_RUN_RESULTS)[number];

export function isOutcomeRunResult(value: unknown): value is OutcomeRunResult {
  return typeof value === 'string' && (OUTCOME_RUN_RESULTS as readonly string[]).includes(value);
}

/**
 * Same pass/cancel split as the aggregate figures; a run that did not pass
 * and ended on a `changes_requested` verdict is reported as such so a caller
 * can tell a review rejection from a red check.
 */
export function classifyRunOutcome(
  finalStatus: string,
  reviewerVerdict: string | null,
): OutcomeRunResult {
  if (OUTCOME_PASS_STATUSES.has(finalStatus)) return 'passed';
  if (finalStatus === 'cancelled') return 'cancelled';
  if (reviewerVerdict === 'changes_requested') return 'changes_requested';
  return 'failed';
}

export interface OutcomeReviewRound {
  round: number;
  verdict: string;
  finding_count: number;
  /** Unix ms the round's verdict was recorded. */
  created_at: number;
}

export interface OutcomeRunRow {
  run_id: string;
  session_id: string | null;
  session_name: string | null;
  session_owner_user_id: string | null;
  agent_id: string | null;
  card_id: string | null;
  branch: string | null;
  pr_url: string | null;
  outcome: OutcomeRunResult;
  final_status: string;
  reviewer_verdict: string | null;
  failure_reason: string | null;
  fix_round_count: number | null;
  /** Every reviewer pass of the run, first round first; empty when none was recorded. */
  review_rounds: OutcomeReviewRound[];
  started_at: number | null;
  ended_at: number | null;
  completed_at: number;
}

export const OUTCOME_RUNS_DEFAULT_LIMIT = 200;
export const OUTCOME_RUNS_MAX_LIMIT = 1000;

/**
 * SQL twin of `classifyRunOutcome`, so the outcome filter and the limit run in
 * the query. Parameters: the pass statuses, in `OUTCOME_PASS_STATUSES` order.
 */
const OUTCOME_SQL = `CASE
    WHEN m.final_status IN (${[...OUTCOME_PASS_STATUSES].map(() => '?').join(', ')}) THEN 'passed'
    WHEN m.final_status = 'cancelled' THEN 'cancelled'
    WHEN m.reviewer_verdict = 'changes_requested' THEN 'changes_requested'
    ELSE 'failed'
  END`;

function loadReviewRounds(
  db: Database.Database,
  runIds: readonly string[],
): Map<string, OutcomeReviewRound[]> {
  const byRun = new Map<string, OutcomeReviewRound[]>();
  if (runIds.length === 0) return byRun;
  const rows = db
    .prepare(
      `SELECT run_id, round, verdict, finding_count, created_at
         FROM finalize_review_rounds
        WHERE run_id IN (SELECT value FROM json_each(?))
        ORDER BY run_id, round`,
    )
    .all(JSON.stringify(runIds)) as Array<OutcomeReviewRound & { run_id: string }>;
  for (const { run_id, ...round } of rows) {
    const rounds = byRun.get(run_id);
    if (rounds) rounds.push(round);
    else byRun.set(run_id, [round]);
  }
  return byRun;
}

/**
 * One row per outcome-ledger run in `[fromMs, toMs)`, newest first.
 * `ownerUserId` set to a string keeps only runs whose session that user owns;
 * `null` keeps none (callers pass it for an anonymous non-admin); omitted
 * lists every run. Dedup (newest row of a run wins), the outcome filter and the
 * limit all run in SQL, so the run query returns at most `limit + 1` rows; the
 * extra row only reports truncation. Review rounds are read for the listed runs.
 */
export function loadOutcomeRuns(
  db: Database.Database,
  args: {
    projectId: string;
    fromMs: number;
    toMs: number;
    ownerUserId?: string | null;
    outcome?: OutcomeRunResult;
    limit?: number;
  },
): { runs: OutcomeRunRow[]; truncated: boolean } {
  const limit = Math.min(
    Math.max(1, Math.floor(args.limit ?? OUTCOME_RUNS_DEFAULT_LIMIT)),
    OUTCOME_RUNS_MAX_LIMIT,
  );
  if (args.ownerUserId === null) return { runs: [], truncated: false };
  const passStatuses = [...OUTCOME_PASS_STATUSES];
  const params: unknown[] = [
    ...passStatuses,
    args.projectId,
    args.fromMs,
    args.toMs,
    args.fromMs,
    args.toMs,
  ];
  let extra = '';
  if (args.ownerUserId !== undefined) {
    extra += ' AND s.owner_user_id = ?';
    params.push(args.ownerUserId);
  }
  if (args.outcome) {
    extra += ` AND ${OUTCOME_SQL} = ?`;
    params.push(...passStatuses, args.outcome);
  }
  params.push(limit + 1);
  const rows = db
    .prepare(
      `SELECT m.run_id, m.session_id, s.name AS session_name, s.owner_user_id AS session_owner_user_id,
              m.agent_id, r.card_id, r.branch, r.pr_url,
              ${OUTCOME_SQL} AS outcome,
              m.final_status, m.reviewer_verdict, m.failure_reason, m.fix_round_count,
              r.started_at, r.ended_at, m.observed_at AS completed_at
         FROM finalize_metrics m
         LEFT JOIN finalize_runs r ON r.id = m.run_id
         LEFT JOIN sessions s ON s.id = m.session_id
        WHERE m.project_id = ? AND m.metric_name = 'finalize_run_completed'
          AND m.final_status IS NOT NULL AND m.run_id IS NOT NULL
          AND m.observed_at >= ? AND m.observed_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM finalize_metrics d
             WHERE d.run_id = m.run_id AND d.project_id = m.project_id
               AND d.metric_name = 'finalize_run_completed' AND d.final_status IS NOT NULL
               AND d.observed_at >= ? AND d.observed_at < ?
               AND (d.observed_at > m.observed_at OR (d.observed_at = m.observed_at AND d.id > m.id))
          )${extra}
        ORDER BY m.observed_at DESC, m.id DESC
        LIMIT ?`,
    )
    .all(...params) as Array<Omit<OutcomeRunRow, 'review_rounds'>>;
  const truncated = rows.length > limit;
  const listed = truncated ? rows.slice(0, limit) : rows;
  const rounds = loadReviewRounds(
    db,
    listed.map((r) => r.run_id),
  );
  return {
    runs: listed.map((r) => ({ ...r, review_rounds: rounds.get(r.run_id) ?? [] })),
    truncated,
  };
}
