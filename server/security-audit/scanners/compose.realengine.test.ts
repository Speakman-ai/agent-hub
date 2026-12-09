/**
 * Runs the compose rule pack against the real Opengrep binary: the rule test
 * cases in `rules/opengrep-compose/tests` (`# ruleid:` must match, `# ok:`
 * must not), and one scan through the scanner over the compose fixture.
 * Skipped where Opengrep is not installed (it is in the server image).
 */
import '../../test/setup.js';
import { execFile } from 'child_process';
import { cpSync, existsSync, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { describe, expect, it } from 'vitest';
import config from '../../config.js';
import { OPENGREP_OFFLINE_ENV } from '../scanner-exec.js';
import { COMPOSE_RULES_DIR, createComposeScanner } from './compose.js';

const run = promisify(execFile);
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__');

interface TestReport {
  results: Record<string, { checks: Record<string, { passed: boolean; matches: unknown }> }>;
  config_missing_tests: string[];
  config_with_errors: unknown[];
}

describe.skipIf(!existsSync(config.opengrepBin))('compose rule pack (real opengrep)', () => {
  it('passes every rule test case', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'og-home-'));
    const { stdout } = await run(
      config.opengrepBin,
      [
        'scan',
        '--test',
        '--json',
        '--config',
        COMPOSE_RULES_DIR,
        path.join(COMPOSE_RULES_DIR, 'tests'),
      ],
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
    expect(ids.sort()).toEqual([
      'compose-dangerous-capability',
      'compose-docker-socket-mount',
      'compose-environment-secret',
      'compose-host-network',
      'compose-host-pid',
      'compose-privileged',
    ]);
  }, 180_000);

  it('scans compose files only and masks literal secrets', async () => {
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'compose-real-'));
    cpSync(path.join(FIXTURE, 'compose'), workdir, { recursive: true });
    const res = await createComposeScanner().run({ projectId: 'p', ref: 'r', workdir });
    expect(res.unavailable).toBeUndefined();
    expect(new Set(res.findings.map((f) => f.filePath))).toEqual(
      new Set(['compose.override.yaml', 'deploy/docker-compose.yml']),
    );
    expect(res.findings).toHaveLength(16);
    expect(JSON.stringify(res.findings)).not.toContain('changeme-literal');
    expect(res.incompletePaths).toBeUndefined();
  }, 180_000);

  it('keeps a secret on a flow-style line out of the other findings', async () => {
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'compose-real-flow-'));
    cpSync(path.join(FIXTURE, 'compose-flow'), workdir, { recursive: true });
    const res = await createComposeScanner().run({ projectId: 'p', ref: 'r', workdir });
    expect(res.findings.map((f) => f.ruleId).sort()).toEqual([
      'compose-dangerous-capability',
      'compose-docker-socket-mount',
      'compose-environment-secret',
      'compose-privileged',
    ]);
    expect(JSON.stringify(res.findings)).not.toContain('literal-secret');
  }, 180_000);
});
