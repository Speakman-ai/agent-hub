/**
 * Runs the bundled rule pack against the real Opengrep binary: the rule
 * test cases in `rules/opengrep/tests` (`// ruleid:` must match, `// ok:`
 * must not), and one scan through the scanner to check the mapping on the
 * engine's own output. Skipped where Opengrep is not installed (it is in the
 * server image; point OPENGREP_BIN at the pinned build to run it elsewhere).
 */
import '../../test/setup.js';
import { execFile } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { describe, expect, it } from 'vitest';
import config from '../../config.js';
import { OPENGREP_OFFLINE_ENV } from '../scanner-exec.js';
import { SAST_RULES_DIR, createSastScanner } from './sast.js';

const run = promisify(execFile);

interface TestReport {
  results: Record<string, { checks: Record<string, { passed: boolean; matches: unknown }> }>;
  config_missing_tests: string[];
  config_with_errors: unknown[];
}

describe.skipIf(!existsSync(config.opengrepBin))('SAST rule pack (real opengrep)', () => {
  it('passes every rule test case', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'og-home-'));
    const { stdout } = await run(
      config.opengrepBin,
      ['scan', '--test', '--json', '--config', SAST_RULES_DIR, path.join(SAST_RULES_DIR, 'tests')],
      {
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, ...OPENGREP_OFFLINE_ENV },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      },
    ).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }));
    const report = JSON.parse(stdout) as TestReport;
    expect(report.config_with_errors).toEqual([]);
    expect(report.config_missing_tests).toEqual([]);
    const failed = Object.values(report.results).flatMap((file) =>
      Object.entries(file.checks)
        .filter(([, check]) => !check.passed)
        .map(([id, check]) => ({ id, matches: check.matches })),
    );
    expect(failed).toEqual([]);
    const ids = Object.values(report.results).flatMap((file) => Object.keys(file.checks));
    expect(ids.length).toBeGreaterThanOrEqual(22);
  }, 180_000);

  it('scans a tree, skipping excluded paths, with fingerprints that survive a line shift', async () => {
    const vulnerable = (pad: string) =>
      `import { execSync } from 'child_process';\n${pad}export const run = (n: string) => execSync('ls ' + n);\n`;
    const tree = (pad: string) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'sast-real-'));
      for (const rel of ['src', 'node_modules/dep', 'tests']) {
        mkdirSync(path.join(dir, rel), { recursive: true });
      }
      writeFileSync(path.join(dir, 'src/run.ts'), vulnerable(pad));
      writeFileSync(path.join(dir, 'src/run.test.ts'), vulnerable(''));
      writeFileSync(path.join(dir, 'node_modules/dep/index.ts'), vulnerable(''));
      writeFileSync(path.join(dir, 'tests/run.ts'), vulnerable(''));
      return dir;
    };
    const scanner = createSastScanner();
    const a = await scanner.run({ projectId: 'p', ref: 'r', workdir: tree('') });
    const b = await scanner.run({ projectId: 'p', ref: 'r', workdir: tree('\n\n// moved\n') });
    expect(a.findings.map((f) => [f.ruleId, f.filePath, f.line, f.severity])).toEqual([
      ['js-command-injection-exec', 'src/run.ts', 2, 'critical'],
    ]);
    expect(a.findings[0]!.snippet).toBe("export const run = (n: string) => execSync('ls ' + n);");
    expect(b.findings[0]!.line).toBe(5);
    expect(b.findings[0]!.fingerprint).toBe(a.findings[0]!.fingerprint);
    expect(a.toolVersion).toMatch(/\d+\.\d+/);
  }, 180_000);

  it('reports a file over the engine size limit as incomplete, not clean', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sast-real-big-'));
    const code =
      "import { execSync } from 'child_process';\nexport const run = (n: string) => execSync('ls ' + n);\n";
    writeFileSync(path.join(dir, 'small.ts'), code);
    writeFileSync(path.join(dir, 'big.ts'), `${code}// ${'x'.repeat(1_100_000)}\n`);
    const out = await createSastScanner().run({ projectId: 'p', ref: 'r', workdir: dir });
    expect(out.findings.map((f) => f.filePath)).toEqual(['small.ts']);
    expect(out.incompletePaths).toEqual(['big.ts']);
  }, 180_000);
});
