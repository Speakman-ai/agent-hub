// Shared logic for the formal-verification scripts: the pinned TLC jar, the
// TLC `-tool` output parser, the counterexample printer, model discovery,
// expect-fail judging, and change-based model selection.
//
// Dependency-free Node (18+) so a repo can vendor this directory as-is. Every
// function except the fetch and the git helpers is pure.

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// ---------------------------------------------------------------------------
// Pinned TLC jar

// v1.7.4 is the newest non-prerelease tlaplus build; `rolling` and v1.8.0 are
// prereleases whose assets can be replaced under the same URL.
export const TLA2TOOLS_PIN = Object.freeze({
  version: '1.7.4',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
  sha256: '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88',
  minJavaMajor: 11,
});

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `<root>/.cache/formal/tla2tools-<version>.jar`, or under FORMAL_CACHE_DIR. Always absolute. */
export function cachedJarPath(root, env = process.env, pin = TLA2TOOLS_PIN) {
  const dir = env.FORMAL_CACHE_DIR
    ? resolve(env.FORMAL_CACHE_DIR)
    : join(resolve(root), '.cache', 'formal');
  return join(dir, `tla2tools-${pin.version}.jar`);
}

export class SetupError extends Error {}

/**
 * Path of a verified tla2tools.jar, downloading it on a cache miss. A cached
 * file that no longer matches the pin is fetched again; a download that does
 * not match is refused and never cached. FORMAL_TLA2TOOLS_URL may point at a
 * mirror, but the sha256 is always the pinned one. FORMAL_TLA2TOOLS_JAR uses a
 * jar you supply, unchecked.
 */
export async function ensureTla2Tools({
  root,
  env = process.env,
  fetchImpl = globalThis.fetch,
  log = () => {},
}) {
  if (env.FORMAL_TLA2TOOLS_JAR) {
    const jar = resolve(env.FORMAL_TLA2TOOLS_JAR);
    if (!existsSync(jar))
      throw new SetupError(`FORMAL_TLA2TOOLS_JAR points at ${jar}, which does not exist`);
    return jar;
  }
  const pin = TLA2TOOLS_PIN;
  const target = cachedJarPath(root, env, pin);
  if (existsSync(target)) {
    if (sha256Hex(readFileSync(target)) === pin.sha256) return target;
    log(`Cached ${target} does not match the pinned sha256; downloading again.`);
  }
  const url = env.FORMAL_TLA2TOOLS_URL || pin.url;
  log(`Downloading tla2tools.jar v${pin.version} from ${url}`);
  let res;
  try {
    res = await fetchImpl(url);
  } catch (err) {
    throw new SetupError(`Downloading ${url} failed: ${err.message}`);
  }
  if (!res.ok) throw new SetupError(`Downloading ${url} failed with HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== pin.sha256) {
    throw new SetupError(
      `tla2tools.jar checksum mismatch for ${url}\n` +
        `  expected sha256 ${pin.sha256}\n` +
        `  actual   sha256 ${actual}\n` +
        'Refusing to use it. Bump TLA2TOOLS_PIN in formal-lib.mjs only on purpose.',
    );
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, target);
  log(`Cached verified jar at ${target}`);
  return target;
}

// ---------------------------------------------------------------------------
// TLC output (`-tool` mode). Message codes come from tlc2.output.EC; reading
// codes is more stable than matching English, which changes between releases.

export const TLC_MESSAGE = Object.freeze({
  INVARIANT_VIOLATED_INITIAL: 2107,
  ASSUMPTION_FALSE: 2104,
  ACTION_PROPERTY_VIOLATED: 2112,
  INVARIANT_VIOLATED: 2110,
  DEADLOCK: 2114,
  TEMPORAL_PROPERTY_VIOLATED: 2116,
  SUCCESS: 2193,
  BEHAVIOR_HEADER: 2121,
  COUNTEREXAMPLE_HEADER: 2264,
});

const EXIT_SUCCESS = 0;
const EXIT_SPEC_PARSE = 150;
const EXIT_CONFIG_PARSE = 151;

const VIOLATION_KINDS = new Map([
  [TLC_MESSAGE.INVARIANT_VIOLATED, 'invariant'],
  [TLC_MESSAGE.INVARIANT_VIOLATED_INITIAL, 'invariant'],
  [TLC_MESSAGE.ACTION_PROPERTY_VIOLATED, 'action-property'],
  [TLC_MESSAGE.DEADLOCK, 'deadlock'],
  [TLC_MESSAGE.TEMPORAL_PROPERTY_VIOLATED, 'temporal-property'],
  [TLC_MESSAGE.ASSUMPTION_FALSE, 'assumption'],
]);
const TRACE_HEADERS = new Set([TLC_MESSAGE.BEHAVIOR_HEADER, TLC_MESSAGE.COUNTEREXAMPLE_HEADER]);
const SEVERITY_ERROR = 1;
const SEVERITY_TLC_BUG = 2;
const SEVERITY_STATE = 4;

/** Kinds where TLC explored behaviors and found a bad one. A false ASSUME explores none. */
export function hasCounterexample(kind) {
  return (
    kind === 'invariant' ||
    kind === 'action-property' ||
    kind === 'deadlock' ||
    kind === 'temporal-property'
  );
}

const MSG_RE = /@!@!@STARTMSG (\d+):(\d+) @!@!@\r?\n([\s\S]*?)@!@!@ENDMSG \1 @!@!@/g;
const MARKER_LINE_RE = /^@!@!@(?:STARTMSG \d+:\d+|ENDMSG \d+) @!@!@\r?$/gm;

/** Messages in order; a nested message follows its parent. */
export function parseTlcMessages(output) {
  const messages = [];
  for (const m of output.matchAll(MSG_RE)) {
    const raw = m[3];
    messages.push({
      code: Number(m[1]),
      severity: Number(m[2]),
      body: raw
        .replace(MARKER_LINE_RE, '')
        .replace(/\n{2,}/g, '\n')
        .trimEnd(),
    });
    if (raw.includes('@!@!@STARTMSG')) messages.push(...parseTlcMessages(raw));
  }
  return messages;
}

/** Text outside any marker; SANY parse errors land here. */
export function untaggedOutput(output) {
  return output
    .replace(MSG_RE, '')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .join('\n');
}

const STEP_HEADER_RE = /^(\d+): <(.+?)>\s*$/;
const ACTION_RE = /^(\S+) (line \d+, col \d+ to line \d+, col \d+ of module \S+)$/;

function splitAction(raw) {
  const m = ACTION_RE.exec(raw);
  return m ? { action: m[1], location: m[2] } : { action: raw };
}

function parseAssignment(text) {
  const idx = text.indexOf(' = ');
  if (idx === -1) return { name: text.trim(), value: '' };
  return { name: text.slice(0, idx).trim(), value: text.slice(idx + 3).trim() };
}

/** `/\ name = value` lines (or one bare `name = value`); values may span lines. */
export function parseVariableBlock(lines) {
  const chunks = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    if (line.startsWith('/\\ ')) chunks.push(line.slice(3));
    else if (chunks.length === 0) chunks.push(line.trim());
    else chunks[chunks.length - 1] += `\n${line}`;
  }
  return chunks.map(parseAssignment);
}

export function parseStateMessage(body) {
  const lines = body.split(/\r?\n/);
  const header = STEP_HEADER_RE.exec(lines[0] ?? '');
  if (!header) return null;
  const { action, location } = splitAction(header[2]);
  const step = { step: Number(header[1]), action };
  if (location) step.location = location;
  step.variables = parseVariableBlock(lines.slice(1));
  return step;
}

function embeddedInitialState(body) {
  const variables = parseVariableBlock(body.split(/\r?\n/).slice(1)).filter((v) => v.value !== '');
  return variables.length === 0 ? null : { step: 1, action: 'Initial predicate', variables };
}

export function parseTraceEnding(body) {
  const text = body.trim();
  const loop = /^(\d+): Back to state: <(.+?)>/.exec(text);
  if (loop)
    return { kind: 'loop', backToStep: Number(loop[1]), action: splitAction(loop[2]).action };
  const stutter = /^(\d+): Stuttering\b/.exec(text);
  if (stutter) return { kind: 'stuttering', step: Number(stutter[1]) };
  return null;
}

function parseCounterexample(messages) {
  const cx = { steps: [], ending: undefined, unparsed: [] };
  for (const msg of messages) {
    if (msg.severity !== SEVERITY_STATE) continue;
    const step = parseStateMessage(msg.body);
    if (step) {
      cx.steps.push(step);
      continue;
    }
    const ending = parseTraceEnding(msg.body);
    if (ending) cx.ending = ending;
    else cx.unparsed.push(msg.body.trim());
  }
  return cx;
}

const firstLine = (text) => text.split(/\r?\n/)[0]?.trim() ?? '';

/**
 * Classify a TLC run from its output and exit code. Evidence only:
 *  - a violation needs TLC's violation message, a non-zero exit, and no other
 *    error (an evaluation failure prints a partial trace that proves nothing);
 *  - a pass needs TLC's success message, exit 0, and no error;
 *  - anything else is an error, which never satisfies any check.
 *
 * Result: { kind, violated?, summary, trace, ending?, unparsedTrace, errors, exitCode }
 * kind: pass | invariant | action-property | deadlock | temporal-property | assumption | error
 */
export function parseTlcOutput(output, exitCode) {
  const messages = parseTlcMessages(output);
  const cx = parseCounterexample(messages);
  const base = {
    trace: cx.steps,
    ...(cx.ending ? { ending: cx.ending } : {}),
    unparsedTrace: cx.unparsed,
    errors: [],
    exitCode,
  };

  const isError = (m) => m.severity === SEVERITY_ERROR || m.severity === SEVERITY_TLC_BUG;
  const violations = messages.filter((m) => VIOLATION_KINDS.has(m.code));
  const otherErrors = messages.filter(
    (m) => isError(m) && !VIOLATION_KINDS.has(m.code) && !TRACE_HEADERS.has(m.code),
  );
  const untagged = untaggedOutput(output)
    .split('\n')
    .filter((l) => !/^(Parsing file|Semantic processing of module)/.test(l))
    .join('\n');
  const error = (summary, extra = otherErrors) => {
    const details = extra.map((m) => m.body.trim()).filter((b) => b !== summary);
    return { ...base, kind: 'error', summary, errors: untagged ? [...details, untagged] : details };
  };

  if (otherErrors.length > 0)
    return error(firstLine(otherErrors[0].body), [...otherErrors, ...violations]);

  const found = violations[0];
  if (found) {
    if (exitCode === EXIT_SUCCESS || exitCode === null) {
      return error(`TLC reported "${firstLine(found.body)}" but exited with code ${exitCode}.`);
    }
    const kind = VIOLATION_KINDS.get(found.code);
    const violated =
      /Invariant (\S+) is violated/.exec(found.body)?.[1] ??
      /Action property (\S+) is violated/.exec(found.body)?.[1];
    const embedded = cx.steps.length === 0 ? embeddedInitialState(found.body) : null;
    return {
      ...base,
      ...(embedded ? { trace: [embedded] } : {}),
      kind,
      ...(violated ? { violated } : {}),
      summary: firstLine(found.body),
    };
  }

  const success = messages.find((m) => m.code === TLC_MESSAGE.SUCCESS);
  if (success && exitCode === EXIT_SUCCESS)
    return { ...base, kind: 'pass', summary: firstLine(success.body) };
  if (exitCode === EXIT_SPEC_PARSE || exitCode === EXIT_CONFIG_PARSE)
    return error('TLC could not parse the spec or config.');
  return error(
    success
      ? `TLC reported success but exited with code ${exitCode}.`
      : `TLC exited with code ${exitCode} without reporting a result.`,
  );
}

/**
 * The counterexample, one block per step: the action, then only the variables
 * that changed (all of them at step 1). The exact layout is documented in
 * references/trace-format.md; keep the two in step.
 */
export function formatTrace(trace, ending, unparsed = []) {
  const out = [];
  let prev = new Map();
  for (const step of trace) {
    out.push(`  Step ${step.step}: ${step.action}`);
    const changed = step.variables.filter((v) => prev.get(v.name) !== v.value);
    if (changed.length === 0) out.push('    (no variables changed)');
    for (const v of changed) {
      const value = v.value.replace(/\n/g, '\n      ');
      out.push(
        step.step === 1 || !prev.has(v.name)
          ? `    ${v.name} = ${value}`
          : `    ${v.name}: ${prev.get(v.name)} -> ${value}`,
      );
    }
    prev = new Map(step.variables.map((v) => [v.name, v.value]));
  }
  if (ending?.kind === 'loop')
    out.push(`  Loops back to step ${ending.backToStep} (${ending.action}) forever`);
  else if (ending?.kind === 'stuttering')
    out.push(`  Step ${ending.step}: stutters forever (no further action is taken)`);
  for (const text of unparsed) out.push(text.replace(/^/gm, '  '));
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Model discovery and judging

const EXPECT_FAIL_SUFFIX = '.expect-fail.cfg';
const EXPECT_VIOLATION_RE = /^\s*\\\*\s*expect-violation:\s*(\S+)/m;

export function parseExpectedViolation(cfgText) {
  return EXPECT_VIOLATION_RE.exec(cfgText)?.[1];
}

// ---------------------------------------------------------------------------
// The one-line report Finalize renders (references/trace-format.md)

export const REPORT_MARKER = '::formal-verify-report::';

const RULE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Plain-words sentence for a rule, from a `\* <Name>: <sentence>` comment in
 * the spec. Following `\*` lines continue it until a blank comment line or a
 * line that is not a `\*` comment.
 */
export function parseRuleDescription(specText, name) {
  if (!RULE_NAME_RE.test(name)) return undefined;
  const lines = specText.split(/\r?\n/);
  const start = new RegExp(`^\\s*\\\\\\*\\s*${name}:\\s*(\\S.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = start.exec(lines[i]);
    if (!m) continue;
    const parts = [m[1].trim()];
    for (let j = i + 1; j < lines.length; j++) {
      const cont = /^\s*\\\*\s*(.*)$/.exec(lines[j]);
      if (!cont || cont[1].trim() === '') break;
      parts.push(cont[1].trim());
    }
    return parts.join(' ');
  }
  return undefined;
}

/** Descriptions for the rules a run names, or undefined when the spec has none. */
export function ruleDescriptions(specText, names) {
  const out = {};
  for (const name of names) {
    if (!name || out[name]) continue;
    const d = parseRuleDescription(specText, name);
    if (d) out[name] = d;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseCoversManifest(raw, source) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${source}: invalid JSON (${err.message})`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${source}: expected an object with a "files" array`);
  }
  const { files, lastVerifiedCommit } = data;
  if (!Array.isArray(files) || files.some((f) => typeof f !== 'string' || f === '')) {
    throw new Error(`${source}: "files" must be an array of non-empty strings`);
  }
  if (lastVerifiedCommit !== undefined && typeof lastVerifiedCommit !== 'string') {
    throw new Error(`${source}: "lastVerifiedCommit" must be a string`);
  }
  return { files, ...(lastVerifiedCommit ? { lastVerifiedCommit } : {}) };
}

/**
 * Every `formal/<model>/` directory and the TLC runs it declares. A config
 * pairs with the spec named by its first dot-separated segment. Must-pass
 * configs sort before expect-fail ones.
 */
export function discoverModels(formalRoot) {
  const models = [];
  const problems = [];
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
    const runs = [];
    for (const cfg of configs) {
      const spec = `${cfg.split('.')[0]}.tla`;
      if (!files.includes(spec)) {
        problems.push(`formal/${name}/${cfg}: no matching spec ${spec}`);
        continue;
      }
      const expectedViolation = parseExpectedViolation(readFileSync(join(dir, cfg), 'utf8'));
      runs.push({
        model: name,
        dir,
        specFile: spec,
        configFile: cfg,
        expectFail: cfg.endsWith(EXPECT_FAIL_SUFFIX),
        ...(expectedViolation ? { expectedViolation } : {}),
      });
    }
    if (runs.length > 0 && !runs.some((r) => !r.expectFail)) {
      // Mutations alone only show broken variants fail; nothing checks the real one.
      problems.push(
        `formal/${name}: only *.expect-fail.cfg configs, so nothing checks that the model itself holds`,
      );
    }
    if (runs.length > 0 && !runs.some((r) => r.expectFail)) {
      problems.push(
        `formal/${name}: no *.expect-fail.cfg, so nothing shows its invariants can fail`,
      );
    }
    let covers;
    if (files.includes('covers.json')) {
      try {
        covers = parseCoversManifest(
          readFileSync(join(dir, 'covers.json'), 'utf8'),
          `formal/${name}/covers.json`,
        );
      } catch (err) {
        problems.push(err.message);
      }
    }
    runs.sort((a, b) => Number(a.expectFail) - Number(b.expectFail));
    models.push({ name, dir, runs, ...(covers ? { covers } : {}) });
  }
  return { models, problems };
}

/** { ok, message }: a TLC result judged against what its config expects. */
export function evaluateRun(run, result) {
  const what = result.violated ? `${result.kind} ${result.violated}` : result.kind;
  if (result.kind === 'error') return { ok: false, message: `TLC error: ${result.summary}` };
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

// ---------------------------------------------------------------------------
// Scheduling. A must-pass config explores its whole state space, so it runs
// alone with every CPU as a TLC worker. An expect-fail config stops at the
// first counterexample and is mostly JVM startup, so those run side by side
// with one worker each.

export function buildTlcArgs(jar, run, metadir, workers) {
  const light = run.expectFail;
  return [
    ...(light ? ['-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1'] : ['-XX:+UseParallelGC']),
    // TLC unpacks Naturals.tla and friends into java.io.tmpdir; parallel runs
    // sharing /tmp can read each other's half-written copies.
    `-Djava.io.tmpdir=${metadir}`,
    '-cp',
    jar,
    'tlc2.TLC',
    '-tool',
    '-workers',
    light ? '1' : String(workers),
    '-metadir',
    metadir,
    '-config',
    run.configFile,
    run.specFile,
  ];
}

/** cgroup v2 `cpu.max` ("<quota> <period>" or "max <period>") to CPUs, rounded up; null = no quota. */
export function parseCgroupCpuMax(text) {
  const [quota, period] = text.trim().split(/\s+/);
  if (!quota || quota === 'max') return null;
  const q = Number(quota);
  const p = Number(period ?? 100000);
  if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p <= 0) return null;
  return Math.max(1, Math.ceil(q / p));
}

export function resolveCpuBudget(env, visibleCpus, cgroupCpuMax) {
  const fromEnv = Number(env.FORMAL_TLC_WORKERS);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  const quota = cgroupCpuMax === null ? null : parseCgroupCpuMax(cgroupCpuMax);
  return Math.max(1, Math.min(visibleCpus, quota ?? visibleCpus));
}

/** Run tasks within a CPU budget; report results to onDone in list order. */
export function runScheduled(tasks, budget, onDone) {
  const results = new Array(tasks.length);
  const finished = new Array(tasks.length).fill(false);
  let nextToStart = 0;
  let nextToReport = 0;
  let inUse = 0;
  let running = 0;
  return new Promise((resolvePromise, reject) => {
    const report = () => {
      while (nextToReport < tasks.length && finished[nextToReport]) {
        onDone(results[nextToReport], nextToReport);
        nextToReport++;
      }
      if (nextToReport === tasks.length) resolvePromise(results);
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
    if (tasks.length === 0) resolvePromise(results);
    else pump();
  });
}

/** `java -version` prints `openjdk version "21.0.13.1"` or `"1.8.0_402"`. */
export function parseJavaMajor(versionOutput) {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(versionOutput);
  if (!m) return null;
  const first = Number(m[1]);
  return first === 1 && m[2] ? Number(m[2]) : first;
}

// ---------------------------------------------------------------------------
// Change-based selection for CI

function normalizePath(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** `**` crosses directories, `*` and `?` stay within one segment. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** A covers.json entry: an exact path, a directory ending in `/`, or a glob. */
export function matchesPattern(pattern, file) {
  const p = normalizePath(pattern);
  const f = normalizePath(file);
  if (/[*?]/.test(p)) return globToRegExp(p).test(f);
  if (p.endsWith('/')) return f.startsWith(p);
  return f === p;
}

/**
 * Which models a change re-checks. `changedFiles` null means the diff base is
 * unknown, and then every model runs: skipping on an unknown diff would let a
 * broken invariant through.
 */
export function selectModels({
  models,
  changedFiles,
  toolingPatterns,
  force = false,
  unresolvedReason,
}) {
  const runAll = (reason) => models.map((m) => ({ model: m.name, run: true, reason }));
  if (force) return runAll('forced (FORMAL_VERIFY_ALL or --all)');
  if (changedFiles === null)
    return runAll(unresolvedReason ?? 'diff base unresolved, so every model runs');
  const changed = changedFiles.map(normalizePath);
  const tooling = changed.find((f) => toolingPatterns.some((p) => matchesPattern(p, f)));
  if (tooling) return runAll(`formal tooling changed (${tooling})`);
  return models.map((m) => {
    const own = changed.find((f) => f.startsWith(`formal/${m.name}/`));
    if (own) return { model: m.name, run: true, reason: `model changed (${own})` };
    const covered = changed.find((f) => (m.covers?.files ?? []).some((p) => matchesPattern(p, f)));
    if (covered) return { model: m.name, run: true, reason: `covered file changed (${covered})` };
    return { model: m.name, run: false, reason: 'no model, covered, or tooling file changed' };
  });
}

/**
 * Every path in `git diff --name-status -z`. Renames and copies carry a source
 * and a destination; both count, so moving a covered file away still re-checks.
 */
export function parseNameStatusZ(out) {
  const fields = out.split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i];
    if (!status) continue;
    const count = /^[RC]/.test(status) ? 2 : 1;
    for (let k = 1; k <= count && i + k < fields.length; k++)
      if (fields[i + k]) paths.push(fields[i + k]);
    i += count;
  }
  return paths;
}
