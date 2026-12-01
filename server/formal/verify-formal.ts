/**
 * `npm run verify:formal`: model-check every TLA+ model under `formal/`.
 *
 * Layout (one directory per model):
 *   formal/<model>/<Spec>.tla
 *   formal/<model>/<Spec>.cfg                       must pass
 *   formal/<model>/<Spec>.<variant>.cfg             must pass
 *   formal/<model>/<Spec>.<variant>.expect-fail.cfg must produce a violation
 *   formal/<model>/covers.json                      optional drift manifest
 *
 * A config pairs with the spec named by its first dot-separated segment. An
 * expect-fail config is a mutation check: it passes only when TLC reports a
 * real counterexample. A parse or TLC error, or a false ASSUME, never satisfies it, so a broken
 * mutation can't pass vacuously. Add `\* expect-violation: <Name>` to the
 * config to also require which invariant/property (or `deadlock`) trips.
 *
 * Exit codes: 0 all runs as expected; 1 a violation, an expect-fail config
 * that passed, a TLC error, or a malformed model directory; 2 setup failure
 * (no Java, jar download or checksum failure, bad flags).
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { ensureTla2Tools, TLA2TOOLS_PIN } from './tla2tools.js';
import { formatTrace, hasCounterexample, parseTlcOutput, type TlcResult } from './tlc-output.js';

export interface CoversManifest {
  /** Repo-relative paths (or globs) of the code this model describes. */
  files: string[];
  /** Commit the model was last checked against the covered files. */
  lastVerifiedCommit?: string;
}

export interface ModelRun {
  model: string;
  dir: string;
  specFile: string;
  configFile: string;
  expectFail: boolean;
  expectedViolation?: string;
}

export interface FormalModel {
  name: string;
  dir: string;
  runs: ModelRun[];
  covers?: CoversManifest;
}

export interface Discovery {
  models: FormalModel[];
  problems: string[];
}

const EXPECT_FAIL_SUFFIX = '.expect-fail.cfg';
const EXPECT_VIOLATION_RE = /^\s*\\\*\s*expect-violation:\s*(\S+)/m;

export function parseExpectedViolation(cfgText: string): string | undefined {
  return EXPECT_VIOLATION_RE.exec(cfgText)?.[1];
}

export function parseCoversManifest(raw: string, source: string): CoversManifest {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${source}: invalid JSON (${(err as Error).message})`);
  }
  const obj = data as Record<string, unknown> | null;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`${source}: expected an object with a "files" array`);
  }
  const files = obj.files;
  if (!Array.isArray(files) || files.some((f) => typeof f !== 'string' || f === '')) {
    throw new Error(`${source}: "files" must be an array of non-empty strings`);
  }
  const commit = obj.lastVerifiedCommit;
  if (commit !== undefined && typeof commit !== 'string') {
    throw new Error(`${source}: "lastVerifiedCommit" must be a string`);
  }
  return { files: files as string[], ...(commit ? { lastVerifiedCommit: commit } : {}) };
}

/** Find every model directory under `formalRoot` and the TLC runs it declares. */
export function discoverModels(formalRoot: string): Discovery {
  const models: FormalModel[] = [];
  const problems: string[] = [];
  if (!existsSync(formalRoot)) return { models, problems: [`${formalRoot} does not exist`] };

  const entries = readdirSync(formalRoot).filter(
    (e) => !e.startsWith('.') && statSync(join(formalRoot, e)).isDirectory(),
  );
  for (const name of entries.sort()) {
    const dir = join(formalRoot, name);
    const files = readdirSync(dir);
    const configs = files.filter((f) => f.endsWith('.cfg')).sort();
    if (configs.length === 0) {
      problems.push(`formal/${name}: no .cfg files, so nothing would be checked`);
      continue;
    }
    const runs: ModelRun[] = [];
    for (const cfg of configs) {
      const spec = `${cfg.split('.')[0]}.tla`;
      if (!files.includes(spec)) {
        problems.push(`formal/${name}/${cfg}: no matching spec ${spec}`);
        continue;
      }
      const expectFail = cfg.endsWith(EXPECT_FAIL_SUFFIX);
      const expectedViolation = parseExpectedViolation(readFileSync(join(dir, cfg), 'utf8'));
      runs.push({
        model: name,
        dir,
        specFile: spec,
        configFile: cfg,
        expectFail,
        ...(expectedViolation ? { expectedViolation } : {}),
      });
    }
    let covers: CoversManifest | undefined;
    if (files.includes('covers.json')) {
      try {
        covers = parseCoversManifest(
          readFileSync(join(dir, 'covers.json'), 'utf8'),
          `formal/${name}/covers.json`,
        );
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    // Configs that must pass run before the mutation checks.
    runs.sort((a, b) => Number(a.expectFail) - Number(b.expectFail));
    models.push({ name, dir, runs, ...(covers ? { covers } : {}) });
  }
  return { models, problems };
}

export interface RunVerdict {
  ok: boolean;
  /** One line describing the outcome against the expectation. */
  message: string;
}

/** Judge a TLC result against what the config expects. */
export function evaluateRun(
  run: Pick<ModelRun, 'expectFail' | 'expectedViolation'>,
  result: TlcResult,
): RunVerdict {
  const what = result.violated ? `${result.kind} ${result.violated}` : result.kind;
  if (result.kind === 'error') {
    return { ok: false, message: `TLC error: ${result.summary}` };
  }
  if (!run.expectFail) {
    return result.kind === 'pass'
      ? { ok: true, message: 'no violations' }
      : { ok: false, message: `violation (${what}): ${result.summary}` };
  }
  if (result.kind === 'pass') {
    return {
      ok: false,
      message:
        'expected a violation but TLC found none; this mutation check no longer catches anything',
    };
  }
  if (!hasCounterexample(result.kind)) {
    // A false ASSUME stops TLC before it computes any state, so no behavior
    // of the mutated spec was explored.
    return {
      ok: false,
      message: `an ASSUME failed before any state was explored, so the mutation was never checked: ${result.summary}`,
    };
  }
  if (run.expectedViolation) {
    const got = result.violated ?? result.kind;
    if (got !== run.expectedViolation) {
      return {
        ok: false,
        message: `expected ${run.expectedViolation} to be violated, got ${what}: ${result.summary}`,
      };
    }
  }
  return { ok: true, message: `violation found as expected (${what})` };
}

/**
 * How a config is run. A `full` run gets every CPU in the budget as TLC
 * workers and the parallel collector, which pays off on large state spaces.
 * A `light` run is an expect-fail mutation check: TLC stops at the first
 * counterexample, so most of its time is JVM startup and parsing. It gets one
 * worker, the serial collector and only the C1 JIT (about half the CPU time
 * of a short run), and light runs share the budget.
 */
export type RunProfile = 'full' | 'light';

export function runProfile(run: Pick<ModelRun, 'expectFail'>): RunProfile {
  return run.expectFail ? 'light' : 'full';
}

export function buildTlcArgs(
  jar: string,
  run: ModelRun,
  metadir: string,
  workers: string,
  profile: RunProfile = 'full',
): string[] {
  const jvm =
    profile === 'light' ? ['-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1'] : ['-XX:+UseParallelGC'];
  return [
    ...jvm,
    '-cp',
    jar,
    'tlc2.TLC',
    '-tool',
    '-workers',
    profile === 'light' ? '1' : workers,
    '-metadir',
    metadir,
    '-config',
    run.configFile,
    run.specFile,
  ];
}

/**
 * CPUs allowed by a cgroup v2 `cpu.max` file (`"<quota> <period>"` or
 * `"max <period>"`), rounded up. Null when there is no quota. Docker's
 * `--cpus` sets this without changing the CPU count Node reports.
 */
export function parseCgroupCpuMax(text: string): number | null {
  const [quota, period] = text.trim().split(/\s+/);
  if (!quota || quota === 'max') return null;
  const q = Number(quota);
  const p = Number(period ?? 100000);
  if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p <= 0) return null;
  return Math.max(1, Math.ceil(q / p));
}

/**
 * CPUs the suite may use at once. `FORMAL_TLC_WORKERS` wins when it is a
 * positive integer; otherwise the visible CPU count, capped by a cgroup quota.
 */
export function resolveCpuBudget(
  env: NodeJS.ProcessEnv,
  visibleCpus: number,
  cgroupCpuMax: string | null,
): number {
  const fromEnv = Number(env.FORMAL_TLC_WORKERS);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  const quota = cgroupCpuMax === null ? null : parseCgroupCpuMax(cgroupCpuMax);
  return Math.max(1, Math.min(visibleCpus, quota ?? visibleCpus));
}

function readCgroupCpuMax(): string | null {
  try {
    return readFileSync('/sys/fs/cgroup/cpu.max', 'utf8');
  } catch {
    return null;
  }
}

/**
 * Run `tasks` with at most `budget` CPUs in use. A task's cost is the CPUs it
 * occupies; it starts, in list order, once that many are free (a cost above
 * the budget waits for every other task to finish). Each result is handed to
 * `onDone` in list order, so output reads the same whatever finishes first.
 */
export async function runScheduled<T>(
  tasks: Array<{ cost: number; start: () => Promise<T> }>,
  budget: number,
  onDone: (result: T, index: number) => void,
): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  const finished: boolean[] = new Array(tasks.length).fill(false);
  let nextToStart = 0;
  let nextToReport = 0;
  let inUse = 0;
  let running = 0;

  return new Promise((resolve, reject) => {
    const report = () => {
      while (nextToReport < tasks.length && finished[nextToReport]) {
        onDone(results[nextToReport], nextToReport);
        nextToReport++;
      }
      if (nextToReport === tasks.length) resolve(results);
    };
    const pump = () => {
      while (nextToStart < tasks.length) {
        const cost = Math.min(Math.max(1, tasks[nextToStart].cost), budget);
        if (running > 0 && inUse + cost > budget) return;
        const i = nextToStart++;
        inUse += cost;
        running++;
        tasks[i].start().then((r) => {
          results[i] = r;
          finished[i] = true;
          inUse -= cost;
          running--;
          report();
          pump();
        }, reject);
      }
    };
    if (tasks.length === 0) resolve(results);
    else pump();
  });
}

export interface JavaInfo {
  bin: string;
  major: number | null;
}

export function javaBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env.JAVA_HOME ? join(env.JAVA_HOME, 'bin', 'java') : 'java';
}

/** `java -version` prints e.g. `openjdk version "21.0.13.1" ...` or `"1.8.0_402"`. */
export function parseJavaMajor(versionOutput: string): number | null {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(versionOutput);
  if (!m) return null;
  const first = Number(m[1]);
  return first === 1 && m[2] ? Number(m[2]) : first;
}

/** Returns null when no Java runtime can be started. */
export function detectJava(env: NodeJS.ProcessEnv = process.env): JavaInfo | null {
  const bin = javaBinary(env);
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8' });
  if (res.error || res.status !== 0) return null;
  return { bin, major: parseJavaMajor(`${res.stderr ?? ''}${res.stdout ?? ''}`) };
}

export const JAVA_MISSING_MESSAGE = [
  'verify:formal needs a Java runtime (11 or newer) to run the TLC model checker, and none was found.',
  'Install a headless JRE, or point JAVA_HOME at one:',
  '  Ubuntu/Debian: sudo apt-get install openjdk-21-jre-headless',
  '  macOS:         brew install openjdk@21   (or the Temurin 21 JRE from adoptium.net)',
  '  Any OS:        download a Temurin 21 JRE from https://adoptium.net and set JAVA_HOME to it',
  'The Finalize runner image already ships one. See formal/README.md.',
].join('\n');

export interface TlcProcessResult {
  output: string;
  exitCode: number | null;
}

export function runTlcProcess(
  java: string,
  args: string[],
  cwd: string,
): Promise<TlcProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(java, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', reject);
    child.on('close', (code: number | null) => resolve({ output, exitCode: code }));
  });
}

export interface VerifyOptions {
  repoRoot: string;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Injectable for tests; defaults to the real download. */
  ensureJar?: (repoRoot: string, log: (line: string) => void) => Promise<string>;
}

interface ParsedArgs {
  models: string[];
  list: boolean;
}

export function parseVerifyArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { models: [], list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--model') {
      const v = argv[++i];
      if (!v) throw new Error('--model needs a model directory name');
      out.models.push(v);
    } else if (a.startsWith('--model=')) out.models.push(a.slice('--model='.length));
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

export async function verifyFormal(opts: VerifyOptions): Promise<number> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const env = opts.env ?? process.env;
  let args: ParsedArgs;
  try {
    args = parseVerifyArgs(opts.argv ?? []);
  } catch (err) {
    log((err as Error).message);
    return 2;
  }

  const formalRoot = join(opts.repoRoot, 'formal');
  const { models: all, problems } = discoverModels(formalRoot);
  const unknown = args.models.filter((m) => !all.some((x) => x.name === m));
  if (unknown.length > 0) {
    log(`No model directory named ${unknown.join(', ')} under formal/`);
    return 2;
  }
  const models = args.models.length > 0 ? all.filter((m) => args.models.includes(m.name)) : all;
  const runs = models.flatMap((m) => m.runs);

  if (args.list) {
    for (const r of runs) log(`${r.model}/${r.configFile}${r.expectFail ? ' (expect-fail)' : ''}`);
    for (const p of problems) log(`problem: ${p}`);
    return problems.length > 0 ? 1 : 0;
  }
  if (runs.length === 0) {
    for (const p of problems) log(`FAIL ${p}`);
    log('No TLC runs found under formal/.');
    return 1;
  }

  const java = detectJava(env);
  if (!java) {
    log(JAVA_MISSING_MESSAGE);
    return 2;
  }
  if (java.major !== null && java.major < TLA2TOOLS_PIN.minJavaMajor) {
    log(
      `TLC v${TLA2TOOLS_PIN.version} needs Java ${TLA2TOOLS_PIN.minJavaMajor}+, but ${java.bin} is Java ${java.major}.`,
    );
    log(JAVA_MISSING_MESSAGE);
    return 2;
  }

  let jar: string;
  try {
    jar = await (opts.ensureJar ?? ((root, l) => ensureTla2Tools({ repoRoot: root, log: l })))(
      opts.repoRoot,
      log,
    );
  } catch (err) {
    log((err as Error).message);
    return 2;
  }

  const budget = resolveCpuBudget(env, availableParallelism(), readCgroupCpuMax());
  let failed = 0;
  for (const p of problems) {
    log(`FAIL ${p}`);
    failed++;
  }
  // Full runs first, so the light ones pack together at the end.
  const ordered = [
    ...runs.filter((r) => runProfile(r) === 'full'),
    ...runs.filter((r) => runProfile(r) === 'light'),
  ];
  const tasks = ordered.map((run) => {
    const profile = runProfile(run);
    return {
      cost: profile === 'full' ? budget : 1,
      start: async () => {
        const startedAt = Date.now();
        const metadir = mkdtempSync(join(tmpdir(), 'tlc-states-'));
        let result: TlcResult;
        try {
          const proc = await runTlcProcess(
            java.bin,
            buildTlcArgs(jar, run, metadir, String(budget), profile),
            run.dir,
          );
          result = parseTlcOutput(proc.output, proc.exitCode);
        } catch (err) {
          result = {
            kind: 'error',
            summary: `could not start TLC: ${(err as Error).message}`,
            trace: [],
            unparsedTrace: [],
            errors: [],
            exitCode: null,
          };
        } finally {
          rmSync(metadir, { recursive: true, force: true });
        }
        return { run, result, seconds: (Date.now() - startedAt) / 1000 };
      },
    };
  });
  const startedAt = Date.now();
  await runScheduled(tasks, budget, ({ run, result, seconds }) => {
    const label = `${run.model}/${run.configFile}`;
    const verdict = evaluateRun(run, result);
    log(`${verdict.ok ? 'PASS' : 'FAIL'} ${label}: ${verdict.message} (${seconds.toFixed(1)}s)`);
    if (!verdict.ok) {
      failed++;
      if (result.trace.length > 0 || result.unparsedTrace.length > 0) {
        const heading = result.kind === 'error' ? 'Trace up to the TLC error' : 'Counterexample';
        log(`${heading} (${relative(opts.repoRoot, join(run.dir, run.specFile))}):`);
        log(formatTrace(result.trace, result.ending, result.unparsedTrace));
      }
      for (const e of result.errors) log(e.replace(/^/gm, '  '));
    }
  });
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

  const total = runs.length + problems.length;
  log(
    failed === 0
      ? `verify:formal: ${runs.length} run(s) across ${models.length} model(s) behaved as expected in ${elapsed}s on ${budget} CPU(s) (TLC v${TLA2TOOLS_PIN.version}).`
      : `verify:formal: ${failed} of ${total} check(s) failed (${elapsed}s on ${budget} CPU(s)).`,
  );
  return failed === 0 ? 0 : 1;
}
