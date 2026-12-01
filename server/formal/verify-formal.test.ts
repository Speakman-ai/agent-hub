import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// TLC runs on the JVM; unit tests must never start it. Mock child_process and
// replay recorded TLC output instead.
vi.mock('node:child_process', () => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

const { spawn, spawnSync } = await import('node:child_process');
const {
  buildTlcArgs,
  cdsArchivePath,
  discoverModels,
  evaluateRun,
  JAVA_MISSING_MESSAGE,
  parseCoversManifest,
  parseExpectedViolation,
  parseCgroupCpuMax,
  parseJavaMajor,
  planCdsArchive,
  resolveCpuBudget,
  runProfile,
  runScheduled,
  verifyFormal,
} = await import('./verify-formal.js');
const { parseTlcOutput } = await import('./tlc-output.js');

const fixture = (name: string) =>
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'fixtures', `tlc-${name}.txt`),
    'utf8',
  );

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
}

/** Make each spawn replay the next (output, exitCode) pair. */
function queueTlc(...runs: Array<[string, number]>) {
  for (const [output, code] of runs) {
    (spawn as unknown as Mock).mockImplementationOnce(() => {
      const p = new FakeProc();
      setImmediate(() => {
        p.stdout.emit('data', Buffer.from(output));
        p.emit('close', code);
      });
      return p;
    });
  }
}

const JAVA_PRESENT = {
  bin: 'java',
  major: 21,
  versionOutput: 'openjdk version "21.0.13.1" 2026-11-17 LTS',
};
function javaPresent(version = JAVA_PRESENT.versionOutput) {
  (spawnSync as unknown as Mock).mockReturnValue({ status: 0, stdout: '', stderr: version });
}

function writeModel(root: string, name: string, files: Record<string, string>) {
  const dir = join(root, 'formal', name);
  mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  return dir;
}

const SPEC = '---- MODULE Counter ----\n====\n';
const fakeJar = async () => '/cache/tla2tools.jar';

let root: string;
let lines: string[];
/** Timings vary run to run; assertions read the lines without them. */
const stripTimings = (l: string) =>
  l
    .replace(/ \(\d+\.\ds\)$/, '')
    .replace(/ in \d+\.\ds on \d+ CPU\(s\)/, '')
    .replace(/ \(\d+\.\ds on \d+ CPU\(s\)\)/, '');
const log = (l: string) => lines.push(stripTimings(l));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-formal-test-'));
  lines = [];
  vi.mocked(spawn).mockReset();
  vi.mocked(spawnSync).mockReset();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('discoverModels', () => {
  it('pairs each config with its spec and marks expect-fail configs', () => {
    writeModel(root, 'dispatch', {
      'Dispatch.tla': SPEC,
      'Dispatch.cfg': 'INIT Init\n',
      'Dispatch.no-cap.expect-fail.cfg': '\\* expect-violation: InFlightBounded\nINIT Init\n',
      'Helpers.tla': SPEC,
      'covers.json': JSON.stringify({
        files: ['server/autonomous.ts'],
        lastVerifiedCommit: 'abc123',
      }),
    });
    const { models, problems } = discoverModels(join(root, 'formal'));
    expect(problems).toEqual([]);
    expect(models).toHaveLength(1);
    expect(models[0].covers).toEqual({
      files: ['server/autonomous.ts'],
      lastVerifiedCommit: 'abc123',
    });
    expect(
      models[0].runs.map((r) => [r.configFile, r.specFile, r.expectFail, r.expectedViolation]),
    ).toEqual([
      ['Dispatch.cfg', 'Dispatch.tla', false, undefined],
      ['Dispatch.no-cap.expect-fail.cfg', 'Dispatch.tla', true, 'InFlightBounded'],
    ]);
  });

  it('flags a model directory with nothing to check and a config with no spec', () => {
    writeModel(root, 'empty', { 'README.md': 'wip' });
    writeModel(root, 'orphan', { 'Missing.cfg': 'INIT Init\n' });
    const { problems } = discoverModels(join(root, 'formal'));
    expect(problems).toEqual([
      'formal/empty: no .cfg files, so nothing would be checked',
      'formal/orphan/Missing.cfg: no matching spec Missing.tla',
    ]);
  });

  it('flags a malformed covers.json', () => {
    writeModel(root, 'm', {
      'M.tla': SPEC,
      'M.cfg': '',
      'covers.json': '{"files": "server/x.ts"}',
    });
    expect(discoverModels(join(root, 'formal')).problems).toEqual([
      'formal/m/covers.json: "files" must be an array of non-empty strings',
    ]);
  });

  it('finds the committed smoke model', () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const { models, problems } = discoverModels(join(repoRoot, 'formal'));
    expect(problems).toEqual([]);
    const smoke = models.find((m) => m.name === '_smoke');
    expect(smoke?.runs.map((r) => r.expectFail)).toEqual([false, true]);
  });
});

describe('parsing helpers', () => {
  it('reads the expected violation from a cfg comment', () => {
    expect(parseExpectedViolation('CONSTANT N = 3\n\\*  expect-violation: deadlock\n')).toBe(
      'deadlock',
    );
    expect(parseExpectedViolation('INIT Init\n')).toBeUndefined();
  });

  it('parses java -version majors, old and new style', () => {
    expect(parseJavaMajor('openjdk version "21.0.13.1" 2026-11-17 LTS')).toBe(21);
    expect(parseJavaMajor('java version "1.8.0_402"')).toBe(8);
    expect(parseJavaMajor('nonsense')).toBeNull();
  });

  it('rejects covers.json that is not an object', () => {
    expect(() => parseCoversManifest('[]', 'c.json')).toThrow(/expected an object/);
    expect(() => parseCoversManifest('{', 'c.json')).toThrow(/invalid JSON/);
  });

  it('runs TLC in tool mode against the cached jar', () => {
    const args = buildTlcArgs(
      '/cache/tla2tools.jar',
      { model: 'm', dir: '/x', specFile: 'M.tla', configFile: 'M.cfg', expectFail: false },
      '/tmp/meta',
      'auto',
    );
    expect(args).toEqual([
      '-XX:+UseParallelGC',
      '-Djava.io.tmpdir=/tmp/meta',
      '-cp',
      '/cache/tla2tools.jar',
      'tlc2.TLC',
      '-tool',
      '-workers',
      'auto',
      '-metadir',
      '/tmp/meta',
      '-config',
      'M.cfg',
      'M.tla',
    ]);
  });
});

describe('run profiles', () => {
  const run = { model: 'm', dir: '/x', specFile: 'M.tla', configFile: 'M.cfg', expectFail: false };

  it('gives must-pass configs the full budget and mutation checks one light worker', () => {
    expect(runProfile(run)).toBe('full');
    expect(runProfile({ ...run, expectFail: true })).toBe('light');
    const light = buildTlcArgs('/j.jar', run, '/m', '2', 'light');
    expect(light.slice(0, 2)).toEqual(['-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1']);
    expect(light[light.indexOf('-workers') + 1]).toBe('1');
    const full = buildTlcArgs('/j.jar', run, '/m', '2', 'full');
    expect(full[0]).toBe('-XX:+UseParallelGC');
    expect(full[full.indexOf('-workers') + 1]).toBe('2');
  });
});

const JAVA_21 = {
  bin: 'java',
  major: 21,
  versionOutput:
    'openjdk version "21.0.13.1" 2026-11-17 LTS\nOpenJDK Runtime Environment Temurin-21.0.13.1+2',
};
const ARCHIVE_MAGIC = Buffer.from([0xa8, 0xab, 0x0b, 0xf0, 0, 0, 0, 0]);

describe('CDS archive', () => {
  const run = { model: 'm', dir: '/x', specFile: 'M.tla', configFile: 'M.cfg', expectFail: true };

  it('adds the archive flags, silencing CDS warnings, only when asked', () => {
    expect(buildTlcArgs('/j.jar', run, '/m', '2', 'light').join(' ')).not.toMatch(/Shared|cds/);
    const create = buildTlcArgs('/j.jar', run, '/m', '2', 'light', {
      mode: 'create',
      file: '/c/a.jsa',
    });
    expect(create.slice(0, create.indexOf('-cp'))).toEqual([
      '-XX:+UseSerialGC',
      '-XX:TieredStopAtLevel=1',
      '-Xlog:cds*=off',
      '-XX:+AutoCreateSharedArchive',
      '-XX:SharedArchiveFile=/c/a.jsa',
      '-Djava.io.tmpdir=/m',
    ]);
    const use = buildTlcArgs('/j.jar', run, '/m', '2', 'full', { mode: 'use', file: '/c/a.jsa' });
    expect(use).toContain('-XX:SharedArchiveFile=/c/a.jsa');
    expect(use).not.toContain('-XX:+AutoCreateSharedArchive');
  });

  it('keys the archive by TLC version and the full java -version output', () => {
    const a = cdsArchivePath('/cache/formal/tla2tools-1.7.4.jar', JAVA_21, '1.7.4');
    expect(a).toMatch(/^\/cache\/formal\/tlc-1\.7\.4-java21-[0-9a-f]{12}\.jsa$/);
    const otherBuild = { ...JAVA_21, versionOutput: JAVA_21.versionOutput.replace('+2', '+3') };
    const otherVendor = {
      ...JAVA_21,
      versionOutput: JAVA_21.versionOutput.replace('Temurin', 'Corretto'),
    };
    expect(cdsArchivePath('/cache/formal/t.jar', otherBuild, '1.7.4')).not.toBe(
      cdsArchivePath('/cache/formal/t.jar', JAVA_21, '1.7.4'),
    );
    expect(cdsArchivePath('/cache/formal/t.jar', otherVendor, '1.7.4')).not.toBe(
      cdsArchivePath('/cache/formal/t.jar', JAVA_21, '1.7.4'),
    );
    expect(cdsArchivePath('/cache/formal/t.jar', JAVA_21, '1.8.0')).toContain('tlc-1.8.0-');
  });

  it('skips the archive before JDK 19, on an unknown version, or when turned off', () => {
    const jar = join(root, 'tla2tools.jar');
    expect(planCdsArchive(jar, { ...JAVA_21, major: 17 }, '1.7.4', {})).toBeNull();
    expect(planCdsArchive(jar, { ...JAVA_21, major: 18 }, '1.7.4', {})).toBeNull();
    expect(planCdsArchive(jar, { ...JAVA_21, major: null }, '1.7.4', {})).toBeNull();
    expect(planCdsArchive(jar, JAVA_21, '1.7.4', { FORMAL_TLC_CDS: '0' })).toBeNull();
    expect(planCdsArchive(jar, { ...JAVA_21, major: 19 }, '1.7.4', {})).toMatchObject({
      create: true,
    });
  });

  it('creates a missing archive, reuses a valid one and replaces a corrupt one', () => {
    const jar = join(root, 'tla2tools.jar');
    const file = cdsArchivePath(jar, JAVA_21, '1.7.4');
    expect(planCdsArchive(jar, JAVA_21, '1.7.4', {})).toEqual({ file, create: true });
    writeFileSync(file, ARCHIVE_MAGIC);
    expect(planCdsArchive(jar, JAVA_21, '1.7.4', {})).toEqual({ file, create: false });
    writeFileSync(file, 'garbage');
    expect(planCdsArchive(jar, JAVA_21, '1.7.4', {})).toEqual({ file, create: true });
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, '');
    expect(planCdsArchive(jar, JAVA_21, '1.7.4', {})).toEqual({ file, create: true });
  });

  it('skips creating when the cache directory is missing or not writable', () => {
    expect(planCdsArchive(join(root, 'nope', 't.jar'), JAVA_21, '1.7.4', {})).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)(
    'skips the archive when a corrupt one sits in a read-only cache directory',
    () => {
      const dir = join(root, 'ro');
      mkdirSync(dir);
      const jar = join(dir, 'tla2tools.jar');
      const file = cdsArchivePath(jar, JAVA_21, '1.7.4');
      writeFileSync(file, 'garbage');
      chmodSync(dir, 0o555);
      try {
        expect(planCdsArchive(jar, JAVA_21, '1.7.4', {})).toBeNull();
        expect(existsSync(file)).toBe(true);
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );
});

describe('CPU budget', () => {
  it('reads a cgroup v2 cpu.max quota, rounding up', () => {
    expect(parseCgroupCpuMax('200000 100000\n')).toBe(2);
    expect(parseCgroupCpuMax('150000 100000')).toBe(2);
    expect(parseCgroupCpuMax('50000 100000')).toBe(1);
    expect(parseCgroupCpuMax('max 100000')).toBeNull();
    expect(parseCgroupCpuMax('')).toBeNull();
    expect(parseCgroupCpuMax('lots 100000')).toBeNull();
  });

  it('prefers FORMAL_TLC_WORKERS, then the cgroup quota, then the visible CPUs', () => {
    expect(resolveCpuBudget({ FORMAL_TLC_WORKERS: '3' }, 16, '200000 100000')).toBe(3);
    expect(resolveCpuBudget({}, 16, '200000 100000')).toBe(2);
    expect(resolveCpuBudget({}, 4, 'max 100000')).toBe(4);
    expect(resolveCpuBudget({}, 4, null)).toBe(4);
    expect(resolveCpuBudget({}, 1, '800000 100000')).toBe(1);
    expect(resolveCpuBudget({ FORMAL_TLC_WORKERS: 'auto' }, 8, null)).toBe(8);
    expect(resolveCpuBudget({ FORMAL_TLC_WORKERS: '0' }, 8, null)).toBe(8);
  });
});

describe('runScheduled', () => {
  /** Tasks that finish when the test says so, recording CPUs in use. */
  function harness(costs: number[]) {
    const release: Array<() => void> = [];
    const started: number[] = [];
    let inUse = 0;
    let peak = 0;
    const tasks = costs.map((cost, i) => ({
      cost,
      start: () =>
        new Promise<number>((resolve) => {
          started.push(i);
          inUse += cost;
          peak = Math.max(peak, inUse);
          release[i] = () => {
            inUse -= cost;
            resolve(i);
          };
        }),
    }));
    return { tasks, release, started, peak: () => peak };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  it('fills the budget with light tasks and runs a full-cost task alone', async () => {
    const h = harness([2, 2, 1, 1, 1]);
    const reported: number[] = [];
    const done = runScheduled(h.tasks, 2, (r) => reported.push(r));
    await tick();
    expect(h.started).toEqual([0]);
    h.release[0]();
    await tick();
    expect(h.started).toEqual([0, 1]);
    h.release[1]();
    await tick();
    expect(h.started).toEqual([0, 1, 2, 3]);
    // Task 3 finishes first; its result waits for task 2 so output stays in order.
    h.release[3]();
    await tick();
    expect(reported).toEqual([0, 1]);
    expect(h.started).toEqual([0, 1, 2, 3, 4]);
    h.release[2]();
    await tick();
    expect(reported).toEqual([0, 1, 2, 3]);
    h.release[4]();
    expect(await done).toEqual([0, 1, 2, 3, 4]);
    expect(reported).toEqual([0, 1, 2, 3, 4]);
    expect(h.peak()).toBe(2);
  });

  it('runs a task costing more than the budget once everything else is done', async () => {
    const h = harness([1, 5, 1]);
    const done = runScheduled(h.tasks, 2, () => {});
    await tick();
    expect(h.started).toEqual([0]);
    h.release[0]();
    await tick();
    expect(h.started).toEqual([0, 1]);
    h.release[1]();
    await tick();
    h.release[2]();
    expect(await done).toEqual([0, 1, 2]);
  });

  it('resolves at once with no tasks', async () => {
    expect(await runScheduled([], 2, () => {})).toEqual([]);
  });
});

describe('evaluateRun', () => {
  const pass = parseTlcOutput(fixture('pass'), 0);
  const invariant = parseTlcOutput(fixture('invariant-violation'), 12);
  const deadlock = parseTlcOutput(fixture('deadlock'), 11);
  const parseError = parseTlcOutput(fixture('parse-error'), 150);

  it('normal configs pass only when TLC finds nothing', () => {
    expect(evaluateRun({ expectFail: false }, pass).ok).toBe(true);
    expect(evaluateRun({ expectFail: false }, invariant)).toEqual({
      ok: false,
      message: 'violation (invariant Small): Invariant Small is violated.',
    });
    expect(evaluateRun({ expectFail: false }, deadlock).ok).toBe(false);
  });

  it('expect-fail configs pass only on a real violation', () => {
    expect(evaluateRun({ expectFail: true }, invariant).ok).toBe(true);
    expect(evaluateRun({ expectFail: true }, deadlock).ok).toBe(true);
    expect(evaluateRun({ expectFail: true }, pass)).toMatchObject({
      ok: false,
      message: expect.stringContaining('no longer catches anything'),
    });
  });

  it('a TLC error never satisfies an expect-fail config', () => {
    expect(evaluateRun({ expectFail: true }, parseError)).toEqual({
      ok: false,
      message: 'TLC error: Parsing or semantic analysis failed.',
    });
  });

  it('an evaluation failure does not satisfy an expect-fail config, whatever the exit code', () => {
    for (const code of [13, 255]) {
      const r = parseTlcOutput(fixture('action-property-eval-error'), code);
      expect(evaluateRun({ expectFail: true }, r)).toEqual({
        ok: false,
        message: 'TLC error: Evaluating action property StepOk failed.',
      });
    }
  });

  it('a false ASSUME does not satisfy an expect-fail config', () => {
    const assumption = parseTlcOutput(fixture('assumption'), 10);
    expect(evaluateRun({ expectFail: true }, assumption)).toMatchObject({
      ok: false,
      message: expect.stringContaining('mutation was never checked'),
    });
    expect(evaluateRun({ expectFail: false }, assumption).ok).toBe(false);
  });

  it('checks which invariant tripped when the config names one', () => {
    expect(evaluateRun({ expectFail: true, expectedViolation: 'Small' }, invariant).ok).toBe(true);
    expect(evaluateRun({ expectFail: true, expectedViolation: 'deadlock' }, deadlock).ok).toBe(
      true,
    );
    expect(
      evaluateRun({ expectFail: true, expectedViolation: 'InBounds' }, invariant),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('expected InBounds to be violated, got invariant Small'),
    });
  });
});

describe('verifyFormal', () => {
  beforeEach(() => {
    writeModel(root, 'counter', {
      'Counter.tla': SPEC,
      'Counter.cfg': 'INIT Init\n',
      'Counter.bad.expect-fail.cfg': '\\* expect-violation: Small\nINIT Init\n',
    });
  });

  it('exits 0 when every run behaves as expected', async () => {
    javaPresent();
    queueTlc([fixture('pass'), 0], [fixture('invariant-violation'), 12]);
    const code = await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} });
    expect(code).toBe(0);
    expect(lines).toContain('PASS counter/Counter.cfg: no violations');
    expect(lines).toContain(
      'PASS counter/Counter.bad.expect-fail.cfg: violation found as expected (invariant Small)',
    );
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2);
    const [bin, args, opts] = vi.mocked(spawn).mock.calls[0] as unknown as [
      string,
      string[],
      { cwd: string },
    ];
    expect(bin).toBe('java');
    expect(args).toContain('/cache/tla2tools.jar');
    expect(opts.cwd).toBe(join(root, 'formal', 'counter'));
  });

  it('exits 1 and prints the counterexample on a violation', async () => {
    javaPresent();
    queueTlc([fixture('invariant-violation'), 12], [fixture('invariant-violation'), 12]);
    const code = await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} });
    expect(code).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('FAIL counter/Counter.cfg: violation (invariant Small)');
    expect(out).toContain('Counterexample (formal/counter/Counter.tla):');
    expect(out).toContain('  Step 3: Increment\n    count: 1 -> 2');
    expect(out).toContain('verify:formal: 1 of 2 check(s) failed.');
  });

  it('prints the state of an initial-state violation and a stuttering ending', async () => {
    javaPresent();
    queueTlc([fixture('initial-state-violation'), 12], [fixture('temporal-stuttering'), 13]);
    expect(await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} })).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain(
      'FAIL counter/Counter.cfg: violation (invariant Small): Invariant Small is violated by the initial state:\n' +
        'Counterexample (formal/counter/Counter.tla):\n' +
        '  Step 1: Initial predicate\n    phase = "idle"\n    count = 5',
    );
    expect(out).toContain('  Step 4: stutters forever (no further action is taken)');
  });

  it('--report prints one report line after the summary, with rule descriptions', async () => {
    writeFileSync(
      join(root, 'formal', 'counter', 'Counter.tla'),
      '---- MODULE Counter ----\n\\* Small: the counter stays below 2.\nSmall == count < 2\n====\n',
    );
    javaPresent();
    queueTlc([fixture('invariant-violation'), 12], [fixture('pass'), 0]);
    const code = await verifyFormal({
      repoRoot: root,
      argv: ['--report'],
      log,
      ensureJar: fakeJar,
      env: {},
    });
    expect(code).toBe(1);
    const last = lines.at(-1)!;
    expect(lines.at(-2)).toMatch(/^verify:formal: 2 of 2 check\(s\) failed/);
    expect(last.startsWith('::formal-verify-report::')).toBe(true);
    const report = JSON.parse(last.slice('::formal-verify-report::'.length));
    expect(report).toMatchObject({ schema: 1, ok: false, problems: [] });
    expect(report.runs.map((r: { config: string; ok: boolean }) => [r.config, r.ok])).toEqual([
      ['Counter.cfg', false],
      ['Counter.bad.expect-fail.cfg', false],
    ]);
    expect(report.runs[0].descriptions).toEqual({ Small: 'the counter stays below 2.' });
    expect(report.runs[0].result.trace).toHaveLength(3);
    expect(report.runs[1]).toMatchObject({ expectedViolation: 'Small', result: { kind: 'pass' } });
  });

  it('prints no report line without --report', async () => {
    javaPresent();
    queueTlc([fixture('invariant-violation'), 12], [fixture('pass'), 0]);
    await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} });
    expect(lines.some((l) => l.includes('::formal-verify-report::'))).toBe(false);
  });

  it('exits 1 when an expect-fail config passes', async () => {
    javaPresent();
    queueTlc([fixture('pass'), 0], [fixture('pass'), 0]);
    expect(await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} })).toBe(1);
    expect(lines.join('\n')).toContain(
      'FAIL counter/Counter.bad.expect-fail.cfg: expected a violation',
    );
  });

  it('exits 1 on a deadlock and on a TLC parse error, printing the parser output', async () => {
    javaPresent();
    queueTlc([fixture('deadlock'), 11], [fixture('parse-error'), 150]);
    expect(await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} })).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('FAIL counter/Counter.cfg: violation (deadlock): Deadlock reached.');
    expect(out).toContain('FAIL counter/Counter.bad.expect-fail.cfg: TLC error');
    expect(out).toContain('***Parse Error***');
  });

  it('exits 2 with setup instructions when java is missing', async () => {
    (spawnSync as unknown as Mock).mockReturnValue({
      status: null,
      error: new Error('spawnSync java ENOENT'),
    });
    const ensureJar = vi.fn(fakeJar);
    expect(await verifyFormal({ repoRoot: root, log, ensureJar, env: {} })).toBe(2);
    expect(lines).toEqual([JAVA_MISSING_MESSAGE]);
    expect(ensureJar).not.toHaveBeenCalled();
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('rejects a Java older than TLC supports', async () => {
    javaPresent('java version "1.8.0_402"');
    expect(await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} })).toBe(2);
    expect(lines[0]).toContain('is Java 8');
  });

  it('uses JAVA_HOME when set', async () => {
    javaPresent();
    queueTlc([fixture('pass'), 0], [fixture('invariant-violation'), 12]);
    await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: { JAVA_HOME: '/opt/jre' } });
    expect(vi.mocked(spawnSync).mock.calls[0][0]).toBe('/opt/jre/bin/java');
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe('/opt/jre/bin/java');
  });

  it('exits 2 when the jar cannot be fetched or verified', async () => {
    javaPresent();
    const ensureJar = async () => {
      throw new Error('tla2tools.jar checksum mismatch');
    };
    expect(await verifyFormal({ repoRoot: root, log, ensureJar, env: {} })).toBe(2);
    expect(lines).toEqual(['tla2tools.jar checksum mismatch']);
  });

  it('fails a malformed model directory even when the other runs pass', async () => {
    writeModel(root, 'empty', { 'notes.md': '' });
    javaPresent();
    queueTlc([fixture('pass'), 0], [fixture('invariant-violation'), 12]);
    expect(await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} })).toBe(1);
    expect(lines).toContain('FAIL formal/empty: no .cfg files, so nothing would be checked');
  });

  it('--model limits the run and an unknown model is a usage error', async () => {
    writeModel(root, 'other', { 'O.tla': SPEC, 'O.cfg': '' });
    javaPresent();
    queueTlc([fixture('pass'), 0]);
    expect(
      await verifyFormal({
        repoRoot: root,
        argv: ['--model', 'other'],
        log,
        ensureJar: fakeJar,
        env: {},
      }),
    ).toBe(0);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    expect(
      await verifyFormal({
        repoRoot: root,
        argv: ['--model=nope'],
        log,
        ensureJar: fakeJar,
        env: {},
      }),
    ).toBe(2);
    expect(
      await verifyFormal({ repoRoot: root, argv: ['--bogus'], log, ensureJar: fakeJar, env: {} }),
    ).toBe(2);
  });

  it('runs every must-pass config before the mutation checks, which get one worker each', async () => {
    writeModel(root, 'other', {
      'Other.tla': SPEC,
      'Other.cfg': '',
      'Other.bad.expect-fail.cfg': '\\* expect-violation: Small\n',
    });
    javaPresent();
    queueTlc(
      [fixture('pass'), 0],
      [fixture('pass'), 0],
      [fixture('invariant-violation'), 12],
      [fixture('invariant-violation'), 12],
    );
    const code = await verifyFormal({
      repoRoot: root,
      log,
      ensureJar: fakeJar,
      env: { FORMAL_TLC_WORKERS: '2' },
    });
    expect(code).toBe(0);
    const calls = vi.mocked(spawn).mock.calls as unknown as Array<[string, string[]]>;
    const order = calls.map(([, args]) => [args.at(-2), args[args.indexOf('-workers') + 1]]);
    expect(order).toEqual([
      ['Counter.cfg', '2'],
      ['Other.cfg', '2'],
      ['Counter.bad.expect-fail.cfg', '1'],
      ['Other.bad.expect-fail.cfg', '1'],
    ]);
    expect(lines.filter((l) => /^(PASS|FAIL) /.test(l))).toEqual([
      'PASS counter/Counter.cfg: no violations',
      'PASS other/Other.cfg: no violations',
      'PASS counter/Counter.bad.expect-fail.cfg: violation found as expected (invariant Small)',
      'PASS other/Other.bad.expect-fail.cfg: violation found as expected (invariant Small)',
    ]);
    expect(lines.at(-1)).toBe(
      'verify:formal: 4 run(s) across 2 model(s) behaved as expected (TLC v1.7.4).',
    );
  });

  describe('with a CDS archive', () => {
    let jarDir: string;
    const jarInRoot = async () => join(jarDir, 'tla2tools-1.7.4.jar');

    /** Replays TLC output; a creating launch writes the archive like the JVM does at exit. */
    function queueTlcWritingArchive(dump: boolean, ...runs: Array<[string, number]>) {
      for (const [output, code] of runs) {
        (spawn as unknown as Mock).mockImplementationOnce((_bin: string, args: string[]) => {
          const p = new FakeProc();
          setImmediate(() => {
            const file = args.find((a) => a.startsWith('-XX:SharedArchiveFile='))?.split('=')[1];
            if (dump && file && args.includes('-XX:+AutoCreateSharedArchive')) {
              writeFileSync(file, ARCHIVE_MAGIC);
            }
            p.stdout.emit('data', Buffer.from(output));
            p.emit('close', dump ? code : 1);
          });
          return p;
        });
      }
    }

    beforeEach(() => {
      jarDir = join(root, '.cache', 'formal');
      mkdirSync(jarDir, { recursive: true });
    });

    it('creates the archive in the first run, alone, and maps it in every later run', async () => {
      javaPresent();
      queueTlcWritingArchive(true, [fixture('pass'), 0], [fixture('invariant-violation'), 12]);
      const code = await verifyFormal({ repoRoot: root, log, ensureJar: jarInRoot, env: {} });
      expect(code).toBe(0);
      const calls = vi.mocked(spawn).mock.calls as unknown as Array<[string, string[]]>;
      // The JVM writes to a temp name that is renamed once the run exits.
      expect(calls[0][1].find((a) => a.startsWith('-XX:SharedArchiveFile='))).toMatch(
        /\.jsa\.\d+\.tmp$/,
      );
      expect(calls[0][1]).toContain('-XX:+AutoCreateSharedArchive');
      expect(calls[1][1]).not.toContain('-XX:+AutoCreateSharedArchive');
      const archive = calls[1][1].find((a) => a.startsWith('-XX:SharedArchiveFile='));
      expect(archive).toBe(
        `-XX:SharedArchiveFile=${cdsArchivePath(join(jarDir, 'tla2tools-1.7.4.jar'), JAVA_PRESENT, '1.7.4')}`,
      );
      expect(readdirSync(jarDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('reruns the creating config without the archive when the dump fails', async () => {
      javaPresent();
      // The failed dump turns the exit code into 1; the plain rerun gives the real result.
      queueTlcWritingArchive(false, [fixture('pass'), 0]);
      queueTlc([fixture('pass'), 0], [fixture('invariant-violation'), 12]);
      const code = await verifyFormal({ repoRoot: root, log, ensureJar: jarInRoot, env: {} });
      expect(code).toBe(0);
      const calls = vi.mocked(spawn).mock.calls as unknown as Array<[string, string[]]>;
      expect(calls).toHaveLength(3);
      expect(calls[1][1].join(' ')).not.toMatch(/SharedArchive/);
      expect(calls[2][1].join(' ')).not.toMatch(/SharedArchive/);
      expect(lines).toContain('PASS counter/Counter.cfg: no violations');
    });

    it('launches exactly as before on a JDK without AutoCreateSharedArchive', async () => {
      javaPresent('openjdk version "17.0.9" 2023-10-17');
      queueTlc([fixture('pass'), 0], [fixture('invariant-violation'), 12]);
      expect(await verifyFormal({ repoRoot: root, log, ensureJar: jarInRoot, env: {} })).toBe(0);
      const calls = vi.mocked(spawn).mock.calls as unknown as Array<[string, string[]]>;
      for (const [, args] of calls) expect(args.join(' ')).not.toMatch(/SharedArchive|cds/);
    });
  });

  it('--list prints the runs without starting java', async () => {
    expect(
      await verifyFormal({ repoRoot: root, argv: ['--list'], log, ensureJar: fakeJar, env: {} }),
    ).toBe(0);
    expect(lines).toEqual([
      'counter/Counter.cfg',
      'counter/Counter.bad.expect-fail.cfg (expect-fail)',
    ]);
    expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
  });

  it('fails when there is nothing to verify', async () => {
    rmSync(join(root, 'formal'), { recursive: true });
    expect(await verifyFormal({ repoRoot: root, log, ensureJar: fakeJar, env: {} })).toBe(1);
  });
});
