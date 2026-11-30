/**
 * `.agent-hub/ci.yaml` `jobs:` body parser (GHA-style
 * jobs + matrix).
 *
 * The document root (`version`, `on`, `timeout_minutes`) is parsed by
 * ci-config.ts, which then hands the rest of the mapping to
 * {@link parseCiConfigJobs}. This file owns `jobs`, `runs-on`,
 * `matrix.include`, job/step `env`, and the `needs` dependency graph.
 */
import {
  FINALIZE_TIMEOUT_DEFAULT_MINUTES,
  FINALIZE_TIMEOUT_MAX_MINUTES,
  FINALIZE_TIMEOUT_MIN_MINUTES,
  validateStepTimeoutMinutes,
  type CiConfigParseError,
  type CiConfigParseResult,
  type CiTrigger,
} from './ci-config.js';
import {
  CACHE_MAX_ENTRIES_PER_JOB,
  CACHE_MAX_PATHS,
  CACHE_MAX_RESTORE_KEYS,
  validateCachePath,
  validateKeyTemplate,
  type CiCacheEntry,
  type CiStepCacheAction,
} from './ci-cache-spec.js';

export interface CiStep {
  /**
   * Step display name. Defaults to `step <index>` (1-indexed) when the
   * author omitted the field — index is filled in here so downstream
   * code never has to re-derive it.
   */
  name: string;
  /**
   * Shell command. Executed verbatim under `bash -euo pipefail -c <run>`
   * inside the job's runner container.
   */
  run: string;
  /**
   * Step-level environment variables; values may contain `${VAR}`
   * placeholders resolved against the job env. Injected into the step's
   * process environment (as `docker exec -e` args — never inlined into
   * `run`, which is persisted/displayed). Absent when the step declared no
   * `env:`.
   */
  env?: Record<string, string>;
  /**
   * Optional per-step wall-clock cap in minutes (GHA `timeout-minutes` parity).
   * Enforced locally by the remote runner agent (kills the container exec on
   * expiry). It can only TIGHTEN the per-step deadline — the defensive per-spawn
   * hard cap stays an upper bound, so a value above it is clamped to the cap.
   */
  timeoutMinutes?: number;
  /**
   * Set only on the Restore/Save cache steps the job runner plans from a job's
   * `cache:` entries. Never parsed from YAML.
   */
  cache?: CiStepCacheAction;
}

export interface CiJob {
  runsOn: string;
  failFast: boolean;
  /**
   * Warm-up job: run this job to completion before any non-warmup job starts.
   * Use for a one-shot prepare pass (build images, seed the DB snapshot, warm
   * the dep cache into the shared /finalize-cache) so the fan-out matrix shards
   * load from a warm cache instead of all building concurrently. Acts as a
   * single barrier — every warmup job finishes before the rest begin.
   */
  warmup: boolean;
  /**
   * Job ids this job depends on (GHA `needs:`). The job's instances do not
   * start until every needed job has completed successfully; if a needed job
   * fails, this job is skipped. Use to scope a prepare job to only the jobs
   * that consume its cache (e.g. `e2e` needs `prepare`, while `backend` /
   * `frontend` run immediately). Normalized to an array (a bare string is
   * accepted in YAML). Empty when omitted.
   */
  needs: string[];
  /** One entry per parallel matrix shard (GHA `matrix.include`). */
  matrixInclude: Array<Record<string, string>>;
  /**
   * Matrix variable naming the suite each instance belongs to (e.g. `suite`
   * when one `test` job holds server, client and mobile shards). Instances
   * with different values never share test files, so dynamic test selection
   * can rerun only one suite's shards when a test file is added, deleted or
   * renamed. Without it, that rerun covers the whole job.
   */
  shardBy?: string;
  /**
   * Optional code-path globs this job covers (e.g. `['server/**', 'e2e/**']`).
   * Used only by the flake-recovery classifier (see
   * `server/finalize/flake-recovery.ts`): when a job fails on one fix-loop
   * round and passes on a later round, the recovery is only treated as a real
   * fix if an intervening commit touched one of these paths. A job that
   * recovers with no matching change is flagged as a laundered flake. Omit to
   * fall back to the coarse "any code change counts as a fix" heuristic.
   */
  paths?: string[];
  /**
   * S3-backed cache entries for paths under /finalize-cache, shared across
   * runner hosts (see ci-cache.ts). Absent when omitted.
   */
  cache?: CiCacheEntry[];
  /**
   * How many extra times a FAILED shard (job instance) is re-run within the
   * same checks phase before its failure is reported. The shard command is
   * re-executed from the start on the SAME commit (no code change between
   * runs), so this recovers a flaky test that passes on a subsequent run
   * (GHA/Playwright/Jest `retries` parity). Only a genuine test `failure` is
   * retried — an infra `runner_cancelled` / `spot_reclaimed` collateral has
   * its own transient retry (see job-runner.ts), and a `timeout` is never
   * retried. `retries: 0` disables.
   *
   * Default when the key is omitted: {@link DEFAULT_JOB_RETRIES} (2) for a
   * normal job, overridable with `FINALIZE_JOB_RETRIES_DEFAULT`. A **warmup**
   * job defaults to **0** — warmup runs one-shot setup/preparation (build
   * images, seed the DB, warm the cache), not tests, so silently re-running a
   * failed setup command is not flaky-test tolerance and would change failure
   * semantics for non-test work. An explicit `retries:` on a warmup job is
   * still honored if an operator genuinely wants it.
   */
  retries: number;
  env?: Record<string, string>;
  steps: CiStep[];
}

/**
 * Default per-job `retries` when a job omits the key. Config-driven flaky-test
 * tolerance is opt-out (default 2), so a shard that fails on a flaky test is
 * re-run up to twice on the same commit before the round is reported red.
 * Override globally with `FINALIZE_JOB_RETRIES_DEFAULT` (a non-negative
 * integer; anything invalid falls back to this constant).
 */
export const DEFAULT_JOB_RETRIES = 2;

/** Hard ceiling on `retries` — a typo like `retries: 999` can't loop a shard forever. */
export const MAX_JOB_RETRIES = 10;

/** Resolve the fallback `retries` used when a job omits the key. */
export function resolveDefaultJobRetries(): number {
  const raw = process.env.FINALIZE_JOB_RETRIES_DEFAULT?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && String(n) === raw) return Math.min(MAX_JOB_RETRIES, n);
  }
  return DEFAULT_JOB_RETRIES;
}

export interface CiConfig {
  version: 2;
  on: CiTrigger[];
  timeoutMinutes: number;
  env?: Record<string, string>;
  jobs: Record<string, CiJob>;
}

export interface JobInstance {
  jobId: string;
  matrixKey: string;
  matrix: Record<string, string>;
  runsOn: string;
  failFast: boolean;
  /** Run to completion (barrier) before non-warmup instances start. */
  warmup: boolean;
  /** This instance's value of the job's `shard-by` matrix variable. */
  shardGroup?: string;
  /** Job ids that must complete successfully before this instance runs. */
  needs: string[];
  /** Extra same-commit re-runs of this shard on a genuine test failure (see CiJob.retries). */
  retries: number;
  cache?: CiCacheEntry[];
  steps: CiStep[];
  /** Merged env: top + job + matrix builtins (not step env). */
  env: Record<string, string>;
}

const TOP_LEVEL_KEYS = new Set(['version', 'on', 'timeout_minutes', 'env', 'jobs']);
const JOB_KEYS = new Set([
  'runs-on',
  'fail-fast',
  'warmup',
  'needs',
  'paths',
  'retries',
  'cache',
  'matrix',
  'shard-by',
  'env',
  'steps',
]);
const STEP_KEYS = new Set(['name', 'run', 'env', 'timeout_minutes']);

export type CiConfigJobsErrorCode =
  | 'missing_jobs'
  | 'invalid_jobs_shape'
  | 'empty_jobs'
  | 'invalid_job_shape'
  | 'unknown_job_key'
  | 'missing_runs_on'
  | 'invalid_runs_on'
  | 'invalid_matrix_shape'
  | 'empty_matrix'
  | 'invalid_matrix_entry'
  | 'invalid_shard_by'
  | 'invalid_env_shape'
  | 'invalid_env_entry'
  | 'invalid_fail_fast'
  | 'invalid_warmup'
  | 'invalid_needs'
  | 'invalid_paths'
  | 'invalid_retries'
  | 'invalid_cache'
  | 'unknown_needs_job'
  | 'cyclic_needs'
  | 'unknown_top_level_key'
  | 'missing_steps'
  | 'invalid_steps_shape'
  | 'empty_steps'
  | 'invalid_step_shape'
  | 'unknown_step_key'
  | 'missing_step_run'
  | 'invalid_step_run'
  | 'invalid_step_name'
  | 'invalid_step_timeout';

type ErrorCode = CiConfigJobsErrorCode | import('./ci-config.js').CiConfigErrorCode;

function err(
  code: ErrorCode,
  message: string,
  path?: string,
): { ok: false; error: CiConfigParseError } {
  return {
    ok: false,
    error: path
      ? { code: code as CiConfigParseError['code'], message, path }
      : { code: code as CiConfigParseError['code'], message },
  };
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return `'${value}'`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return describeType(value);
}

function parseEnvMap(
  raw: unknown,
  path: string,
): { ok: true; env: Record<string, string> } | { ok: false; error: CiConfigParseError } {
  if (raw === null || raw === undefined) {
    return { ok: true, env: {} };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return err(
      'invalid_env_shape',
      `'${path}' must be a mapping of string keys to string values.`,
      path,
    );
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      return err(
        'invalid_env_entry',
        `'${path}.${key}' must be a string; got ${describeValue(value)}.`,
        `${path}.${key}`,
      );
    }
    env[key] = value;
  }
  return { ok: true, env };
}

function parseSteps(
  stepsRaw: unknown,
  jobPath: string,
): { ok: true; steps: CiStep[] } | { ok: false; error: CiConfigParseError } {
  if (!Array.isArray(stepsRaw)) {
    return err('invalid_steps_shape', `'${jobPath}.steps' must be a list.`, `${jobPath}.steps`);
  }
  if (stepsRaw.length === 0) {
    return err(
      'empty_steps',
      `'${jobPath}.steps' must declare at least one step.`,
      `${jobPath}.steps`,
    );
  }
  const steps: CiStep[] = [];
  for (let i = 0; i < stepsRaw.length; i++) {
    const stepPath = `${jobPath}.steps[${i}]`;
    const raw = stepsRaw[i];
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
      return err('invalid_step_shape', `'${stepPath}' must be a mapping.`, stepPath);
    }
    const stepObj = raw as Record<string, unknown>;
    for (const key of Object.keys(stepObj)) {
      if (!STEP_KEYS.has(key)) {
        return err(
          'unknown_step_key',
          `Unknown key in '${stepPath}': '${key}' (allowed: ${[...STEP_KEYS].join(', ')}).`,
          `${stepPath}.${key}`,
        );
      }
    }
    if (!('run' in stepObj)) {
      return err('missing_step_run', `'${stepPath}' is missing 'run'.`, `${stepPath}.run`);
    }
    if (typeof stepObj.run !== 'string' || stepObj.run.trim().length === 0) {
      return err(
        'invalid_step_run',
        `'${stepPath}.run' must be a non-empty string.`,
        `${stepPath}.run`,
      );
    }
    let name: string;
    if ('name' in stepObj) {
      if (typeof stepObj.name !== 'string' || stepObj.name.trim().length === 0) {
        return err(
          'invalid_step_name',
          `'${stepPath}.name' must be a non-empty string.`,
          `${stepPath}.name`,
        );
      }
      name = stepObj.name;
    } else {
      name = `step ${i + 1}`;
    }
    let stepEnv: Record<string, string> | undefined;
    if ('env' in stepObj) {
      const parsed = parseEnvMap(stepObj.env, `${stepPath}.env`);
      if (!parsed.ok) return parsed;
      if (Object.keys(parsed.env).length > 0) stepEnv = parsed.env;
    }
    let stepTimeoutMinutes: number | undefined;
    if ('timeout_minutes' in stepObj) {
      const v = validateStepTimeoutMinutes(stepObj.timeout_minutes);
      if (!v.ok) {
        return err(
          'invalid_step_timeout',
          `'${stepPath}.timeout_minutes' ${v.message}.`,
          `${stepPath}.timeout_minutes`,
        );
      }
      stepTimeoutMinutes = v.value;
    }
    steps.push({
      name,
      run: stepObj.run,
      ...(stepEnv ? { env: stepEnv } : {}),
      ...(stepTimeoutMinutes !== undefined ? { timeoutMinutes: stepTimeoutMinutes } : {}),
    });
  }
  return { ok: true, steps };
}

function parseMatrixInclude(
  matrixRaw: unknown,
  jobPath: string,
): { ok: true; include: Array<Record<string, string>> } | { ok: false; error: CiConfigParseError } {
  if (matrixRaw === undefined) {
    return { ok: true, include: [{}] };
  }
  if (matrixRaw === null || typeof matrixRaw !== 'object' || Array.isArray(matrixRaw)) {
    return err(
      'invalid_matrix_shape',
      `'${jobPath}.matrix' must be a mapping.`,
      `${jobPath}.matrix`,
    );
  }
  const matrixObj = matrixRaw as Record<string, unknown>;
  if (!('include' in matrixObj)) {
    return err(
      'invalid_matrix_shape',
      `'${jobPath}.matrix' must have an 'include' list.`,
      `${jobPath}.matrix`,
    );
  }
  const includeRaw = matrixObj.include;
  if (!Array.isArray(includeRaw) || includeRaw.length === 0) {
    return err(
      'empty_matrix',
      `'${jobPath}.matrix.include' must be a non-empty list.`,
      `${jobPath}.matrix.include`,
    );
  }
  const include: Array<Record<string, string>> = [];
  for (let i = 0; i < includeRaw.length; i++) {
    const entry = includeRaw[i];
    const entryPath = `${jobPath}.matrix.include[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return err('invalid_matrix_entry', `'${entryPath}' must be a mapping.`, entryPath);
    }
    const row: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        return err(
          'invalid_matrix_entry',
          `'${entryPath}.${key}' must be a string; got ${describeValue(value)}.`,
          `${entryPath}.${key}`,
        );
      }
      row[key] = value;
    }
    include.push(row);
  }
  return { ok: true, include };
}

/**
 * Finalize's default for matrix `fail-fast` when a job omits the key.
 *
 * GitHub Actions defaults matrix fail-fast to TRUE — cancel the sibling shards
 * the instant one fails — to save runner minutes. Finalize's gate has the
 * OPPOSITE priority: the fix agent needs the COMPLETE, accurate failure set to
 * know what to repair. Cancelling siblings on first failure turns "1 real
 * failure" into "1 real failure + N collateral `context canceled` shards"
 * (which even record a misleading non-zero exit code), so the agent can't tell
 * the genuine red from the cascade noise. Finalize therefore defaults fail-fast
 * OFF: every matrix shard runs to completion and reports its true result.
 *
 * Override to restore GHA parity globally with
 * `FINALIZE_MATRIX_FAIL_FAST_DEFAULT=true` (`1`/`on`/`yes` also accepted), or
 * per-job with an explicit `fail-fast: true` in ci.yaml — an explicit value
 * always wins over this default.
 */
export function resolveDefaultMatrixFailFast(): boolean {
  const raw = process.env.FINALIZE_MATRIX_FAIL_FAST_DEFAULT?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

function parseJob(
  jobId: string,
  raw: unknown,
): { ok: true; job: CiJob } | { ok: false; error: CiConfigParseError } {
  const jobPath = `jobs.${jobId}`;
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return err('invalid_job_shape', `'${jobPath}' must be a mapping.`, jobPath);
  }
  const jobObj = raw as Record<string, unknown>;
  for (const key of Object.keys(jobObj)) {
    if (!JOB_KEYS.has(key)) {
      return err('unknown_job_key', `Unknown key in '${jobPath}': '${key}'.`, `${jobPath}.${key}`);
    }
  }
  if (!('runs-on' in jobObj)) {
    return err(
      'missing_runs_on',
      `'${jobPath}' is missing required 'runs-on'.`,
      `${jobPath}.runs-on`,
    );
  }
  if (typeof jobObj['runs-on'] !== 'string' || jobObj['runs-on'].trim().length === 0) {
    return err(
      'invalid_runs_on',
      `'${jobPath}.runs-on' must be a non-empty string.`,
      `${jobPath}.runs-on`,
    );
  }
  let failFast = resolveDefaultMatrixFailFast();
  if ('fail-fast' in jobObj) {
    if (typeof jobObj['fail-fast'] !== 'boolean') {
      return err(
        'invalid_fail_fast',
        `'${jobPath}.fail-fast' must be a boolean.`,
        `${jobPath}.fail-fast`,
      );
    }
    failFast = jobObj['fail-fast'];
  }
  let warmup = false;
  if ('warmup' in jobObj) {
    if (typeof jobObj.warmup !== 'boolean') {
      return err('invalid_warmup', `'${jobPath}.warmup' must be a boolean.`, `${jobPath}.warmup`);
    }
    warmup = jobObj.warmup;
  }
  let needs: string[] = [];
  if ('needs' in jobObj && jobObj.needs !== null && jobObj.needs !== undefined) {
    const rawNeeds = jobObj.needs;
    const list = Array.isArray(rawNeeds) ? rawNeeds : [rawNeeds];
    for (const dep of list) {
      if (typeof dep !== 'string' || dep.trim().length === 0) {
        return err(
          'invalid_needs',
          `'${jobPath}.needs' must be a job id or a list of job ids.`,
          `${jobPath}.needs`,
        );
      }
    }
    needs = [...new Set(list.map((d) => (d as string).trim()))];
  }
  let paths: string[] | undefined;
  if ('paths' in jobObj && jobObj.paths !== null && jobObj.paths !== undefined) {
    const rawPaths = jobObj.paths;
    if (!Array.isArray(rawPaths)) {
      return err(
        'invalid_paths',
        `'${jobPath}.paths' must be a list of path globs.`,
        `${jobPath}.paths`,
      );
    }
    for (const p of rawPaths) {
      if (typeof p !== 'string' || p.trim().length === 0) {
        return err(
          'invalid_paths',
          `'${jobPath}.paths' entries must be non-empty strings.`,
          `${jobPath}.paths`,
        );
      }
    }
    const cleaned = [...new Set(rawPaths.map((p) => (p as string).trim()))];
    if (cleaned.length > 0) paths = cleaned;
  }
  // Warmup jobs run one-shot setup, not tests: default them to 0 reruns so a
  // failed prepare step isn't silently re-run as if it were a flaky test. An
  // explicit `retries:` below still wins for a warmup job that opts in.
  let retries = warmup ? 0 : resolveDefaultJobRetries();
  if ('retries' in jobObj && jobObj.retries !== null && jobObj.retries !== undefined) {
    const rawRetries = jobObj.retries;
    if (
      typeof rawRetries !== 'number' ||
      !Number.isInteger(rawRetries) ||
      rawRetries < 0 ||
      rawRetries > MAX_JOB_RETRIES
    ) {
      return err(
        'invalid_retries',
        `'${jobPath}.retries' must be an integer between 0 and ${MAX_JOB_RETRIES}; got ${describeValue(
          rawRetries,
        )}.`,
        `${jobPath}.retries`,
      );
    }
    retries = rawRetries;
  }
  const cacheParsed = parseCacheEntries(jobObj.cache, `${jobPath}.cache`);
  if (!cacheParsed.ok) return cacheParsed;
  const matrixParsed = parseMatrixInclude(jobObj.matrix, jobPath);
  if (!matrixParsed.ok) return matrixParsed;
  let shardBy: string | undefined;
  if ('shard-by' in jobObj && jobObj['shard-by'] !== null && jobObj['shard-by'] !== undefined) {
    const raw = jobObj['shard-by'];
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) {
      return err(
        'invalid_shard_by',
        `'${jobPath}.shard-by' must be the name of a matrix variable.`,
        `${jobPath}.shard-by`,
      );
    }
    const missing = matrixParsed.include.findIndex((row) => !(name in row));
    if (missing >= 0) {
      return err(
        'invalid_shard_by',
        `'${jobPath}.shard-by' names '${name}', which '${jobPath}.matrix.include[${missing}]' does not set.`,
        `${jobPath}.shard-by`,
      );
    }
    shardBy = name;
  }
  let jobEnv: Record<string, string> | undefined;
  if ('env' in jobObj) {
    const parsed = parseEnvMap(jobObj.env, `${jobPath}.env`);
    if (!parsed.ok) return parsed;
    if (Object.keys(parsed.env).length > 0) jobEnv = parsed.env;
  }
  if (!('steps' in jobObj)) {
    return err('missing_steps', `'${jobPath}' is missing 'steps'.`, `${jobPath}.steps`);
  }
  const stepsParsed = parseSteps(jobObj.steps, jobPath);
  if (!stepsParsed.ok) return stepsParsed;
  return {
    ok: true,
    job: {
      runsOn: jobObj['runs-on'].trim(),
      failFast,
      warmup,
      needs,
      retries,
      ...(cacheParsed.cache.length > 0 ? { cache: cacheParsed.cache } : {}),
      matrixInclude: matrixParsed.include,
      ...(shardBy ? { shardBy } : {}),
      ...(paths ? { paths } : {}),
      ...(jobEnv ? { env: jobEnv } : {}),
      steps: stepsParsed.steps,
    },
  };
}

const CACHE_ENTRY_KEYS = new Set(['key', 'path', 'restore-keys']);

function parseStringList(raw: unknown): string[] | null {
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) return null;
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || item.trim().length === 0) return null;
    out.push(item.trim());
  }
  return [...new Set(out)];
}

/**
 * Parse a job's `cache:` list. Each entry is
 * `{ key, path: string | string[], restore-keys?: string | string[] }`.
 */
function parseCacheEntries(
  raw: unknown,
  cachePath: string,
): { ok: true; cache: CiCacheEntry[] } | { ok: false; error: CiConfigParseError } {
  if (raw === null || raw === undefined) return { ok: true, cache: [] };
  if (!Array.isArray(raw)) {
    return err('invalid_cache', `'${cachePath}' must be a list of cache entries.`, cachePath);
  }
  if (raw.length > CACHE_MAX_ENTRIES_PER_JOB) {
    return err(
      'invalid_cache',
      `'${cachePath}' has ${raw.length} entries; at most ${CACHE_MAX_ENTRIES_PER_JOB} are allowed.`,
      cachePath,
    );
  }
  const cache: CiCacheEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const at = `${cachePath}[${i}]`;
    const entry = raw[i];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return err('invalid_cache', `'${at}' must be a mapping with 'key' and 'path'.`, at);
    }
    const obj = entry as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (!CACHE_ENTRY_KEYS.has(k)) {
        return err('invalid_cache', `Unknown key in '${at}': '${k}'.`, `${at}.${k}`);
      }
    }
    if (typeof obj.key !== 'string' || obj.key.trim().length === 0) {
      return err('invalid_cache', `'${at}.key' must be a non-empty string.`, `${at}.key`);
    }
    const keyProblem = validateKeyTemplate(obj.key);
    if (keyProblem) return err('invalid_cache', `'${at}.key' ${keyProblem}`, `${at}.key`);
    const paths = parseStringList(obj.path);
    if (!paths) {
      return err(
        'invalid_cache',
        `'${at}.path' must be a path or a list of paths under /finalize-cache.`,
        `${at}.path`,
      );
    }
    if (paths.length > CACHE_MAX_PATHS) {
      return err(
        'invalid_cache',
        `'${at}.path' lists ${paths.length} paths; at most ${CACHE_MAX_PATHS} are allowed.`,
        `${at}.path`,
      );
    }
    for (const p of paths) {
      const problem = validateCachePath(p);
      if (problem)
        return err('invalid_cache', `'${at}.path' entry '${p}' ${problem}.`, `${at}.path`);
    }
    let restoreKeys: string[] = [];
    if (obj['restore-keys'] !== undefined && obj['restore-keys'] !== null) {
      const parsed = parseStringList(obj['restore-keys']);
      if (!parsed || parsed.length > CACHE_MAX_RESTORE_KEYS) {
        return err(
          'invalid_cache',
          `'${at}.restore-keys' must be 1-${CACHE_MAX_RESTORE_KEYS} non-empty key prefixes.`,
          `${at}.restore-keys`,
        );
      }
      for (const rk of parsed) {
        const problem = validateKeyTemplate(rk);
        if (problem) {
          return err(
            'invalid_cache',
            `'${at}.restore-keys' entry ${problem}`,
            `${at}.restore-keys`,
          );
        }
      }
      restoreKeys = parsed;
    }
    cache.push({ key: obj.key.trim(), paths, restoreKeys });
  }
  return { ok: true, cache };
}

/**
 * Detect a cycle in the job `needs` graph via DFS. Returns the cycle path
 * (e.g. `['a', 'b', 'a']`) for the error message, or null when acyclic.
 */
function findNeedsCycle(jobs: Record<string, CiJob>): string[] | null {
  const VISITING = 1;
  const DONE = 2;
  const state = new Map<string, number>();
  const stack: string[] = [];

  const visit = (jobId: string): string[] | null => {
    state.set(jobId, VISITING);
    stack.push(jobId);
    for (const dep of jobs[jobId]?.needs ?? []) {
      if (!(dep in jobs)) continue; // reference errors handled separately
      const s = state.get(dep);
      if (s === VISITING) {
        return [...stack.slice(stack.indexOf(dep)), dep];
      }
      if (s !== DONE) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(jobId, DONE);
    return null;
  };

  for (const jobId of Object.keys(jobs)) {
    if (state.get(jobId) !== DONE) {
      const found = visit(jobId);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Parse the `jobs:` body of an already-YAML-parsed ci.yaml root, with the
 * root fields ci-config.ts validated (`on`, `timeout_minutes`) passed in.
 */
export function parseCiConfigJobs(
  root: Record<string, unknown>,
  on: CiTrigger[],
  timeoutMinutes: number,
): CiConfigParseResult {
  for (const key of Object.keys(root)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return err('unknown_top_level_key', `Unknown top-level key in ci.yaml: '${key}'.`, key);
    }
  }
  if (!('jobs' in root)) {
    return err('missing_jobs', "ci.yaml is missing required 'jobs'.", 'jobs');
  }
  const jobsRaw = root.jobs;
  if (jobsRaw === null || typeof jobsRaw !== 'object' || Array.isArray(jobsRaw)) {
    return err('invalid_jobs_shape', "ci.yaml 'jobs' must be a mapping.", 'jobs');
  }
  const jobEntries = Object.entries(jobsRaw as Record<string, unknown>);
  if (jobEntries.length === 0) {
    return err('empty_jobs', "ci.yaml 'jobs' must declare at least one job.", 'jobs');
  }
  let topEnv: Record<string, string> | undefined;
  if ('env' in root) {
    const parsed = parseEnvMap(root.env, 'env');
    if (!parsed.ok) return parsed;
    if (Object.keys(parsed.env).length > 0) topEnv = parsed.env;
  }
  const jobs: Record<string, CiJob> = {};
  for (const [jobId, jobRaw] of jobEntries) {
    const parsed = parseJob(jobId, jobRaw);
    if (!parsed.ok) return parsed;
    jobs[jobId] = parsed.job;
  }
  // Validate `needs` references now that every job id is known, then check for
  // dependency cycles (which would deadlock the scheduler).
  for (const [jobId, job] of Object.entries(jobs)) {
    for (const dep of job.needs) {
      if (!(dep in jobs)) {
        return err(
          'unknown_needs_job',
          `'jobs.${jobId}.needs' references unknown job '${dep}'.`,
          `jobs.${jobId}.needs`,
        );
      }
      if (dep === jobId) {
        return err(
          'cyclic_needs',
          `'jobs.${jobId}.needs' cannot depend on itself.`,
          `jobs.${jobId}.needs`,
        );
      }
      // A warmup job is an implicit prerequisite of every non-warmup job, so a
      // warmup job that explicitly `needs` a non-warmup job forms a cycle.
      if (job.warmup && !jobs[dep].warmup) {
        return err(
          'cyclic_needs',
          `warmup job '${jobId}' cannot 'needs' non-warmup job '${dep}' ` +
            `(every non-warmup job already waits for warmup jobs).`,
          `jobs.${jobId}.needs`,
        );
      }
    }
  }
  const cyclePath = findNeedsCycle(jobs);
  if (cyclePath) {
    return err(
      'cyclic_needs',
      `ci.yaml 'needs' has a dependency cycle: ${cyclePath.join(' → ')}.`,
      'jobs',
    );
  }
  return {
    ok: true,
    config: {
      version: 2,
      on,
      timeoutMinutes,
      ...(topEnv ? { env: topEnv } : {}),
      jobs,
    },
  };
}

/** Build matrix key string for persistence (stable, URL-safe). */
export function matrixKeyFromRow(matrix: Record<string, string>): string {
  const group = matrix.group ?? matrix.name ?? '';
  if (group) return group.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
  return Object.entries(matrix)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')
    .slice(0, 120);
}

/** Expand all jobs × matrix shards into runnable instances. */
export function expandJobInstances(
  config: CiConfig,
  builtins: Record<string, string>,
): JobInstance[] {
  const instances: JobInstance[] = [];
  for (const [jobId, job] of Object.entries(config.jobs)) {
    const total = job.matrixInclude.length;
    for (let i = 0; i < job.matrixInclude.length; i++) {
      const matrixRow = job.matrixInclude[i];
      const matrixKey = matrixKeyFromRow(matrixRow);
      const matrixEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(matrixRow)) {
        matrixEnv[`FINALIZE_MATRIX_${k.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`] = v;
      }
      // 1-based position of this instance within its job's matrix, plus the
      // matrix size. Lets a step print a human "shard N/M" label without
      // hand-rolling off-by-one math on a runner-required 0-based index
      // (e.g. `--shard-id=$FINALIZE_MATRIX_GROUP`, but "shard
      // ${FINALIZE_MATRIX_ORDINAL}/${FINALIZE_MATRIX_TOTAL}" for humans).
      // An explicit matrix key named `ordinal`/`total` wins over the computed
      // value, so a project can still author its own numbering.
      const ordinalEnv: Record<string, string> = {
        FINALIZE_MATRIX_ORDINAL: String(i + 1),
        FINALIZE_MATRIX_TOTAL: String(total),
      };
      const env: Record<string, string> = {
        ...builtins,
        ...(config.env ?? {}),
        ...(job.env ?? {}),
        ...ordinalEnv,
        ...matrixEnv,
        FINALIZE_JOB_KEY: jobId,
        FINALIZE_MATRIX_KEY: matrixKey,
      };
      instances.push({
        jobId,
        matrixKey,
        matrix: matrixRow,
        runsOn: job.runsOn,
        failFast: job.failFast,
        warmup: job.warmup,
        ...(job.shardBy ? { shardGroup: matrixRow[job.shardBy] } : {}),
        needs: job.needs,
        retries: job.retries,
        ...(job.cache ? { cache: job.cache } : {}),
        steps: job.steps,
        env,
      });
    }
  }
  return instances;
}

/** Substitute ${VAR} and $VAR in shell strings from env map. */
export function substituteEnvString(template: string, env: Record<string, string>): string {
  return template.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced, bare) => {
      const key = braced ?? bare;
      if (key in env) return env[key];
      return match;
    },
  );
}

/** Matches a still-unresolved `${VAR}` placeholder left by substituteEnvString. */
const UNRESOLVED_PLACEHOLDER_RE = /\$\{[^}]+\}/;

export function applyEnvToStep(step: CiStep, env: Record<string, string>): CiStep {
  const stepEnv = step.env ?? {};
  const merged = { ...env };
  const resolvedStepEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(stepEnv)) {
    const resolved = substituteEnvString(v, merged);
    merged[k] = resolved;
    // Only export values that fully resolved. A leftover `${VAR}` means the
    // referenced var wasn't in scope here (e.g. a project secret injected only
    // into the runner container's env, not the substitution map). Exporting the
    // literal would clobber the real value the container already carries — so
    // drop it and let the container env win, matching pre-export behavior.
    if (!UNRESOLVED_PLACEHOLDER_RE.test(resolved)) {
      resolvedStepEnv[k] = resolved;
    }
  }
  return {
    name: substituteEnvString(step.name, merged),
    run: substituteEnvString(step.run, merged),
    ...(Object.keys(resolvedStepEnv).length > 0 ? { env: resolvedStepEnv } : {}),
  };
}

/**
 * Env every job step sees. FINALIZE_BASE_SHA is the merge base of HEAD and the
 * base branch, so a step can diff exactly this change even on a runner whose
 * checkout has no remote-tracking refs (a fleet runner clones a bundle of
 * HEAD). Always set, to the literal "unresolved" when the orchestrator could
 * not resolve the base, so a step can tell that apart from a Hub that never
 * sets it.
 */
export function buildFinalizeBuiltinEnv(opts: {
  branch: string;
  headSha: string;
  baseSha?: string | null;
}): Record<string, string> {
  return {
    FINALIZE_BRANCH: opts.branch,
    FINALIZE_HEAD_SHA: opts.headSha,
    GIT_BRANCH: opts.branch,
    GIT_COMMIT_SHA: opts.headSha,
    FINALIZE_BASE_SHA: opts.baseSha || 'unresolved',
  };
}

export {
  FINALIZE_TIMEOUT_DEFAULT_MINUTES,
  FINALIZE_TIMEOUT_MAX_MINUTES,
  FINALIZE_TIMEOUT_MIN_MINUTES,
};
