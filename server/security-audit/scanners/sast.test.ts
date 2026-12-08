import '../../test/setup.js';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runScannerMock, toolVersionMock } = vi.hoisted(() => ({
  runScannerMock: vi.fn(),
  toolVersionMock: vi.fn(),
}));

vi.mock('../scanner-exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../scanner-exec.js')>()),
  runScanner: runScannerMock,
}));
vi.mock('../tool-runner.js', () => ({ toolVersion: toolVersionMock }));

import {
  SAST_EXCLUDES,
  SAST_RULES_DIR,
  SOC2_CHANGE_MANAGEMENT,
  SastScanError,
  createSastScanner,
  incompletePathsOf,
  listExportFiles,
  warnedPathsOf,
  mapOpengrepReport,
  normalizeCode,
  ruleIdFromCheckId,
  sastFingerprint,
  sastSeverity,
  type OpengrepReport,
  type OpengrepResult,
} from './sast.js';
import { SECURITY_SCAN_SCHEMA, createScanFindingsStore } from '../scan-findings-store.js';
import type { ScanRunResult } from '../scan-types.js';

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__');

const RUN_TS = (pad = '') =>
  `import { exec } from 'child_process';\n${pad}export function run(name: string) {\n  exec(\`git log \${name}\`);\n}\n`;
const AGENT_TS = `import https from 'https';\nexport const a = new https.Agent({ rejectUnauthorized: false });\n`;

function exportTree(tree: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sast-export-'));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** Point a result at the `nth` `needle` in `text`: line, byte offsets and printed line, as Opengrep does. */
function locate(entry: OpengrepResult, text: string, needle: string, nth = 0): OpengrepResult {
  let at = -1;
  for (let i = 0; i <= nth; i++) at = text.indexOf(needle, at + 1);
  if (at < 0) throw new Error(`needle not in text: ${needle}`);
  const start = Buffer.byteLength(text.slice(0, at));
  const line = text.slice(0, at).split('\n').length;
  return {
    ...entry,
    start: { ...entry.start, line, offset: start },
    end: { ...entry.end, line, offset: start + Buffer.byteLength(needle) },
    extra: { ...entry.extra, lines: text.split('\n')[line - 1] },
  };
}

function fixture(): OpengrepReport {
  return JSON.parse(readFileSync(path.join(FIXTURE, 'opengrep-report.json'), 'utf8'));
}

const EXEC = 'exec(`git log ${name}`)';

/** The fixture report placed on a tree with `runTs` as src/run.ts and `execHits` exec matches. */
function scanOf(runTs: string, execHits = 1) {
  const workdir = exportTree({ 'src/run.ts': runTs, 'src/agent.ts': AGENT_TS });
  const base = fixture();
  const [execHit, tlsHit] = base.results!;
  const results = [
    ...Array.from({ length: execHits }, (_, i) => locate(execHit!, runTs, EXEC, i)),
    locate(tlsHit!, AGENT_TS, 'rejectUnauthorized: false'),
  ];
  return { workdir, report: { ...base, results } };
}

beforeEach(() => {
  runScannerMock.mockReset();
  toolVersionMock.mockReset().mockResolvedValue('2.1.0');
});

describe('mapOpengrepReport', () => {
  it('maps rule, path, line, severity, title, description, controls and snippet', async () => {
    const { workdir, report } = scanOf(RUN_TS());
    const findings = await mapOpengrepReport(report, workdir);
    expect(
      findings.map((f) => [f.ruleId, f.filePath, f.line, f.severity, f.title, f.snippet]),
    ).toEqual([
      [
        'js-tls-reject-unauthorized-false',
        'src/agent.ts',
        2,
        'high',
        'TLS verification disabled in src/agent.ts',
        'export const a = new https.Agent({ rejectUnauthorized: false });',
      ],
      [
        'js-command-injection-exec',
        'src/run.ts',
        3,
        'critical',
        'Command injection in src/run.ts',
        'exec(`git log ${name}`);',
      ],
    ]);
    expect(findings[1]!.description).toBe(
      'A shell command is built from a non-constant value. (CWE-78) Fix: Use execFile with an argument array.',
    );
    expect(findings[0]!.controls).toEqual(['SOC2-CC6.7', SOC2_CHANGE_MANAGEMENT]);
    expect(findings[1]!.fingerprint).toBe(
      sastFingerprint('src/run.ts', 'js-command-injection-exec', 'exec(`git log ${name}`)', 0),
    );
  });

  it('keeps the fingerprint when the code only moves', async () => {
    const before = scanOf(RUN_TS());
    const after = scanOf(RUN_TS('// a comment\n\n\n'));
    const a = await mapOpengrepReport(before.report, before.workdir);
    const b = await mapOpengrepReport(after.report, after.workdir);
    expect(b.map((f) => f.fingerprint)).toEqual(a.map((f) => f.fingerprint));
    expect(b[1]!.line).toBe(a[1]!.line! + 3);
  });

  it('gives a reformatted match a new fingerprint, so a dismissal does not carry over', async () => {
    const tight = scanOf(RUN_TS());
    const a = await mapOpengrepReport(tight.report, tight.workdir);
    const loose = scanOf(RUN_TS());
    const report = structuredClone(loose.report);
    // The same call spread over lines: Opengrep's match spans the whole call.
    const spread = RUN_TS().replace(EXEC, 'exec(\n    `git log ${name}`\n  )');
    writeFileSync(path.join(loose.workdir, 'src/run.ts'), spread);
    const at = Buffer.byteLength(spread.slice(0, spread.indexOf('exec(')));
    report.results![0]!.start!.offset = at;
    report.results![0]!.end!.offset = at + Buffer.byteLength('exec(\n    `git log ${name}`\n  )');
    const b = await mapOpengrepReport(report, loose.workdir);
    expect(b[1]!.fingerprint).not.toBe(a[1]!.fingerprint);
  });

  it('changes the fingerprint when the matched code changes', async () => {
    const base = scanOf(RUN_TS());
    const a = await mapOpengrepReport(base.report, base.workdir);
    // Same length and location, different code.
    writeFileSync(path.join(base.workdir, 'src/run.ts'), RUN_TS().replace('git log', 'git rm '));
    const b = await mapOpengrepReport(base.report, base.workdir);
    expect(b[1]!.fingerprint).not.toBe(a[1]!.fingerprint);
  });

  it('tells identical matches in one file apart by occurrence', async () => {
    const twice = `${RUN_TS()}export function again(name: string) {\n  exec(\`git log \${name}\`);\n}\n`;
    const { workdir, report } = scanOf(twice, 2);
    const findings = (await mapOpengrepReport(report, workdir)).filter(
      (f) => f.filePath === 'src/run.ts',
    );
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.fingerprint)).toEqual([
      sastFingerprint('src/run.ts', 'js-command-injection-exec', EXEC, 0),
      sastFingerprint('src/run.ts', 'js-command-injection-exec', EXEC, 1),
    ]);
  });

  it('refuses a result whose code the export does not hold, instead of hashing other text', async () => {
    const { workdir, report } = scanOf(RUN_TS());
    const missing = exportTree({ 'src/agent.ts': AGENT_TS });
    await expect(mapOpengrepReport(report, missing)).rejects.toThrow(/does not hold/);
    const beyond = structuredClone(report);
    beyond.results![0]!.end!.offset = 10_000;
    await expect(mapOpengrepReport(beyond, workdir)).rejects.toThrow(SastScanError);
  });

  it('does not follow a symlink out of the export', async () => {
    const outside = exportTree({ 'secret.ts': 'TOP SECRET LINE\n'.repeat(5) });
    const { workdir, report } = scanOf(RUN_TS());
    symlinkSync(path.join(outside, 'secret.ts'), path.join(workdir, 'src/link.ts'));
    const linked = { ...report.results![0]!, path: 'src/link.ts' };
    // Not read through the link: the result is refused, nothing of the target is used.
    const err = await mapOpengrepReport({ ...report, results: [linked] }, workdir).catch((e) => e);
    expect(err).toBeInstanceOf(SastScanError);
    expect(String(err.message)).not.toContain('TOP SECRET');
  });

  it('caps the snippet at 300 characters', async () => {
    const long = `import { exec } from 'child_process';\nexport function run(name: string) {\n  exec(\`git log \${name}\`); ${'x'.repeat(500)}\n}\n`;
    const { workdir, report } = scanOf(long);
    const findings = await mapOpengrepReport(report, workdir);
    expect(findings[1]!.snippet!.length).toBe(301);
  });

  it('refuses a report with an engine error, but not per-file warnings', async () => {
    const { workdir, report } = scanOf(RUN_TS());
    await expect(mapOpengrepReport(report, workdir)).resolves.toHaveLength(2);
    const broken = {
      ...report,
      errors: [{ level: 'error', type: 'Rule parse error', message: 'bad rule' }],
    };
    await expect(mapOpengrepReport(broken, workdir)).rejects.toThrow(SastScanError);
    await expect(mapOpengrepReport([], workdir)).rejects.toThrow(/not a JSON object/);
    await expect(mapOpengrepReport({ errors: [] }, workdir)).rejects.toThrow(/no results/);
    await expect(mapOpengrepReport({ results: [{ path: 'a.ts' }] }, workdir)).rejects.toThrow(
      /no rule id/,
    );
  });
});

describe('incomplete files', () => {
  const partial = {
    results: [],
    errors: [
      { level: 'warn', type: 'Syntax error', path: './src/broken.ts', message: 'x' },
      {
        level: 'warn',
        type: ['PartialParsing', [{ path: 'src/half.ts' }]],
        path: 'src/half.ts',
        message: 'x',
      },
    ],
    paths: { scanned: ['src/broken.ts', 'src/half.ts', 'src/ok.ts'] },
  };
  const exportFiles = ['src/broken.ts', 'src/half.ts', 'src/ok.ts', 'src/huge.ts', 'README.md'];

  it('counts every file the engine did not read, plus files it warned about', () => {
    expect(incompletePathsOf(partial, exportFiles)).toEqual([
      'README.md',
      'src/broken.ts',
      'src/half.ts',
      'src/huge.ts',
    ]);
    expect(warnedPathsOf({ results: [] })).toEqual([]);
  });

  it('refuses a report that does not list the scanned files', () => {
    expect(() => incompletePathsOf({ results: [], errors: [] }, exportFiles)).toThrow(
      /scanned files/,
    );
    expect(() => incompletePathsOf({ results: [], paths: { scanned: [1] } }, [])).toThrow(
      SastScanError,
    );
  });

  it('refuses errors that name no file, at any level', async () => {
    const noPath = { results: [], errors: [{ level: 'warn', type: 'Timeout', message: 'x' }] };
    expect(() => warnedPathsOf(noPath)).toThrow(SastScanError);
    await expect(mapOpengrepReport(noPath, '/tmp')).rejects.toThrow(/whole scan/);
    const fatalWithPath = {
      results: [],
      errors: [{ level: 'error', type: 'Rule parse error', path: 'rules.yaml' }],
    };
    await expect(mapOpengrepReport(fatalWithPath, '/tmp')).rejects.toThrow(SastScanError);
  });

  it('lists export files without following symlinks', async () => {
    const outside = exportTree({ 'secret.ts': 'x' });
    const dir = exportTree({ 'a.ts': 'x', 'sub/b.py': 'y' });
    symlinkSync(outside, path.join(dir, 'linked'));
    expect((await listExportFiles(dir)).sort()).toEqual(['a.ts', 'sub/b.py']);
  });

  it('keeps an existing finding open when its file grows past the engine size limit', async () => {
    const db = new Database(':memory:');
    db.exec(SECURITY_SCAN_SCHEMA);
    const store = createScanFindingsStore(db);
    const record = (result: ScanRunResult, at: number) =>
      store.recordRun({
        projectId: 'p',
        scanner: 'opengrep',
        category: 'code',
        startedAt: at,
        finishedAt: at,
        result,
      });
    const scanner = createSastScanner();

    // First scan: src/run.ts is read and has a finding.
    const first = scanOf(RUN_TS());
    runScannerMock.mockResolvedValueOnce({
      ok: true,
      json: { ...first.report, paths: { scanned: ['src/run.ts', 'src/agent.ts'] } },
      exitCode: 0,
      stderr: '',
      skipped: [],
    });
    record(await scanner.run({ projectId: 'p', ref: 'r', workdir: first.workdir }), 1);
    expect(store.listFindings('p', { status: 'open' })).toHaveLength(2);

    // Second scan: src/run.ts is now over the limit, so Opengrep leaves it out
    // of paths.scanned with no error and no result. agent.ts was fixed.
    const grown = exportTree({
      'src/run.ts': RUN_TS() + `// ${'x'.repeat(1_100_000)}\n`,
      'src/agent.ts': 'export {};\n',
    });
    runScannerMock.mockResolvedValueOnce({
      ok: true,
      json: { results: [], errors: [], paths: { scanned: ['src/agent.ts'] } },
      exitCode: 0,
      stderr: '',
      skipped: [],
    });
    const second = await scanner.run({ projectId: 'p', ref: 'r', workdir: grown });
    expect(second.incompletePaths).toEqual(['src/run.ts']);
    record(second, 2);
    const status = Object.fromEntries(store.listFindings('p').map((f) => [f.file_path, f.status]));
    expect(status).toEqual({ 'src/run.ts': 'open', 'src/agent.ts': 'fixed' });
  });
});

describe('normalizeCode', () => {
  const fp = (file: string, code: string) => sastFingerprint(file, 'r', code, 0);

  it('keeps operator token boundaries apart', () => {
    expect(fp('a.ts', 'eval(a + ++b)')).not.toBe(fp('a.ts', 'eval(a++ + b)'));
    expect(fp('a.ts', 'eval(a - -b)')).not.toBe(fp('a.ts', 'eval(a--b)'));
    expect(fp('a.ts', 'new Function(a)')).not.toBe(fp('a.ts', 'newFunction(a)'));
  });

  it('keeps statement and block boundaries apart', () => {
    expect(fp('a.ts', 'return\nexec(x)')).not.toBe(fp('a.ts', 'return exec(x)'));
    const inLoop = 'for c in cmds:\n    log(c)\n    os.system(c)';
    const afterLoop = 'for c in cmds:\n    log(c)\nos.system(c)';
    expect(fp('a.py', inLoop)).not.toBe(fp('a.py', afterLoop));
  });

  it('keeps literal content, whitespace included', () => {
    expect(fp('a.ts', 'exec(`ec ho ${name}`)')).not.toBe(fp('a.ts', 'exec(`echo ${name}`)'));
    expect(fp('a.ts', 'run("a  b")')).not.toBe(fp('a.ts', 'run("a b")'));
    expect(fp('a.ts', 'x.replace(/a b/, y)')).not.toBe(fp('a.ts', 'x.replace(/ab/, y)'));
  });

  it('only folds line endings', () => {
    expect(normalizeCode('exec(\r\n  x\r)')).toBe('exec(\n  x\n)');
    expect(fp('a.ts', 'exec(\r\n  x\r\n)')).toBe(fp('a.ts', 'exec(\n  x\n)'));
    expect(normalizeCode('a +  b\t')).toBe('a +  b\t');
  });

  it('keeps paths that differ only by a backslash apart', async () => {
    const report = (file: string) => ({
      results: [
        {
          check_id: 'js-eval-dynamic',
          path: file,
          start: { line: 1, offset: 0 },
          end: { line: 1, offset: 7 },
          extra: { lines: 'eval(x)', metadata: {} },
        },
      ],
    });
    const workdir = exportTree({ 'a\\b.ts': 'eval(x)\n', 'a/b.ts': 'eval(x)\n' });
    const [a] = await mapOpengrepReport(report('a\\b.ts'), workdir);
    const [b] = await mapOpengrepReport(report('a/b.ts'), workdir);
    expect(a!.filePath).toBe('a\\b.ts');
    expect(a!.fingerprint).not.toBe(b!.fingerprint);
  });
});

describe('helpers', () => {
  it('strips the config path prefix from rule ids', () => {
    expect(ruleIdFromCheckId('tmp.x.rules.opengrep.js-eval-dynamic')).toBe('js-eval-dynamic');
    expect(ruleIdFromCheckId('js-eval-dynamic')).toBe('js-eval-dynamic');
  });

  it('uses the pack severity, else the engine level', () => {
    expect(sastSeverity({ severity: 'critical' }, 'WARNING')).toBe('critical');
    expect(sastSeverity({ severity: 'bogus' }, 'ERROR')).toBe('high');
    expect(sastSeverity({}, 'WARNING')).toBe('medium');
    expect(sastSeverity({}, 'INFO')).toBe('low');
    expect(sastSeverity({}, undefined)).toBe('unknown');
  });
});

describe('createSastScanner', () => {
  it('runs opengrep with only the bundled rules and the excludes', async () => {
    const { workdir, report } = scanOf(RUN_TS());
    runScannerMock.mockResolvedValue({
      ok: true,
      json: report,
      exitCode: 0,
      stderr: '',
      skipped: [],
    });
    const scanner = createSastScanner({ bin: '/opt/opengrep' });
    expect(scanner.category).toBe('code');
    expect(scanner.scanner).toBe('opengrep');
    const out = await scanner.run({ projectId: 'p', ref: 'main', workdir });
    expect(out.findings).toHaveLength(2);
    expect(out.toolVersion).toBe('2.1.0');
    expect(runScannerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: 'opengrep',
        bin: '/opt/opengrep',
        target: workdir,
        rulesPaths: [SAST_RULES_DIR],
      }),
    );
    const { excludes } = runScannerMock.mock.calls[0]![0] as { excludes: string[] };
    for (const name of ['node_modules', 'vendor', 'dist', '*.min.js', 'fixtures', 'tests', 'e2e']) {
      expect(excludes).toContain(name);
    }
    expect(excludes).toEqual([...SAST_EXCLUDES]);
    expect(toolVersionMock).toHaveBeenCalledWith('/opt/opengrep', ['--version']);
  });

  it('reports unavailable without a binary or without an export', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'unavailable', message: 'ENOENT' });
    const scanner = createSastScanner();
    await expect(scanner.run({ projectId: 'p', ref: 'r', workdir: '/tmp' })).resolves.toEqual({
      findings: [],
      unavailable: 'opengrep not installed',
    });
    await expect(scanner.run({ projectId: 'p', ref: 'r' })).resolves.toEqual({
      findings: [],
      unavailable: 'no repo export to scan',
    });
  });

  it('throws a typed error on timeout or unparseable output', async () => {
    const scanner = createSastScanner();
    for (const reason of ['timeout', 'failed', 'output_too_large'] as const) {
      runScannerMock.mockResolvedValueOnce({ ok: false, reason, message: `opengrep ${reason}` });
      const err = await scanner.run({ projectId: 'p', ref: 'r', workdir: '/tmp' }).catch((e) => e);
      expect(err).toBeInstanceOf(SastScanError);
      expect(err.reason).toBe(reason);
    }
  });
});
