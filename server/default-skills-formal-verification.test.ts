/**
 * Contract for the bundled `create-formal-verification` and
 * `maintain-formal-verification` skills.
 *
 * Other repos vendor the create skill's scripts, so what can break them is
 * silent until a model fails in someone else's CI: a parser that disagrees
 * with the one agent-hub's own models run on, a runner that lets an
 * expect-fail config pass vacuously, a checksum that is not enforced, or an
 * output format that changed under a consumer. Each is pinned here. The
 * runner is driven end to end against a fake `java` that replays recorded TLC
 * output (server/formal/fixtures), so no real JVM and no network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile, spawnSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import matter from 'gray-matter';
import fc from 'fast-check';
import { validateAndComposeSkill, ALLOWED_SKILL_CATEGORIES } from './skill-write.js';
import { parseTlcOutput, formatTrace } from './formal/tlc-output.js';
import { parseCiConfig } from './finalize/ci-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS = path.join(__dirname, 'default-skills');
const CREATE = path.join(SKILLS, 'create-formal-verification');
const MAINTAIN = path.join(SKILLS, 'maintain-formal-verification');
const SCRIPTS = path.join(CREATE, 'scripts');
const FIXTURES = path.join(__dirname, 'formal', 'fixtures');
const fixture = (name: string) => readFileSync(path.join(FIXTURES, `tlc-${name}.txt`), 'utf8');

/** Recorded fixtures and the exit code the pinned TLC gave for each. */
const FIXTURE_EXIT: Record<string, number> = {
  pass: 0,
  'invariant-violation': 12,
  deadlock: 11,
  'temporal-violation': 13,
  'temporal-stuttering': 13,
  'initial-state-violation': 12,
  'action-property': 13,
  assumption: 10,
  'parse-error': 150,
  'action-property-eval-error': 255,
  'invariant-eval-error': 76,
};

function node(
  script: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {},
) {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...opts.env },
    input: opts.input,
    cwd: opts.cwd,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe.each([
  ['create-formal-verification', CREATE],
  ['maintain-formal-verification', MAINTAIN],
])('%s SKILL.md', (slug, dir) => {
  const raw = readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const { data, content } = matter(raw);

  it('passes the write-API validator with a slug matching its directory', () => {
    const result = validateAndComposeSkill({ content: raw });
    expect(result.ok, result.ok ? '' : result.error).toBe(true);
    if (result.ok) expect(result.slug).toBe(slug);
  });

  it('has an allowed category and router trigger guidance', () => {
    expect(ALLOWED_SKILL_CATEGORIES).toContain(data.category);
    expect(data.description).toContain('TRIGGER');
    expect(data.description).toContain('DO NOT TRIGGER');
  });

  it('states the hard rules', () => {
    const flat = content.replace(/\s+/g, ' ');
    expect(flat).toMatch(/Never loosen (an|the) invariant/i);
    expect(flat).toMatch(/ask the human/i);
    // Drift vs bug: the TLC / conformance outcome matrix.
    expect(flat).toMatch(/TLC counterexample|\| TLC \| Conformance \|/);
    // A passing sampled test never clears a TLC counterexample on its own.
    expect(flat).toMatch(/replay/i);
    expect(flat).not.toMatch(/TLC fails and conformance passes means the model/);
  });

  it('links only to files that exist', () => {
    for (const [, link] of content.matchAll(/\]\(([^)#]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      expect(existsSync(path.join(dir, link)), `${slug} links to missing ${link}`).toBe(true);
    }
  });
});

describe('create-formal-verification body', () => {
  const body = matter(readFileSync(path.join(CREATE, 'SKILL.md'), 'utf8')).content;

  it('names every script vendor.sh copies, and each exists', () => {
    const vendor = readFileSync(path.join(SCRIPTS, 'vendor.sh'), 'utf8');
    const list = /for f in ([^;]+); do/.exec(vendor)![1].trim().split(/\s+/);
    expect(list.sort()).toEqual(
      readdirSync(SCRIPTS)
        .filter((f) => f !== 'vendor.sh')
        .sort(),
    );
    for (const f of list) expect(body).toContain(f);
  });

  it('maps question types to tools, with a property-based fallback for several languages', () => {
    for (const tool of ['TLA+', 'Kani', 'fast-check', 'Hypothesis', 'proptest', 'jqwik']) {
      expect(body).toContain(tool);
    }
    expect(body).toMatch(/\*\*sample\*\*/);
  });

  it('asks the human to confirm the rule before modelling', () => {
    const step1 = body.slice(body.indexOf('## Step 1'), body.indexOf('## Step 2'));
    expect(step1).toContain('agenthub:ask');
    expect(step1).toMatch(/leave out/);
  });

  it('maintain skill points at create-skill files that exist', () => {
    const maintain = readFileSync(path.join(MAINTAIN, 'SKILL.md'), 'utf8');
    for (const ref of ['references/model-layout.md', 'vendor.sh']) {
      expect(maintain).toContain(ref);
    }
    expect(existsSync(path.join(CREATE, 'references', 'model-layout.md'))).toBe(true);
  });
});

describe('references/ci-job.md', () => {
  it("parses with Finalize's ci.yaml parser and runs only changed models", () => {
    const doc = readFileSync(path.join(CREATE, 'references', 'ci-job.md'), 'utf8');
    const yaml = /```yaml\n([\s\S]*?)```/.exec(doc)![1];
    const parsed = parseCiConfig(`version: 2\non:\n  - finalize\n  - manual\n${yaml}`);
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    expect(yaml).toContain('verify-formal.mjs --changed');
    expect(yaml).toContain('install-jre.sh');
  });
});

describe('references/conformance-tests.md template', () => {
  const doc = readFileSync(path.join(CREATE, 'references', 'conformance-tests.md'), 'utf8');
  const snippet = /```ts\n([\s\S]*?)```/
    .exec(doc)![1]
    .replace(/^import fc from 'fast-check';$/m, '');

  type Db = { claimed: Set<string>; inFlight: number };
  type Sched = { schedule: <T>(p: Promise<T>) => Promise<T> };
  type Apply = (db: Db, op: string, s: Sched) => Promise<void>;
  const refused = () => new Error('already claimed');
  const boundary = (s: Sched) => s.schedule(Promise.resolve());

  /**
   * Run the documented snippet as written, with stub domain code. Resolves
   * when the property passes, rejects with fast-check's error when it fails,
   * and rejects with "hung" when the property never settles.
   */
  async function runTemplate(apply: Apply, checkInvariants: (db: Db) => void = () => {}) {
    let body: (() => Promise<void>) | undefined;
    const run = new Function(
      'fc',
      'it',
      'freshTestDb',
      'apply',
      'checkInvariants',
      'isExpectedRefusal',
      'opArb',
      'process',
      snippet,
    );
    run(
      fc,
      (_name: string, fn: () => Promise<void>) => (body = fn),
      (): Db => ({ claimed: new Set(), inFlight: 0 }),
      apply,
      checkInvariants,
      (err: unknown) => err instanceof Error && err.message === 'already claimed',
      fc.constantFrom('a', 'b'),
      { env: { FC_SEED: '1' } },
    );
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('hung')), 5000);
    });
    try {
      await Promise.race([body!(), hung]);
    } finally {
      clearTimeout(timer);
    }
  }
  const failure = (p: Promise<void>) =>
    p.then(
      () => null,
      (e: Error) => e,
    );

  /** Claims a card once; a second claim is the refusal the code is meant to give. */
  const claimOnce: Apply = async (db, op, s) => {
    await boundary(s);
    if (db.claimed.has(op)) throw refused();
    db.claimed.add(op);
  };

  it('passes when operations only give the refusals the code is meant to give', async () => {
    expect(await failure(runTemplate(claimOnce))).toBeNull();
  });

  it('fails the property when an operation rejects unexpectedly', async () => {
    const err = await failure(
      runTemplate(async (_db, _op, s) => {
        await boundary(s);
        throw new Error('regression: db is locked');
      }),
    );
    expect(err?.message).toMatch(/^Property failed/);
    expect((err?.cause as Error | undefined)?.message).toBe('regression: db is locked');
  });

  it('fails when no operation succeeds, since the invariants then held on an untouched state', async () => {
    const err = await failure(
      runTemplate(async (_db, _op, s) => {
        await boundary(s);
        throw refused();
      }),
    );
    expect((err?.cause as Error | undefined)?.message).toMatch(/no operation succeeded/);
  });

  it('keeps driving the scheduler through real async work followed by another boundary', async () => {
    const err = await failure(
      runTemplate(async (db, op, s) => {
        await boundary(s);
        // Real I/O: the scheduler queue is empty while this runs.
        await new Promise((r) => setTimeout(r, 5));
        await boundary(s);
        if (db.claimed.has(op)) throw refused();
        db.claimed.add(op);
      }),
    );
    expect(err).toBeNull();
  });

  it('checks invariants after every step, so a violation that heals by the end still fails', async () => {
    const err = await failure(
      runTemplate(
        async (db, op, s) => {
          await boundary(s);
          db.inFlight++;
          await boundary(s);
          db.inFlight--;
          if (db.claimed.has(op)) throw refused();
          db.claimed.add(op);
        },
        (db) => {
          if (db.inFlight > 1) throw new Error('AtMostOneInFlight violated');
        },
      ),
    );
    expect(err?.message).toMatch(/^Property failed/);
    expect((err?.cause as Error | undefined)?.message).toBe('AtMostOneInFlight violated');
  });
});

describe('print-trace.mjs parser parity with server/formal', () => {
  it.each(Object.entries(FIXTURE_EXIT))('%s parses the same as tlc-output.ts', (name, code) => {
    const r = node('print-trace.mjs', ['--json', '--exit-code', String(code)], {
      input: fixture(name),
    });
    expect(r.stderr).toBe('');
    const ours = JSON.parse(r.stdout);
    const theirs = JSON.parse(JSON.stringify(parseTlcOutput(fixture(name), code)));
    expect(ours).toEqual(theirs);
  });

  it('prints the same trace text as tlc-output.ts', () => {
    const r = node('print-trace.mjs', [
      path.join(FIXTURES, 'tlc-temporal-violation.txt'),
      '--exit-code',
      '13',
    ]);
    const ref = parseTlcOutput(fixture('temporal-violation'), 13);
    expect(r.stdout).toContain(formatTrace(ref.trace, ref.ending, ref.unparsedTrace));
    expect(r.status).toBe(1);
  });

  it('exits 0 on a pass, 1 on a parse error, 2 on bad arguments', () => {
    expect(node('print-trace.mjs', [], { input: fixture('pass') }).status).toBe(0);
    const parse = node('print-trace.mjs', ['--exit-code', '150'], {
      input: fixture('parse-error'),
    });
    expect(parse.status).toBe(1);
    expect(parse.stdout).toMatch(/^FAIL error:/);
    expect(node('print-trace.mjs', ['--exit-code', 'x'], { input: '' }).status).toBe(2);
  });
});

describe('verify-formal.mjs against a fake java', () => {
  let tmp: string;
  let javaHome: string;
  let tlcOut: string;
  let jar: string;

  const COUNTER_TLA = '---- MODULE Counter ----\nVARIABLE count\n====\n';

  function repo(files: Record<string, string>): string {
    const root = mkdtempSync(path.join(tmp, 'repo-'));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    }
    return root;
  }

  /** What the fake TLC prints for a config: a recorded fixture and its exit code. */
  function replay(cfg: string, name: string) {
    writeFileSync(path.join(tlcOut, `${cfg}.out`), fixture(name));
    writeFileSync(path.join(tlcOut, `${cfg}.code`), String(FIXTURE_EXIT[name]));
  }

  function verify(root: string, args: string[] = [], env: NodeJS.ProcessEnv = {}, cwd?: string) {
    return node('verify-formal.mjs', ['--root', root, ...args], {
      cwd,
      env: {
        JAVA_HOME: javaHome,
        FORMAL_TLA2TOOLS_JAR: jar,
        FAKE_TLC_DIR: tlcOut,
        FORMAL_TLC_WORKERS: '2',
        FINALIZE_BASE_SHA: '',
        FORMAL_VERIFY_ALL: '',
        ...env,
      },
    });
  }

  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'formal-skill-'));
    javaHome = path.join(tmp, 'jdk');
    tlcOut = path.join(tmp, 'tlc-out');
    mkdirSync(path.join(javaHome, 'bin'), { recursive: true });
    mkdirSync(tlcOut);
    jar = path.join(tmp, 'tla2tools.jar');
    writeFileSync(jar, 'not a real jar');
    const fakeJava = path.join(javaHome, 'bin', 'java');
    writeFileSync(
      fakeJava,
      [
        '#!/usr/bin/env bash',
        'if [[ "$1" == -version ]]; then echo \'openjdk version "21.0.1" 2024-10-15\' >&2; exit 0; fi',
        'cfg=""; prev=""',
        'for a in "$@"; do [[ "$prev" == -config ]] && cfg="$a"; prev="$a"; done',
        'cat "$FAKE_TLC_DIR/$cfg.out"',
        'exit "$(cat "$FAKE_TLC_DIR/$cfg.code")"',
        '',
      ].join('\n'),
    );
    chmodSync(fakeJava, 0o755);
  });

  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('exits 0 when the must-pass config passes and the mutation fails as named', () => {
    replay('Counter.cfg', 'pass');
    replay('Counter.stuck.expect-fail.cfg', 'deadlock');
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': 'INIT Init\nNEXT Next\n',
      'formal/counter/Counter.stuck.expect-fail.cfg':
        '\\* expect-violation: deadlock\nINIT Init\nNEXT Stuck\n',
    });
    const json = path.join(tmp, 'ok.json');
    const r = verify(root, ['--json', json]);
    expect(r.stdout).toContain('PASS counter/Counter.cfg: no violations');
    expect(r.stdout).toContain(
      'PASS counter/Counter.stuck.expect-fail.cfg: violation found as expected (deadlock)',
    );
    expect(r.stdout).toMatch(/verify-formal: 2 run\(s\) across 1 model\(s\) behaved as expected/);
    expect(r.status).toBe(0);

    const out = JSON.parse(readFileSync(json, 'utf8'));
    expect(out).toMatchObject({ schema: 1, ok: true, problems: [] });
    expect(out.runs.map((x: { config: string }) => x.config)).toEqual([
      'Counter.cfg',
      'Counter.stuck.expect-fail.cfg',
    ]);
    // The documented JSON example names exactly the keys the runner writes.
    const doc = readFileSync(path.join(CREATE, 'references', 'trace-format.md'), 'utf8');
    const example = JSON.parse(/## JSON[\s\S]*?```json\n([\s\S]*?)```/.exec(doc)![1]);
    expect(Object.keys(example).sort()).toEqual(Object.keys(out).sort());
    // `descriptions` is present only when the spec names the rule in words.
    expect(Object.keys(example.runs[0]).sort()).toEqual(
      [...Object.keys(out.runs[1]), 'descriptions'].sort(),
    );
  });

  it('--report prints the --json object on one marker line that Finalize parses', async () => {
    replay('Counter.cfg', 'invariant-violation');
    replay('Counter.stuck.expect-fail.cfg', 'pass');
    const root = repo({
      'formal/counter/Counter.tla':
        '---- MODULE Counter ----\n\\* Small: the counter stays\n\\* below 2.\nSmall == count < 2\n====\n',
      'formal/counter/Counter.cfg': '',
      'formal/counter/Counter.stuck.expect-fail.cfg': '\\* expect-violation: Small\n',
    });
    const json = path.join(tmp, 'report.json');
    const r = verify(root, ['--report', '--json', json]);
    expect(r.status).toBe(1);
    const lines = r.stdout.trim().split('\n');
    expect(lines.at(-2)).toMatch(/^verify-formal: 2 of 2 check\(s\) failed/);
    expect(lines.at(-1)!.startsWith('::formal-verify-report::')).toBe(true);
    const report = JSON.parse(lines.at(-1)!.slice('::formal-verify-report::'.length));
    expect(report).toEqual(JSON.parse(readFileSync(json, 'utf8')));
    expect(report.runs[0].descriptions).toEqual({ Small: 'the counter stays below 2.' });

    const { buildFormalTraceView } = await import('./formal/finalize-trace.js');
    const view = buildFormalTraceView(lines)!;
    expect(view.failures.map((f) => [f.state, f.rule])).toEqual([
      ['violation', 'Small'],
      ['mutation-passed', 'Small'],
    ]);
    expect(view.failures[0].ruleText).toBe('The counter stays below 2.');
  });

  it('matches the rule-description parser in server/formal', async () => {
    const lib = await import(path.join(CREATE, 'scripts', 'formal-lib.mjs'));
    const { parseRuleDescription } = await import('./formal/report.js');
    const { REPORT_MARKER } = lib;
    const { FORMAL_REPORT_MARKER } = await import('./formal/report.js');
    expect(REPORT_MARKER).toBe(FORMAL_REPORT_MARKER);
    const repoRoot = path.join(__dirname, '..');
    for (const spec of [
      'formal/_smoke/Counter.tla',
      'formal/autonomous-dispatch/AutonomousDispatch.tla',
      'formal/finalize-automation/FinalizeAutomation.tla',
    ]) {
      const text = readFileSync(path.join(repoRoot, spec), 'utf8');
      const names = [...text.matchAll(/^\\\* (\w+):/gm)].map((m) => m[1]);
      expect(names.length, spec).toBeGreaterThan(0);
      for (const n of [...names, 'Missing']) {
        expect(lib.parseRuleDescription(text, n), `${spec} ${n}`).toBe(
          parseRuleDescription(text, n),
        );
      }
    }
  });

  it('prints the counterexample and exits 1 on a violation', () => {
    replay('Counter.cfg', 'invariant-violation');
    replay('Counter.stuck.expect-fail.cfg', 'deadlock');
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': '',
      'formal/counter/Counter.stuck.expect-fail.cfg': '\\* expect-violation: deadlock\n',
    });
    const r = verify(root);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL counter/Counter.cfg: violation (invariant Small)');
    expect(r.stdout).toContain(
      'Counterexample (formal/counter/Counter.tla):\n  Step 1: Initial predicate',
    );
    expect(r.stdout).toContain('    count: 0 -> 1');
    expect(r.stdout).toMatch(/verify-formal: 1 of 2 check\(s\) failed/);
  });

  it('fails an expect-fail config that passes, or trips the wrong invariant, or hits a parse error', () => {
    replay('Counter.cfg', 'pass');
    replay('Counter.a.expect-fail.cfg', 'pass');
    replay('Counter.b.expect-fail.cfg', 'invariant-violation');
    replay('Counter.c.expect-fail.cfg', 'parse-error');
    replay('Counter.d.expect-fail.cfg', 'assumption');
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': '',
      'formal/counter/Counter.a.expect-fail.cfg': '',
      'formal/counter/Counter.b.expect-fail.cfg': '\\* expect-violation: InBounds\n',
      'formal/counter/Counter.c.expect-fail.cfg': '',
      'formal/counter/Counter.d.expect-fail.cfg': '',
    });
    const r = verify(root);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      'FAIL counter/Counter.a.expect-fail.cfg: expected a violation but TLC found none',
    );
    expect(r.stdout).toContain(
      'FAIL counter/Counter.b.expect-fail.cfg: expected InBounds to be violated, got invariant Small',
    );
    expect(r.stdout).toContain('FAIL counter/Counter.c.expect-fail.cfg: TLC error:');
    expect(r.stdout).toContain('FAIL counter/Counter.d.expect-fail.cfg: an ASSUME failed');
  });

  it('runs TLC with a relative JAVA_HOME, as install-jre.sh may print one', () => {
    replay('Counter.cfg', 'pass');
    replay('Counter.stuck.expect-fail.cfg', 'deadlock');
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': '',
      'formal/counter/Counter.stuck.expect-fail.cfg': '\\* expect-violation: deadlock\n',
    });
    // TLC runs with formal/counter as its cwd, where this relative path does not exist.
    const r = verify(root, [], { JAVA_HOME: path.relative(root, javaHome) }, root);
    expect(r.stdout).not.toContain('could not start TLC');
    expect(r.stdout).toContain('PASS counter/Counter.cfg: no violations');
    expect(r.status).toBe(0);
  });

  it('fails a model with no expect-fail config: a check never seen failing proves nothing', () => {
    replay('Counter.cfg', 'pass');
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': '',
    });
    const r = verify(root);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL formal/counter: no *.expect-fail.cfg');
  });

  it('fails a model with only expect-fail configs: nothing checks the real model', () => {
    replay('Counter.stuck.expect-fail.cfg', 'deadlock');
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.stuck.expect-fail.cfg': '\\* expect-violation: deadlock\n',
    });
    const r = verify(root);
    expect(r.stdout).toContain('PASS counter/Counter.stuck.expect-fail.cfg');
    expect(r.stdout).toContain('FAIL formal/counter: only *.expect-fail.cfg configs');
    expect(r.status).toBe(1);
  });

  it('exits 2 without Java, on an unknown model, and on a bad flag', () => {
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': '',
    });
    const noJava = verify(root, [], { JAVA_HOME: path.join(tmp, 'nowhere'), PATH: '/nonexistent' });
    expect(noJava.status).toBe(2);
    expect(noJava.stdout).toContain('needs a Java runtime');
    expect(verify(root, ['--model', 'nope']).status).toBe(2);
    expect(verify(root, ['--bogus']).status).toBe(2);
  });

  it('--list prints configs without running TLC', () => {
    const root = repo({
      'formal/counter/Counter.tla': COUNTER_TLA,
      'formal/counter/Counter.cfg': '',
      'formal/counter/Counter.x.expect-fail.cfg': '',
    });
    const r = verify(root, ['--list'], { JAVA_HOME: path.join(tmp, 'nowhere') });
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual([
      'counter/Counter.cfg',
      'counter/Counter.x.expect-fail.cfg (expect-fail)',
    ]);
  });

  describe('--changed', () => {
    let root: string;
    let base: string;
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };

    beforeAll(() => {
      root = repo({
        'formal/counter/Counter.tla': COUNTER_TLA,
        'formal/counter/Counter.cfg': '',
        'formal/counter/Counter.x.expect-fail.cfg': '\\* expect-violation: deadlock\n',
        'formal/counter/covers.json': JSON.stringify({
          files: ['src/counter/'],
          lastVerifiedCommit: 'deadbeef',
        }),
        'src/counter/claim.ts': 'export {};\n',
        'README.md': 'hi\n',
      });
      git(['init', '-q', '-b', 'main']);
      git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.']);
      git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base']);
      base = git(['rev-parse', 'HEAD']);
      replay('Counter.cfg', 'pass');
      replay('Counter.x.expect-fail.cfg', 'deadlock');
    });

    it('skips with exit 0 when nothing covered changed', () => {
      writeFileSync(path.join(root, 'README.md'), 'changed\n');
      const r = verify(root, ['--changed', '--base', base], {
        JAVA_HOME: path.join(tmp, 'nowhere'),
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('skip counter: no model, covered, or tooling file changed');
      expect(r.stdout).toContain('verify-formal: skipped counter');
    });

    it('runs the model when a covered file changed, and warns about drift', () => {
      writeFileSync(path.join(root, 'src/counter/claim.ts'), 'export const x = 1;\n');
      const r = verify(root, ['--changed', '--base', base]);
      expect(r.stdout).toContain('run  counter: covered file changed (src/counter/claim.ts)');
      expect(r.stdout).toContain('PASS counter/Counter.x.expect-fail.cfg');
      // deadbeef is unreadable, so drift falls back to the commit that last changed covers.json.
      expect(r.stdout).toContain(`comparing from ${base.slice(0, 12)}`);
      expect(r.stdout).toContain('warning: counter: covered files changed since');
      expect(r.status).toBe(0);
    });

    it('fails on a malformed model directory even when the diff skips every model', () => {
      git(['stash', '-u', '-q']);
      try {
        writeFileSync(path.join(root, 'README.md'), 'changed again\n');
        mkdirSync(path.join(root, 'formal/newmodel'));
        writeFileSync(path.join(root, 'formal/newmodel/README.md'), 'no configs yet\n');
        const r = verify(root, ['--changed', '--base', base], {
          JAVA_HOME: path.join(tmp, 'nowhere'),
        });
        expect(r.stdout).toContain('skip counter');
        expect(r.stdout).toContain('FAIL formal/newmodel: no .cfg files');
        expect(r.status).toBe(1);
      } finally {
        rmSync(path.join(root, 'formal/newmodel'), { recursive: true, force: true });
        git(['checkout', '-q', '--', '.']);
        git(['stash', 'pop', '-q']);
      }
    });

    it('runs every model when the base is unresolved', () => {
      const r = verify(root, ['--changed'], { FINALIZE_BASE_SHA: 'unresolved' });
      expect(r.stdout).toContain('run  counter: could not resolve a diff base');
      expect(r.status).toBe(0);
    });
  });
});

describe('fetch-tla2tools.mjs', () => {
  let server: http.Server;
  let url: string;
  let cache: string;

  beforeAll(async () => {
    cache = mkdtempSync(path.join(os.tmpdir(), 'formal-cache-'));
    server = http.createServer((_req, res) => res.end('tampered bytes'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tla2tools.jar`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(cache, { recursive: true, force: true });
  });

  it('refuses a download that does not match the pinned sha256 and caches nothing', async () => {
    // Async: the loopback server answers from this process's event loop.
    const r = await new Promise<{ code: number | null; stderr: string; stdout: string }>((done) => {
      const child = execFile(
        process.execPath,
        [path.join(SCRIPTS, 'fetch-tla2tools.mjs'), '--root', cache],
        { env: { ...process.env, FORMAL_TLA2TOOLS_URL: url, FORMAL_CACHE_DIR: cache } },
        (_err, stdout, stderr) => done({ code: child.exitCode, stdout, stderr }),
      );
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('checksum mismatch');
    expect(r.stdout).toBe('');
    expect(readdirSync(cache)).toEqual([]);
  });

  it('pins the same jar as agent-hub', async () => {
    const lib = readFileSync(path.join(SCRIPTS, 'formal-lib.mjs'), 'utf8');
    const { TLA2TOOLS_PIN } = await import('./formal/tla2tools.js');
    expect(lib).toContain(TLA2TOOLS_PIN.sha256);
    expect(lib).toContain(TLA2TOOLS_PIN.url);
  });
});

describe('vendor.sh and install-jre.sh', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'formal-vendor-'));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('copies the scripts and gitignores the cache once', () => {
    writeFileSync(path.join(tmp, '.gitignore'), 'node_modules');
    const run = () =>
      spawnSync('bash', [path.join(SCRIPTS, 'vendor.sh'), tmp], { encoding: 'utf8' });
    const first = run();
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('scripts/formal/verify-formal.mjs');
    expect(existsSync(path.join(tmp, 'scripts/formal/formal-lib.mjs'))).toBe(true);
    run();
    expect(readFileSync(path.join(tmp, '.gitignore'), 'utf8')).toBe(
      'node_modules\n.cache/formal/\n',
    );
    // The vendored copy runs on its own.
    const list = spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts/formal/verify-formal.mjs'), '--root', tmp, '--list'],
      {
        encoding: 'utf8',
      },
    );
    expect(list.stdout).toContain('does not exist');
  });

  it('refuses a destination outside the repo', () => {
    const r = spawnSync('bash', [path.join(SCRIPTS, 'vendor.sh'), tmp, '../escape'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
  });

  it('install-jre.sh reuses an existing JRE without downloading', () => {
    const dest = path.join(tmp, 'jre');
    mkdirSync(path.join(dest, 'bin'), { recursive: true });
    writeFileSync(path.join(dest, 'bin', 'java'), '#!/bin/sh\n');
    chmodSync(path.join(dest, 'bin', 'java'), 0o755);
    const r = spawnSync('bash', [path.join(SCRIPTS, 'install-jre.sh'), dest], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(dest);
    // A relative dest still prints an absolute JAVA_HOME.
    const rel = spawnSync('bash', [path.join(SCRIPTS, 'install-jre.sh'), 'jre'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    expect(rel.stdout.trim()).toBe(realpathSync(dest));
  });
});
