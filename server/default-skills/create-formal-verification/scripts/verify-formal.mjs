#!/usr/bin/env node
// Model-check every TLA+ model under <root>/formal/ with the pinned TLC.
//
//   node verify-formal.mjs                     every model, every config
//   node verify-formal.mjs --model <name>      one model directory (repeatable)
//   node verify-formal.mjs --list              what would run
//   node verify-formal.mjs --changed           CI: only models this change touches
//   node verify-formal.mjs --changed --base <ref>
//   node verify-formal.mjs --all               with --changed: run every model anyway
//   node verify-formal.mjs --json <file>       also write machine-readable results
//   node verify-formal.mjs --report            also print the report line Finalize renders
//   node verify-formal.mjs --root <dir>        repo root (default: git toplevel, else cwd)
//
// Layout per model: <Spec>.tla; <Spec>.cfg and <Spec>.<variant>.cfg must pass;
// <Spec>.<variant>.expect-fail.cfg must produce a real counterexample (add
// `\* expect-violation: <Name>` to require which invariant, or `deadlock`);
// covers.json lists the covered code and lastVerifiedCommit.
//
// Exit: 0 every run behaved as expected (or --changed skipped everything);
// 1 a violation, an expect-fail config that passed, a TLC error, or a
// malformed model directory; 2 setup failure (no Java, jar download or
// checksum, bad flags). Output format: references/trace-format.md.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REPORT_MARKER,
  SetupError,
  TLA2TOOLS_PIN,
  buildTlcArgs,
  discoverModels,
  ensureTla2Tools,
  evaluateRun,
  formatTrace,
  matchesPattern,
  parseJavaMajor,
  parseNameStatusZ,
  parseTlcOutput,
  resolveCpuBudget,
  ruleDescriptions,
  runScheduled,
  selectModels,
} from './formal-lib.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const RESULTS_SCHEMA = 1;

const JAVA_MISSING = [
  'verify-formal needs a Java runtime (11 or newer) to run TLC, and none was found.',
  'Install a headless JRE or point JAVA_HOME at one:',
  '  Ubuntu/Debian: sudo apt-get install openjdk-21-jre-headless',
  '  macOS:         brew install openjdk@21',
  `  Linux x64, no package manager: export JAVA_HOME="$(bash ${join(SCRIPT_DIR, 'install-jre.sh')})"`,
].join('\n');

function parseArgs(argv) {
  const out = {
    models: [],
    list: false,
    changed: false,
    all: false,
    base: null,
    json: null,
    report: false,
    root: null,
  };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--changed') out.changed = true;
    else if (a === '--all') out.all = true;
    else if (a === '--report') out.report = true;
    else if (a === '--model') out.models.push(value(i++, a));
    else if (a === '--base') out.base = value(i++, a);
    else if (a === '--json') out.json = value(i++, a);
    else if (a === '--root') out.root = value(i++, a);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

function gitIn(root) {
  return (args) => {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
    return res.status === 0 ? res.stdout : null;
  };
}

function detectJava(env) {
  // Absolute: TLC runs with the model directory as its cwd, so a relative
  // JAVA_HOME (install-jre.sh's default) would not resolve there.
  const bin = env.JAVA_HOME ? join(resolve(env.JAVA_HOME), 'bin', 'java') : 'java';
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8', env });
  if (res.error || res.status !== 0) return null;
  const versionOutput = `${res.stderr ?? ''}${res.stdout ?? ''}`;
  return { bin, major: parseJavaMajor(versionOutput), versionOutput: versionOutput.trim() };
}

function runTlc(java, args, cwd, env) {
  return new Promise((done) => {
    const child = spawn(java, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', (err) => done({ output, exitCode: null, spawnError: err.message }));
    child.on('close', (code) => done({ output, exitCode: code }));
  });
}

function readCgroupCpuMax() {
  try {
    return readFileSync('/sys/fs/cgroup/cpu.max', 'utf8');
  } catch {
    return null;
  }
}

/** Models the change touches, plus drift warnings. Returns the model names to run, or null for "skip all". */
function selectChanged({ root, models, args, env, log }) {
  const git = gitIn(root);
  const ensureCommit = (ref) => {
    const have = () => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim() || null;
    const sha = have();
    if (sha || !/^[0-9a-f]{7,40}$/i.test(ref)) return sha;
    if (!(git(['remote']) ?? '').split('\n').includes('origin')) return null;
    git(['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', ref]);
    return have();
  };
  const changedSince = (base) => {
    const diff = git(['diff', '--name-status', '-z', base, '--']);
    if (diff === null) return null;
    const untracked = (git(['ls-files', '-z', '--others', '--exclude-standard']) ?? '')
      .split('\0')
      .filter(Boolean);
    return [...new Set([...parseNameStatusZ(diff), ...untracked])];
  };

  const force = args.all || /^(1|true|yes|on)$/i.test(env.FORMAL_VERIFY_ALL?.trim() ?? '');
  let base = { sha: null, label: 'forced' };
  if (!force) {
    if (args.base) base = { sha: ensureCommit(args.base), label: `--base ${args.base}` };
    else if (env.FINALIZE_BASE_SHA && env.FINALIZE_BASE_SHA !== 'unresolved')
      base = { sha: ensureCommit(env.FINALIZE_BASE_SHA), label: 'FINALIZE_BASE_SHA' };
    else if (env.FINALIZE_BASE_SHA === 'unresolved')
      base = { sha: null, label: 'FINALIZE_BASE_SHA=unresolved' };
    else {
      const head =
        git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])?.trim() ||
        'origin/main';
      base = { sha: git(['merge-base', 'HEAD', head])?.trim() || null, label: head };
    }
  }
  const changed = base.sha ? changedSince(base.sha) : null;
  // The vendored scripts are tooling every model depends on.
  const toolDir = relative(root, SCRIPT_DIR);
  const toolingPatterns =
    toolDir && !toolDir.startsWith('..') ? [`${toolDir.split(sep).join('/')}/`] : [];
  const decisions = selectModels({
    models,
    changedFiles: changed,
    toolingPatterns,
    force,
    unresolvedReason: `could not resolve a diff base (${base.label}), so every model runs`,
  });
  if (base.sha) log(`verify-formal: diffing against ${base.sha.slice(0, 12)} (${base.label})`);
  for (const d of decisions) log(`  ${d.run ? 'run ' : 'skip'} ${d.model}: ${d.reason}`);

  // Drift: covered files changed since the model was last checked against them.
  for (const m of models) {
    if (!m.covers) continue;
    const lv = m.covers.lastVerifiedCommit;
    if (!lv) {
      log(`  ${m.name}: covers.json has no lastVerifiedCommit`);
      continue;
    }
    const readable = ensureCommit(lv);
    const ancestor =
      readable && git(['merge-base', '--is-ancestor', readable, 'HEAD']) !== null ? readable : null;
    let driftBase = ancestor;
    if (!ancestor) {
      // A squash merge drops branch commits, so the sha recorded on a branch
      // never reaches main. The commit that last changed covers.json carries
      // the bump, so it stands in.
      const coversCommit =
        git(['log', '-1', '--format=%H', 'HEAD', '--', `formal/${m.name}/covers.json`])?.trim() ||
        null;
      driftBase = coversCommit ?? readable;
      log(
        driftBase
          ? `  ${m.name}: lastVerifiedCommit ${lv.slice(0, 12)} is not in this branch's history (squash merge?); comparing from ${driftBase.slice(0, 12)}`
          : `  ${m.name}: could not read ${lv.slice(0, 12)}, drift not checked`,
      );
    }
    const since = driftBase ? changedSince(driftBase) : null;
    if (!since) continue;
    const drifted = since.filter((f) => m.covers.files.some((p) => matchesPattern(p, f)));
    if (drifted.length > 0) {
      log(
        `warning: ${m.name}: covered files changed since ${driftBase.slice(0, 12)}: ${drifted.join(', ')}. ` +
          'Review the model against them, then bump lastVerifiedCommit.',
      );
    }
  }

  const toRun = decisions.filter((d) => d.run).map((d) => d.model);
  if (models.length > 0 && toRun.length === 0) {
    log(
      `verify-formal: skipped ${decisions.map((d) => d.model).join(', ')}; no model, covered, or tooling file changed.`,
    );
    return null;
  }
  return toRun;
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  log = (l) => console.log(l),
) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    log(err.message);
    return 2;
  }
  const root = resolve(
    args.root ?? (gitIn(process.cwd())(['rev-parse', '--show-toplevel'])?.trim() || process.cwd()),
  );
  const { models: all, problems: allProblems } = discoverModels(join(root, 'formal'));
  const unknown = args.models.filter((m) => !all.some((x) => x.name === m));
  if (unknown.length > 0) {
    log(`No model directory named ${unknown.join(', ')} under formal/`);
    return 2;
  }
  // With --model, only that model's problems count; otherwise every malformed
  // directory does, whatever the diff touched: they are cheap structural checks.
  const problems =
    args.models.length === 0
      ? allProblems
      : allProblems.filter((p) =>
          args.models.some((n) => p.startsWith(`formal/${n}/`) || p.startsWith(`formal/${n}:`)),
        );
  let names = args.models.length > 0 ? args.models : all.map((m) => m.name);
  if (args.changed) {
    const picked = selectChanged({
      root,
      models: all.filter((m) => names.includes(m.name)),
      args,
      env,
      log,
    });
    if (picked === null) {
      for (const p of problems) log(`FAIL ${p}`);
      return problems.length > 0 ? 1 : 0;
    }
    names = picked;
  }
  const models = all.filter((m) => names.includes(m.name));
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
    log(JAVA_MISSING);
    return 2;
  }
  if (java.major !== null && java.major < TLA2TOOLS_PIN.minJavaMajor) {
    log(
      `TLC v${TLA2TOOLS_PIN.version} needs Java ${TLA2TOOLS_PIN.minJavaMajor}+, but ${java.bin} is Java ${java.major}.`,
    );
    log(JAVA_MISSING);
    return 2;
  }
  let jar;
  try {
    jar = await ensureTla2Tools({ root, env, log });
  } catch (err) {
    log(err instanceof SetupError ? err.message : `Could not get tla2tools.jar: ${err.message}`);
    return 2;
  }

  const budget = resolveCpuBudget(env, availableParallelism(), readCgroupCpuMax());
  let failed = 0;
  for (const p of problems) {
    log(`FAIL ${p}`);
    failed++;
  }
  const ordered = [...runs.filter((r) => !r.expectFail), ...runs.filter((r) => r.expectFail)];
  const tasks = ordered.map((run) => ({
    cost: run.expectFail ? 1 : budget,
    start: async () => {
      const startedAt = Date.now();
      const metadir = mkdtempSync(join(tmpdir(), 'tlc-states-'));
      try {
        const proc = await runTlc(java.bin, buildTlcArgs(jar, run, metadir, budget), run.dir, env);
        const result = proc.spawnError
          ? {
              kind: 'error',
              summary: `could not start TLC: ${proc.spawnError}`,
              trace: [],
              unparsedTrace: [],
              errors: [],
              exitCode: null,
            }
          : parseTlcOutput(proc.output, proc.exitCode);
        return { run, result, seconds: (Date.now() - startedAt) / 1000 };
      } finally {
        rmSync(metadir, { recursive: true, force: true });
      }
    },
  }));

  const records = [];
  const startedAt = Date.now();
  await runScheduled(tasks, budget, ({ run, result, seconds }) => {
    const verdict = evaluateRun(run, result);
    log(
      `${verdict.ok ? 'PASS' : 'FAIL'} ${run.model}/${run.configFile}: ${verdict.message} (${seconds.toFixed(1)}s)`,
    );
    if (!verdict.ok) {
      failed++;
      if (result.trace.length > 0 || result.unparsedTrace.length > 0) {
        const heading = result.kind === 'error' ? 'Trace up to the TLC error' : 'Counterexample';
        log(`${heading} (${relative(root, join(run.dir, run.specFile)).split(sep).join('/')}):`);
        log(formatTrace(result.trace, result.ending, result.unparsedTrace));
      }
      for (const e of result.errors) log(e.replace(/^/gm, '  '));
    }
    let specText = '';
    try {
      specText = readFileSync(join(run.dir, run.specFile), 'utf8');
    } catch {
      // A missing spec already failed the run; the record just has no descriptions.
    }
    const descriptions = ruleDescriptions(specText, [result.violated, run.expectedViolation]);
    records.push({
      model: run.model,
      config: run.configFile,
      spec: run.specFile,
      expectFail: run.expectFail,
      ...(run.expectedViolation ? { expectedViolation: run.expectedViolation } : {}),
      ok: verdict.ok,
      message: verdict.message,
      seconds: Number(seconds.toFixed(1)),
      ...(descriptions ? { descriptions } : {}),
      result: {
        kind: result.kind,
        ...(result.violated ? { violated: result.violated } : {}),
        summary: result.summary,
        exitCode: result.exitCode,
        trace: result.trace,
        ...(result.ending ? { ending: result.ending } : {}),
        unparsedTrace: result.unparsedTrace,
        errors: result.errors,
      },
    });
  });
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const total = runs.length + problems.length;
  log(
    failed === 0
      ? `verify-formal: ${runs.length} run(s) across ${models.length} model(s) behaved as expected in ${elapsed}s on ${budget} CPU(s) (TLC v${TLA2TOOLS_PIN.version}).`
      : `verify-formal: ${failed} of ${total} check(s) failed (${elapsed}s on ${budget} CPU(s)).`,
  );
  const results = {
    schema: RESULTS_SCHEMA,
    tlcVersion: TLA2TOOLS_PIN.version,
    ok: failed === 0,
    problems,
    runs: records,
  };
  if (args.json) writeFileSync(args.json, `${JSON.stringify(results, null, 2)}\n`);
  if (args.report) log(`${REPORT_MARKER}${JSON.stringify(results)}`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
