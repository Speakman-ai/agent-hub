/**
 * Finalize Code Changes adoption metrics emitter + reader.
 *
 * See wiki: `finalize-code-changes-architecture-v0` §14
 * (Metrics & Observability).
 *
 * Why this exists.
 * During the dogfood window we need to answer questions like:
 *   - How many Finalize runs are humans clicking vs. agents auto-firing?
 *   - What fraction of runs complete successfully?
 *   - How long do runs actually take?
 *   - What's the spread on fix-dispatch counts per run?
 *   - Of merged PRs, what share came through Finalize?
 *
 * Answers come from `finalize_metrics`, an append-only event log keyed by
 * project. Completion rows also carry the outcome summary (see outcomes.ts).
 * Each other emitter call writes one row at the moment the event
 * occurs; the read endpoint aggregates the window the caller asked for.
 * There is no UI at v0 — the endpoint + ad-hoc SQL is the dogfood surface.
 *
 * Design notes
 * - **Counters vs. histograms.** Both are stored as flat rows. A counter
 *   row has `value = 1`; a histogram row has `value = <sample>`. The
 *   reader differentiates by the metric's `MetricKind`.
 * - **Labels.** `labels` is a JSON object string. The reader uses
 *   `json_extract(...)` to fan out per-label groupings.
 * - **Non-fatal writes.** Every emitter is wrapped in try/catch — a DB
 *   hiccup must never crash a finalize run. Errors land on the supplied
 *   `log` sink so they're visible in production logs.
 * - **No async fan-out at v0.** Writes are synchronous against
 *   better-sqlite3; the volume is tiny (a few rows per run).
 */
import type { Stmts } from '../types.js';
import type { JobResourceSummary } from './job-resource-sampler.js';
import type { JobStartupTimings } from './job-startup.js';
import type { EnvironmentBoot } from './environment-boot.js';
import type { QaFixFiles } from './qa-fix-files.js';

// Metric vocabulary

/**
 * Every metric the Finalize feature emits. Keeping this as a string
 * union (not a CHECK constraint on the DB column) means we can add new
 * metrics without a schema migration; the read API still validates
 * names against this list.
 */
export const METRIC_NAMES = [
  /**
   * One row per Finalize run that started.
   * Labels: `{ trigger_source: 'ui_button' | 'agent_block' }`.
   */
  'finalize_run_started',
  /**
   * One row per Finalize run that reached a terminal state.
   * Labels: `{ status, trigger_source }`.
   */
  'finalize_run_completed',
  /**
   * Per completed run: total active seconds billed to the §13 budget.
   * Histogram sample lives in `value`.
   */
  'finalize_run_active_seconds',
  /**
   * Per completed run: wall-clock seconds from `started_at` to terminal.
   * Histogram sample lives in `value`.
   */
  'finalize_run_wall_seconds',
  /**
   * Per completed run: total fix-dispatch loops the run produced.
   * Histogram sample lives in `value`.
   */
  'finalize_fix_dispatch_count',
  /**
   * Reviewer verdict from the review phase.
   * Labels: `{ verdict: 'approved' | 'changes_requested', attempt_index }`.
   */
  'finalize_reviewer_verdict',
  /**
   * One row per CI step the runner actually executed.
   * Labels: `{ step_name, status: 'passed' | 'failed', exit_code }`.
   */
  'finalize_step_result',
  /**
   * Counter — incremented when the stall watchdog parks a run at the
   * 24-hour terminal.
   */
  'finalize_stalled_no_response_count',
  /**
   * One row per merged PR observed in the webhook handler.
   * Labels: `{ source: 'finalize' | 'external' }`.
   */
  'merged_pr_provenance',
  /**
   * One row per parity observation recorded by the Finalize↔GitHub parity
   * harness (see `server/finalize/parity-store.ts`). Labels:
   * `{ divergence_class }` — one of agree_green / agree_red / false_green /
   * false_red / indeterminate. Aggregating this counter over a window gives
   * the false-green rate the epic exit bar gates on (~0 over 200+ PRs).
   */
  'finalize_github_parity',
  /**
   * Per CI job: peak host RAM used (bytes) while the job ran. One job per
   * host on the fleet, so host memory == job memory (see
   * job-resource-sampler.ts). Histogram sample in `value`. Labels:
   * `{ job_name, matrix_key, mem_total_bytes }`.
   */
  'finalize_job_peak_memory_bytes',
  /**
   * Per CI job: peak whole-host CPU utilization (0..100) over any sampling
   * interval. Histogram sample in `value`. Labels: `{ job_name, matrix_key }`.
   */
  'finalize_job_cpu_percent',
  /**
   * Per CI job: seconds spent in one runner startup phase before the job's
   * first step could run (see job-startup.ts for the phase list). Histogram
   * sample in `value`. Labels: `{ phase, backend, job_name }`.
   */
  'finalize_job_startup_seconds',
  /**
   * Per PR or QA environment: seconds spent in one boot phase (see
   * environment-boot.ts). A database restore or migration that the app runs in
   * its own entrypoint is not visible to the runner: it counts as `health`, or
   * as `start` when another service waits for that container to be healthy. Only
   * the config's own seed steps count as `data`. Agents from before this metric
   * report no phases, so only `queue` is recorded for them. Histogram sample in
   * `value`. Labels: `{ phase, environment, backend, outcome, layer_cache }`.
   */
  'finalize_environment_boot_seconds',
  /**
   * Counter, one row per commit QA tests after an earlier one of the same
   * change failed: which kind of files the change's own diff differs in between
   * the two (`qa-fix-files.ts`). It tells a fixed bug from added test data. Labels:
   * `{ since, head, changed: 'product' | 'test_data' | 'none', product_files,
   * other_files }`.
   */
  'finalize_qa_fix',
] as const;

export type MetricName = (typeof METRIC_NAMES)[number];

/**
 * How the reader aggregates each metric.
 *
 *   - `'counter'` — `count(rows)` per label combination.
 *   - `'histogram'` — counts plus quantile estimates (`p50`, `p95`, `p99`)
 *     and `min`/`max`/`avg` over `value`. Histograms with `< 1` sample
 *     return `null` quantiles to keep clients honest.
 */
export type MetricKind = 'counter' | 'histogram';

const METRIC_KIND: Record<MetricName, MetricKind> = {
  finalize_run_started: 'counter',
  finalize_run_completed: 'counter',
  finalize_run_active_seconds: 'histogram',
  finalize_run_wall_seconds: 'histogram',
  finalize_fix_dispatch_count: 'histogram',
  finalize_reviewer_verdict: 'counter',
  finalize_step_result: 'counter',
  finalize_stalled_no_response_count: 'counter',
  merged_pr_provenance: 'counter',
  finalize_github_parity: 'counter',
  finalize_job_peak_memory_bytes: 'histogram',
  finalize_job_cpu_percent: 'histogram',
  finalize_job_startup_seconds: 'histogram',
  finalize_environment_boot_seconds: 'histogram',
  finalize_qa_fix: 'counter',
};

export function getMetricKind(name: MetricName): MetricKind {
  return METRIC_KIND[name];
}

export function isMetricName(value: unknown): value is MetricName {
  return typeof value === 'string' && (METRIC_NAMES as readonly string[]).includes(value);
}

// Emitter surface

export interface MetricsDeps {
  stmts: Pick<Stmts, 'insertFinalizeMetric'>;
  /** Defaults to `Date.now`. Injection makes tests deterministic. */
  now?: () => number;
  /** Defaults to `console.warn`. */
  log?: (msg: string) => void;
}

export interface RecordMetricArgs {
  projectId: string;
  name: MetricName;
  /** Optional label map; serialised as JSON. Empty by default. */
  labels?: Record<string, string | number | boolean | null>;
  /** Counter rows omit this (defaults to `1`). Histograms pass the sample. */
  value?: number;
  /** Optional back-link to `finalize_runs.id`. */
  runId?: string | null;
}

/**
 * Lowest-level emitter — every named helper below delegates to this.
 * Catches and logs every error so metric writes can never crash callers.
 *
 * Labels are sorted alphabetically before stringification so callers
 * comparing serialised labels (in assertions, dedup logic, etc.) see a
 * canonical shape regardless of insertion order.
 */
export function recordMetric(deps: MetricsDeps, args: RecordMetricArgs): void {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((msg: string) => console.warn(msg));
  const value = args.value ?? 1;
  const labelsJson = canonicalLabels(args.labels);
  try {
    deps.stmts.insertFinalizeMetric.run(
      args.projectId,
      args.name,
      labelsJson,
      value,
      args.runId ?? null,
      now(),
    );
  } catch (err) {
    log(
      `[finalize-metrics] insert failed for project=${args.projectId} name=${args.name}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function canonicalLabels(
  labels: Record<string, string | number | boolean | null> | undefined,
): string {
  if (!labels) return '{}';
  const keys = Object.keys(labels).sort();
  const canonical: Record<string, string | number | boolean | null> = {};
  for (const k of keys) canonical[k] = labels[k];
  return JSON.stringify(canonical);
}

// Typed helpers — one per metric
//
// The orchestrator and phase modules call these by name rather than
// invoking `recordMetric` directly, so the label contract is enforced at
// the type level and a typo on `trigger_source` becomes a TS error
// instead of a silently-dropped row.

export function recordRunStarted(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    triggerSource: 'ui_button' | 'agent_block';
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_run_started',
    labels: { trigger_source: args.triggerSource },
    runId: args.runId,
  });
}

/** Credits a settled run's outcome to the entries its session was shown. */
export type CreditRunOutcome = (args: {
  runId: string;
  fixRoundCount: number;
  memoryWorkspace: string | null;
}) => void;

export function recordRunCompleted(
  deps: Omit<MetricsDeps, 'stmts'> & {
    stmts: Pick<Stmts, 'upsertFinalizeOutcome'>;
    /**
     * Lesson crediting (`makeOutcomeCreditor` in lesson-credit.ts). Injected
     * rather than imported: lesson-credit reaches db.ts, which imports this
     * module through parity-store, and a static import closes that cycle.
     */
    creditOutcome?: CreditRunOutcome;
  },
  args: {
    projectId: string;
    runId: string;
    triggerSource: 'ui_button' | 'agent_block';
    /** Per-run fix dispatches, not the cumulative infra-retry family total. */
    fixRoundCount: number;
    /** Workspace whose MEMORY.md entries the session was shown (`project.ahw`). */
    memoryWorkspace?: string | null;
  },
): void {
  const log = deps.log ?? console.warn;
  try {
    deps.stmts.upsertFinalizeOutcome.run({
      projectId: args.projectId,
      runId: args.runId,
      triggerSource: args.triggerSource,
      observedAt: (deps.now ?? Date.now)(),
      fixRoundCount: args.fixRoundCount,
    });
  } catch (err) {
    log(
      `[finalize-metrics] outcome write failed for run=${args.runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  // Beside the outcome write so no terminal path skips it; never fails the run.
  if (!deps.creditOutcome) return;
  try {
    deps.creditOutcome({
      runId: args.runId,
      fixRoundCount: args.fixRoundCount,
      memoryWorkspace: args.memoryWorkspace ?? null,
    });
  } catch (err) {
    log(
      `[finalize-metrics] lesson credit failed for run=${args.runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export function recordRunActiveSeconds(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    activeSeconds: number;
    status: string;
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_run_active_seconds',
    labels: { status: args.status },
    value: args.activeSeconds,
    runId: args.runId,
  });
}

export function recordRunWallSeconds(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    wallSeconds: number;
    status: string;
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_run_wall_seconds',
    labels: { status: args.status },
    value: args.wallSeconds,
    runId: args.runId,
  });
}

export function recordFixDispatchCount(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    count: number;
    status: string;
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_fix_dispatch_count',
    labels: { status: args.status },
    value: args.count,
    runId: args.runId,
  });
}

export function recordReviewerVerdict(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    verdict: 'approved' | 'changes_requested';
    /** 1-indexed iteration of the fix-dispatch loop this verdict landed on. */
    attemptIndex: number;
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_reviewer_verdict',
    labels: {
      verdict: args.verdict,
      attempt_index: args.attemptIndex,
    },
    runId: args.runId,
  });
}

export function recordStepResult(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    stepName: string;
    status: 'passed' | 'failed';
    exitCode: number;
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_step_result',
    labels: {
      step_name: args.stepName,
      status: args.status,
      exit_code: args.exitCode,
    },
    runId: args.runId,
  });
}

/**
 * Per-CI-job resource high-water marks, reported by the runner agent at job
 * end. Emits the peak-memory histogram always, and the peak-CPU histogram when
 * CPU sampling was available. The full per-job summary (incl. avg CPU /
 * duration) is in the runner + Hub `[finalize-job-resources]` log lines; the
 * metrics carry the two capacity-relevant samples for aggregation + the
 * per-run UI badge. Labels stay low-cardinality so the aggregate histogram
 * groups cleanly by job.
 */
export function recordJobResourceSummary(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    /** The CI job name (e.g. `e2e`), from the wire spec's `jobId`. */
    jobName: string;
    matrixKey: string;
    summary: JobResourceSummary;
  },
): void {
  // Keep matrix_key faithful (empty string for unsharded jobs) — the UI renders
  // a "default" affordance, but the metric must not conflate a real key of '' .
  const labels = { job_name: args.jobName, matrix_key: args.matrixKey };
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_job_peak_memory_bytes',
    labels: { ...labels, mem_total_bytes: args.summary.memTotalBytes },
    value: args.summary.peakMemBytes,
    runId: args.runId,
  });
  if (args.summary.peakCpuPercent !== null) {
    recordMetric(deps, {
      projectId: args.projectId,
      name: 'finalize_job_cpu_percent',
      labels,
      value: args.summary.peakCpuPercent,
      runId: args.runId,
    });
  }
}

/**
 * One `finalize_job_startup_seconds` row per measured phase. Phases are given
 * in milliseconds and stored as seconds (3 decimals) to match the other
 * duration histograms.
 */
export function recordJobStartup(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    jobName: string;
    backend: string;
    phases: JobStartupTimings;
  },
): void {
  for (const [phase, ms] of Object.entries(args.phases)) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    recordMetric(deps, {
      projectId: args.projectId,
      name: 'finalize_job_startup_seconds',
      labels: { phase, backend: args.backend, job_name: args.jobName },
      value: Math.round(ms) / 1000,
      runId: args.runId,
    });
  }
}

/** One `finalize_environment_boot_seconds` row per measured phase. */
export function recordEnvironmentBoot(
  deps: MetricsDeps,
  args: {
    projectId: string;
    environment: 'qa' | 'pr';
    backend: 'local' | 'remote';
    outcome: 'ready' | 'failed' | 'lost';
    boot: EnvironmentBoot;
  },
): void {
  for (const [phase, ms] of Object.entries(args.boot.phases)) {
    if (!Number.isFinite(ms) || ms < 0) continue;
    recordMetric(deps, {
      projectId: args.projectId,
      name: 'finalize_environment_boot_seconds',
      labels: {
        phase,
        environment: args.environment,
        backend: args.backend,
        outcome: args.outcome,
        layer_cache: args.boot.layerCache,
      },
      value: Math.round(ms) / 1000,
    });
  }
}

export function recordQaFix(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId: string;
    /** The commit that failed, and the one QA tests now. */
    since: string;
    head: string;
    fix: QaFixFiles;
  },
): void {
  const { since, head, fix } = args;
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_qa_fix',
    labels: {
      since,
      head,
      changed: fix.changed,
      product_files: fix.productFiles,
      other_files: fix.otherFiles,
    },
    runId: args.runId,
  });
}

export function recordStalledNoResponse(
  deps: MetricsDeps,
  args: { projectId: string; runId: string },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_stalled_no_response_count',
    runId: args.runId,
  });
}

export function recordMergedPrProvenance(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId?: string | null;
    source: 'finalize' | 'external';
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'merged_pr_provenance',
    labels: { source: args.source },
    runId: args.runId ?? null,
  });
}

export function recordGithubParity(
  deps: MetricsDeps,
  args: {
    projectId: string;
    runId?: string | null;
    divergenceClass: string;
  },
): void {
  recordMetric(deps, {
    projectId: args.projectId,
    name: 'finalize_github_parity',
    labels: { divergence_class: args.divergenceClass },
    runId: args.runId ?? null,
  });
}

// Aggregation

export interface MetricLabelGroup {
  /** Stringified label map (canonical key order). */
  labels: Record<string, string | number | boolean | null>;
  /** Number of rows matching this label combination. */
  count: number;
}

export interface HistogramSummary {
  /** Number of samples. */
  count: number;
  /** Smallest sample. `null` when `count === 0`. */
  min: number | null;
  /** Largest sample. `null` when `count === 0`. */
  max: number | null;
  /** Arithmetic mean. `null` when `count === 0`. */
  avg: number | null;
  /** 50th-percentile sample (Type 7 / linear interpolation). */
  p50: number | null;
  /** 95th percentile. */
  p95: number | null;
  /** 99th percentile. */
  p99: number | null;
}

export interface CounterAggregate {
  metric: MetricName;
  kind: 'counter';
  /** Sum of all rows. */
  count: number;
  /** Per-label-combination breakdown. */
  groups: MetricLabelGroup[];
}

export interface HistogramAggregate {
  metric: MetricName;
  kind: 'histogram';
  /** Histogram summary across all rows. */
  summary: HistogramSummary;
  /** Per-label-combination breakdown (each with its own summary). */
  groups: Array<{
    labels: Record<string, string | number | boolean | null>;
    summary: HistogramSummary;
  }>;
}

export type MetricAggregate = CounterAggregate | HistogramAggregate;

export interface AggregateOptions {
  /**
   * Restrict the response to a subset of metrics. Unknown names are
   * dropped (no error). Empty / undefined returns every metric.
   */
  metrics?: MetricName[];
}

/**
 * Group rows by `metric_name` and reduce each bucket into a
 * `MetricAggregate`. Pure: callers fetch the rows via
 * `listAllFinalizeMetricsInRange` and pass them here. Keeping the
 * aggregation out of SQL means the same code works against tests'
 * inline arrays and against the production DB.
 */
export function aggregateMetrics(
  rows: ReadonlyArray<{
    metric_name: string;
    labels: string;
    value: number;
  }>,
  opts: AggregateOptions = {},
): MetricAggregate[] {
  const allow = opts.metrics ? new Set<string>(opts.metrics) : null;
  const byMetric = new Map<MetricName, Array<{ labels: string; value: number }>>();
  for (const row of rows) {
    if (!isMetricName(row.metric_name)) continue;
    if (allow && !allow.has(row.metric_name)) continue;
    let bucket = byMetric.get(row.metric_name);
    if (!bucket) {
      bucket = [];
      byMetric.set(row.metric_name, bucket);
    }
    bucket.push({ labels: row.labels, value: row.value });
  }

  // Ensure every requested (or known) metric is represented even if
  // zero rows landed in the window — empty counters / histograms are a
  // signal in themselves and clients shouldn't have to special-case the
  // "key not present" path.
  const wantedMetrics: MetricName[] = (opts.metrics ?? [...METRIC_NAMES]).filter(isMetricName);

  const out: MetricAggregate[] = [];
  for (const metric of wantedMetrics) {
    const bucket = byMetric.get(metric) ?? [];
    const kind = getMetricKind(metric);
    if (kind === 'counter') {
      out.push(buildCounterAggregate(metric, bucket));
    } else {
      out.push(buildHistogramAggregate(metric, bucket));
    }
  }
  return out;
}

function buildCounterAggregate(
  metric: MetricName,
  bucket: ReadonlyArray<{ labels: string; value: number }>,
): CounterAggregate {
  const groups = new Map<string, { labels: Record<string, unknown>; count: number }>();
  for (const row of bucket) {
    const parsed = parseLabels(row.labels);
    const key = JSON.stringify(parsed);
    const entry = groups.get(key);
    if (entry) {
      entry.count += 1;
    } else {
      groups.set(key, { labels: parsed, count: 1 });
    }
  }
  return {
    metric,
    kind: 'counter',
    count: bucket.length,
    groups: [...groups.values()].map((g) => ({
      labels: g.labels as Record<string, string | number | boolean | null>,
      count: g.count,
    })),
  };
}

function buildHistogramAggregate(
  metric: MetricName,
  bucket: ReadonlyArray<{ labels: string; value: number }>,
): HistogramAggregate {
  const all = bucket.map((r) => r.value);
  const groups = new Map<string, { labels: Record<string, unknown>; values: number[] }>();
  for (const row of bucket) {
    const parsed = parseLabels(row.labels);
    const key = JSON.stringify(parsed);
    const entry = groups.get(key);
    if (entry) {
      entry.values.push(row.value);
    } else {
      groups.set(key, { labels: parsed, values: [row.value] });
    }
  }
  return {
    metric,
    kind: 'histogram',
    summary: summarize(all),
    groups: [...groups.values()].map((g) => ({
      labels: g.labels as Record<string, string | number | boolean | null>,
      summary: summarize(g.values),
    })),
  };
}

function parseLabels(json: string): Record<string, unknown> {
  if (!json || json === '{}') return {};
  try {
    const v = JSON.parse(json);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Compute count / min / max / avg / p50 / p95 / p99 over a sample.
 * Quantiles use linear interpolation (Type 7). For `count === 0` every
 * field except `count` is `null` so clients see the absence of data
 * explicitly rather than zero.
 */
export function summarize(values: ReadonlyArray<number>): HistogramSummary {
  if (values.length === 0) {
    return { count: 0, min: null, max: null, avg: null, p50: null, p95: null, p99: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    avg: sum / sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
  };
}

function quantile(sortedAsc: ReadonlyArray<number>, q: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const idx = (sortedAsc.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  const frac = idx - lo;
  return sortedAsc[lo] * (1 - frac) + sortedAsc[hi] * frac;
}

// Range parsing

/**
 * Hard cap on any range window — 1 year. Applies to both the relative
 * (`<N><m|h|d>`) form and the explicit (`<isoFrom>..<isoTo>`) form so a
 * window cannot pull more rows than is reasonable for an in-memory
 * aggregator. The cap is duration-aware: it bounds the resolved
 * milliseconds, not the literal magnitude of the input number, so
 * `9000m` (~6 days) is accepted and `8760d` (~24 years) is refused.
 */
export const RANGE_MAX_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Inclusivity epsilon (ms) added to the upper bound of **now-anchored**
 * windows (the blank default and the relative `<N><m|h|d>` form).
 *
 * The read query is half-open: `observed_at >= fromMs AND observed_at < toMs`.
 * For a window that ends at "now", the present instant must be *inside* the
 * window — otherwise a metric row written in the same millisecond the window
 * is computed (`observed_at === now()`) is excluded by the strict `< toMs`.
 * That is a real boundary flake: under load the final emitter write of a
 * Finalize run and the subsequent read can land in the same ms, silently
 * dropping that row from the aggregate. Bumping `toMs` by 1ms makes the
 * current instant fall inside `[fromMs, toMs)`.
 *
 * Explicit `<isoFrom>..<isoTo>` ranges are NOT bumped — their half-open
 * `[from, to)` semantics are intentional so adjacent windows tile without
 * double-counting a row at the shared boundary.
 */
export const NOW_ANCHOR_EPSILON_MS = 1;

/**
 * Parse the `range` query-string passed to the read endpoint. Accepts:
 *   - `1h`, `24h`, `30m`, `7d`, `90d` — relative windows ending now.
 *   - `<isoFrom>..<isoTo>` — explicit `[from, to)` half-open interval.
 *     The `..` separator is used instead of `:` so ISO8601 timestamps
 *     (which contain colons of their own) can be split unambiguously.
 *
 * Returns `null` if the input is unparseable or larger than
 * {@link RANGE_MAX_MS}; the route maps that to 400.
 */
export function parseRange(
  raw: string | undefined | null,
  now: () => number = Date.now,
): { fromMs: number; toMs: number } | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    // Default window: 24h ending now.
    const nowMs = now();
    return { fromMs: nowMs - 24 * 60 * 60 * 1000, toMs: nowMs + NOW_ANCHOR_EPSILON_MS };
  }
  const rel = /^([0-9]+)\s*(m|h|d)$/i.exec(trimmed);
  if (rel) {
    const value = Number(rel[1]);
    if (!Number.isFinite(value) || value <= 0) return null;
    const unit = rel[2].toLowerCase();
    const unitMs = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    const windowMs = value * unitMs;
    if (windowMs > RANGE_MAX_MS) return null;
    const nowMs = now();
    return { fromMs: nowMs - windowMs, toMs: nowMs + NOW_ANCHOR_EPSILON_MS };
  }
  const sep = trimmed.indexOf('..');
  if (sep > 0) {
    const fromIso = trimmed.slice(0, sep);
    const toIso = trimmed.slice(sep + 2);
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    if (
      Number.isFinite(fromMs) &&
      Number.isFinite(toMs) &&
      fromMs < toMs &&
      toMs - fromMs <= RANGE_MAX_MS
    ) {
      return { fromMs, toMs };
    }
  }
  return null;
}
