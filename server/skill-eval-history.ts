/**
 * Skill eval history: one row per eval run, so a skill's results can be read
 * back and compared with the run before it.
 *
 * A row stores results as data (per case, per variant, per assertion), not the
 * rendered Markdown. Model output is redacted and cut to a short excerpt; the
 * full reply is never kept.
 *
 * `skill_hash` is a sha256 of the exact skill injection the with-skill variant
 * was given (SKILL.md, including its lessons section, plus the injection
 * wrapper). Two runs with the same hash saw the same skill. `evals_hash`
 * covers the eval definitions that ran, so a reader can tell when the test
 * cases themselves changed.
 *
 * Runs come in two kinds. `run` is the normal history shown on the Skills
 * page. `candidate` is a run of a skill text that is not on disk (a skill with
 * a pending lesson applied), linked to that pending item by `candidate_for`;
 * candidates never appear in the normal history and are never the "previous
 * run" of a normal one.
 *
 * SQL stays portable (no rowid, no SQLite-only functions) for the Postgres
 * adapter.
 */
import { createHash, randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import {
  SKILL_EVAL_RUNS_SCHEMA,
  resolveSkillEvalHistoryLimit,
  type SkillEvalRunKind,
} from './skill-eval-history-schema.js';

export {
  SKILL_EVAL_RUNS_SCHEMA,
  SKILL_EVAL_RUN_KINDS,
  DEFAULT_SKILL_EVAL_HISTORY_LIMIT,
  resolveSkillEvalHistoryLimit,
  type SkillEvalRunKind,
} from './skill-eval-history-schema.js';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import type { SkillEval, SkillEvalAssertionType } from './skill-evals.js';
import {
  runSkillEvals,
  type EvalVariantResult,
  type RunSkillEvalsOptions,
  type SkillEvalSummary,
} from './skill-eval-runner.js';

/** Longest stored output excerpt per variant (after redaction). */
export const EVAL_OUTPUT_EXCERPT_MAX = 400;
const EVAL_ERROR_MAX = 300;

export function hashSkillInjection(skillInjection: string): string {
  return createHash('sha256').update(skillInjection, 'utf8').digest('hex');
}

/** Hash of one eval's definition (prompt + assertions), independent of key order. */
export function hashEvalDefinition(ev: SkillEval): string {
  const canonical = JSON.stringify({
    prompt: ev.prompt,
    assertions: (ev.assertions ?? []).map((a) => [a.type, a.value]),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Hash of the whole suite that ran, ordered by eval id. */
export function hashEvalDefinitions(evals: SkillEval[]): string {
  const parts = [...evals]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((ev) => `${ev.id}:${hashEvalDefinition(ev)}`);
  return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex');
}

export interface StoredAssertionResult {
  type: SkillEvalAssertionType;
  value: string;
  passed: boolean;
  timedOut?: boolean;
}

export interface StoredVariantResult {
  passed: boolean;
  assertions: StoredAssertionResult[];
  /** Redacted, capped start of the model reply; the full reply is not stored. */
  excerpt: string;
  error?: string;
}

export interface StoredEvalCase {
  evalId: string;
  /** Hash of this eval's prompt + assertions, to spot a changed definition. */
  definitionHash: string;
  graded: boolean;
  withSkill: StoredVariantResult;
  baseline: StoredVariantResult;
}

export interface SkillEvalRunRecord {
  id: string;
  projectId: string;
  skillId: string;
  kind: SkillEvalRunKind;
  candidateFor: string | null;
  skillHash: string;
  evalsHash: string;
  triggeredBy: string | null;
  engine: string | null;
  model: string | null;
  total: number;
  graded: number;
  withSkillPassed: number;
  baselinePassed: number;
  cases: StoredEvalCase[];
  createdAt: string;
}

export type SkillEvalRunListItem = Omit<SkillEvalRunRecord, 'cases'>;

interface SkillEvalRunRow {
  id: string;
  project_id: string;
  skill_id: string;
  kind: string;
  candidate_for: string | null;
  skill_hash: string;
  evals_hash: string;
  triggered_by: string | null;
  engine: string | null;
  model: string | null;
  total: number;
  graded: number;
  with_skill_passed: number;
  baseline_passed: number;
  results_json?: string;
  created_at: number;
}

const redaction = buildRedactionConfig();

function redactAndCap(text: string, max: number): string {
  const value = redactText(text ?? '', redaction).value.trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function storeVariant(v: EvalVariantResult): StoredVariantResult {
  const out: StoredVariantResult = {
    passed: v.grade.graded ? v.grade.passed : false,
    assertions: v.grade.assertionResults.map((a) => ({
      type: a.assertion.type,
      value: a.assertion.value,
      passed: a.passed,
      ...(a.timedOut ? { timedOut: true } : {}),
    })),
    excerpt: v.error ? '' : redactAndCap(v.output, EVAL_OUTPUT_EXCERPT_MAX),
  };
  if (v.error) out.error = redactAndCap(v.error, EVAL_ERROR_MAX);
  return out;
}

/** Convert a runner summary into the stored per-case shape. */
export function toStoredCases(summary: SkillEvalSummary, evals: SkillEval[]): StoredEvalCase[] {
  const defs = new Map(evals.map((ev) => [ev.id, ev]));
  return summary.results.map((r) => {
    const def = defs.get(r.evalId);
    return {
      evalId: r.evalId,
      definitionHash: def
        ? hashEvalDefinition(def)
        : hashEvalDefinition({ id: r.evalId, prompt: r.prompt }),
      graded: r.graded,
      withSkill: storeVariant(r.withSkill),
      baseline: storeVariant(r.baseline),
    };
  });
}

export interface RecordSkillEvalRunInput {
  projectId: string;
  skillId: string;
  /** The exact injection the with-skill variant was given. */
  skillInjection: string;
  evals: SkillEval[];
  summary: SkillEvalSummary;
  triggeredBy?: string | null;
  engine?: string | null;
  model?: string | null;
  kind?: SkillEvalRunKind;
  /** Pending skill-improvement id; required for, and only used by, candidate runs. */
  candidateFor?: string | null;
  /** Runs kept per skill and kind; older ones are deleted. */
  historyLimit?: number;
  now?: () => number;
}

export function ensureSkillEvalRunsSchema(db: Database.Database): void {
  db.exec(SKILL_EVAL_RUNS_SCHEMA);
}

/** Store one run and prune that skill's history to `historyLimit`. Returns the record. */
export function recordSkillEvalRun(
  db: Database.Database,
  input: RecordSkillEvalRunInput,
): SkillEvalRunRecord {
  const kind = input.kind ?? 'run';
  if (kind === 'candidate' && !input.candidateFor) {
    throw new Error('a candidate eval run must name the pending item it belongs to');
  }
  const candidateFor = kind === 'candidate' ? (input.candidateFor ?? null) : null;
  const cases = toStoredCases(input.summary, input.evals);
  const createdAtMs = (input.now ?? Date.now)();
  const record: SkillEvalRunRecord = {
    id: randomUUID(),
    projectId: input.projectId,
    skillId: input.skillId,
    kind,
    candidateFor,
    skillHash: hashSkillInjection(input.skillInjection),
    evalsHash: hashEvalDefinitions(input.evals),
    triggeredBy: input.triggeredBy ?? null,
    engine: input.engine ?? null,
    model: input.model ?? null,
    total: input.summary.total,
    graded: input.summary.graded,
    withSkillPassed: input.summary.withSkillPassed,
    baselinePassed: input.summary.baselinePassed,
    cases,
    createdAt: new Date(createdAtMs).toISOString(),
  };
  const limit = resolveSkillEvalHistoryLimit(input.historyLimit);

  db.transaction(() => {
    db.prepare(
      `INSERT INTO skill_eval_runs (
        id, project_id, skill_id, kind, candidate_for, skill_hash, evals_hash,
        triggered_by, engine, model, total, graded, with_skill_passed,
        baseline_passed, results_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.projectId,
      record.skillId,
      record.kind,
      record.candidateFor,
      record.skillHash,
      record.evalsHash,
      record.triggeredBy,
      record.engine,
      record.model,
      record.total,
      record.graded,
      record.withSkillPassed,
      record.baselinePassed,
      JSON.stringify(cases),
      createdAtMs,
    );
    db.prepare(
      `DELETE FROM skill_eval_runs
        WHERE project_id = ? AND skill_id = ? AND kind = ?
          AND id NOT IN (
            SELECT id FROM skill_eval_runs
             WHERE project_id = ? AND skill_id = ? AND kind = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?
          )`,
    ).run(record.projectId, record.skillId, kind, record.projectId, record.skillId, kind, limit);
  })();

  return record;
}

function parseCases(json: string | undefined): StoredEvalCase[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredEvalCase[]) : [];
  } catch {
    return [];
  }
}

function rowToListItem(row: SkillEvalRunRow): SkillEvalRunListItem {
  return {
    id: row.id,
    projectId: row.project_id,
    skillId: row.skill_id,
    kind: row.kind === 'candidate' ? 'candidate' : 'run',
    candidateFor: row.candidate_for,
    skillHash: row.skill_hash,
    evalsHash: row.evals_hash,
    triggeredBy: row.triggered_by,
    engine: row.engine,
    model: row.model,
    total: row.total,
    graded: row.graded,
    withSkillPassed: row.with_skill_passed,
    baselinePassed: row.baseline_passed,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function rowToRecord(row: SkillEvalRunRow): SkillEvalRunRecord {
  return { ...rowToListItem(row), cases: parseCases(row.results_json) };
}

const LIST_COLUMNS = `id, project_id, skill_id, kind, candidate_for, skill_hash, evals_hash,
  triggered_by, engine, model, total, graded, with_skill_passed, baseline_passed, created_at`;

export interface ListSkillEvalRunsOptions {
  projectId: string;
  skillId: string;
  kind?: SkillEvalRunKind;
  candidateFor?: string;
  limit?: number;
  offset?: number;
}

/** Newest first. */
export function listSkillEvalRuns(
  db: Database.Database,
  opts: ListSkillEvalRunsOptions,
): { runs: SkillEvalRunListItem[]; total: number } {
  const kind = opts.kind ?? 'run';
  const where = ['project_id = ?', 'skill_id = ?', 'kind = ?'];
  const params: unknown[] = [opts.projectId, opts.skillId, kind];
  if (opts.candidateFor) {
    where.push('candidate_for = ?');
    params.push(opts.candidateFor);
  }
  const whereSql = where.join(' AND ');
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const offset = Math.max(0, opts.offset ?? 0);
  const rows = db
    .prepare(
      `SELECT ${LIST_COLUMNS} FROM skill_eval_runs WHERE ${whereSql}
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as SkillEvalRunRow[];
  const countRow = db
    .prepare(`SELECT COUNT(*) AS n FROM skill_eval_runs WHERE ${whereSql}`)
    .get(...params) as { n: number };
  return { runs: rows.map(rowToListItem), total: countRow.n };
}

export function getSkillEvalRun(
  db: Database.Database,
  projectId: string,
  skillId: string,
  runId: string,
): SkillEvalRunRecord | null {
  const row = db
    .prepare(`SELECT * FROM skill_eval_runs WHERE id = ? AND project_id = ? AND skill_id = ?`)
    .get(runId, projectId, skillId) as SkillEvalRunRow | undefined;
  return row ? rowToRecord(row) : null;
}

/**
 * The normal run that came before `run` for the same skill. For a candidate
 * run this is the latest normal run at or before it, which is what the
 * candidate should be judged against.
 */
export function getPreviousSkillEvalRun(
  db: Database.Database,
  run: Pick<SkillEvalRunRecord, 'id' | 'projectId' | 'skillId' | 'createdAt'>,
): SkillEvalRunRecord | null {
  const createdAtMs = Date.parse(run.createdAt);
  const row = db
    .prepare(
      `SELECT * FROM skill_eval_runs
        WHERE project_id = ? AND skill_id = ? AND kind = 'run' AND id <> ?
          AND (created_at < ? OR (created_at = ? AND id < ?))
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(run.projectId, run.skillId, run.id, createdAtMs, createdAtMs, run.id) as
    | SkillEvalRunRow
    | undefined;
  return row ? rowToRecord(row) : null;
}

export type CaseVerdict = 'pass' | 'fail' | 'ungraded';

export type CaseChange =
  | 'newly_passing'
  | 'newly_failing'
  | 'unchanged'
  | 'added'
  | 'removed'
  /** Subjective case (no assertions) on at least one side: nothing to compare. */
  | 'ungraded';

export interface EvalCaseComparison {
  evalId: string;
  /** Judged on the with-skill variant, which is what the skill affects. */
  change: CaseChange;
  previous: { withSkill: CaseVerdict; baseline: CaseVerdict } | null;
  current: { withSkill: CaseVerdict; baseline: CaseVerdict } | null;
  /** The eval's prompt or assertions differ between the two runs. */
  definitionChanged: boolean;
}

export interface SkillEvalRunComparison {
  previousRunId: string;
  currentRunId: string;
  skillChanged: boolean;
  evalsChanged: boolean;
  cases: EvalCaseComparison[];
  counts: Record<CaseChange, number>;
  previous: { graded: number; withSkillPassed: number; baselinePassed: number; total: number };
  current: { graded: number; withSkillPassed: number; baselinePassed: number; total: number };
}

type ComparableRun = Pick<
  SkillEvalRunRecord,
  'id' | 'skillHash' | 'evalsHash' | 'total' | 'graded' | 'withSkillPassed' | 'baselinePassed'
> & { cases: StoredEvalCase[] };

function verdictOf(c: StoredEvalCase, variant: 'withSkill' | 'baseline'): CaseVerdict {
  if (!c.graded) return 'ungraded';
  return c[variant].passed ? 'pass' : 'fail';
}

function verdicts(c: StoredEvalCase): { withSkill: CaseVerdict; baseline: CaseVerdict } {
  return { withSkill: verdictOf(c, 'withSkill'), baseline: verdictOf(c, 'baseline') };
}

/**
 * Compare two runs case by case, matching cases by eval id (never position),
 * so a reordered or edited suite still lines up. Pure.
 */
export function compareSkillEvalRuns(
  previous: ComparableRun,
  current: ComparableRun,
): SkillEvalRunComparison {
  const prevById = new Map(previous.cases.map((c) => [c.evalId, c]));
  const currById = new Map(current.cases.map((c) => [c.evalId, c]));
  const cases: EvalCaseComparison[] = [];

  for (const curr of current.cases) {
    const prev = prevById.get(curr.evalId);
    if (!prev) {
      cases.push({
        evalId: curr.evalId,
        change: 'added',
        previous: null,
        current: verdicts(curr),
        definitionChanged: false,
      });
      continue;
    }
    const p = verdictOf(prev, 'withSkill');
    const c = verdictOf(curr, 'withSkill');
    let change: CaseChange;
    if (p === 'ungraded' || c === 'ungraded') change = 'ungraded';
    else if (p === c) change = 'unchanged';
    else change = c === 'pass' ? 'newly_passing' : 'newly_failing';
    cases.push({
      evalId: curr.evalId,
      change,
      previous: verdicts(prev),
      current: verdicts(curr),
      definitionChanged: prev.definitionHash !== curr.definitionHash,
    });
  }
  for (const prev of previous.cases) {
    if (currById.has(prev.evalId)) continue;
    cases.push({
      evalId: prev.evalId,
      change: 'removed',
      previous: verdicts(prev),
      current: null,
      definitionChanged: false,
    });
  }

  const counts: Record<CaseChange, number> = {
    newly_passing: 0,
    newly_failing: 0,
    unchanged: 0,
    added: 0,
    removed: 0,
    ungraded: 0,
  };
  for (const c of cases) counts[c.change]++;

  const totals = (r: ComparableRun) => ({
    total: r.total,
    graded: r.graded,
    withSkillPassed: r.withSkillPassed,
    baselinePassed: r.baselinePassed,
  });

  return {
    previousRunId: previous.id,
    currentRunId: current.id,
    skillChanged: previous.skillHash !== current.skillHash,
    evalsChanged: previous.evalsHash !== current.evalsHash,
    cases,
    counts,
    previous: totals(previous),
    current: totals(current),
  };
}

export interface RunAndRecordSkillEvalsInput
  extends Omit<RecordSkillEvalRunInput, 'summary'>, Pick<RunSkillEvalsOptions, 'runner'> {
  getDb: () => Database.Database;
  log?: (message: string, err: unknown) => void;
}

/**
 * Run a skill's evals and store the result. A storage failure is logged and
 * the summary is still returned (`runId` is then null): recording history must
 * never cost the caller the run it paid for.
 */
export async function runAndRecordSkillEvals(
  input: RunAndRecordSkillEvalsInput,
): Promise<SkillEvalSummary & { runId: string | null }> {
  const summary = await runSkillEvals({
    skillId: input.skillId,
    skillInjection: input.skillInjection,
    evals: input.evals,
    runner: input.runner,
  });
  let runId: string | null = null;
  try {
    const { getDb, log: _log, runner: _runner, ...rest } = input;
    runId = recordSkillEvalRun(getDb(), { ...rest, summary }).id;
  } catch (err) {
    (input.log ?? defaultLog)(
      `[skill-evals] could not store eval run for ${input.projectId}/${input.skillId}`,
      err,
    );
  }
  return { ...summary, runId };
}

function defaultLog(message: string, err: unknown): void {
  console.error(message, err instanceof Error ? err.message : err);
}
