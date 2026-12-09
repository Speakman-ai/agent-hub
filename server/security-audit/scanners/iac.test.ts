import '../../test/setup.js';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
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
  IAC_SEVERITY_FLOOR,
  IAC_SKIP_DIRS,
  IacScanError,
  SOC2_CHANGE_MANAGEMENT,
  controlMapFromSpecs,
  createIacScanner,
  loadControlMap,
  mapTrivyReport,
  trivySeveritiesFrom,
  trivySeverity,
  type TrivyReport,
} from './iac.js';
import { buildScannerArgs, trivyOfflineArgs } from '../scanner-exec.js';

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__');

function fixture(): TrivyReport {
  return JSON.parse(readFileSync(path.join(FIXTURE, 'trivy-config-report.json'), 'utf8'));
}

function ok(json: unknown, skipped: Array<{ path: string; reason: string }> = []) {
  return { ok: true, json, exitCode: 0, stderr: '', skipped };
}

const workdir = () => mkdtempSync(path.join(os.tmpdir(), 'iac-export-'));

/** A Trivy cache dir holding the given compliance spec files. */
function cacheWith(specs: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'iac-cache-'));
  const specDir = path.join(dir, 'policy', 'content', 'specs', 'compliance');
  mkdirSync(specDir, { recursive: true });
  for (const [file, text] of Object.entries(specs)) writeFileSync(path.join(specDir, file), text);
  return dir;
}

beforeEach(() => {
  runScannerMock.mockReset();
  toolVersionMock.mockReset();
  toolVersionMock.mockResolvedValue('Version: 0.76.2');
});

describe('mapTrivyReport', () => {
  it('keeps failed HIGH and CRITICAL checks and maps their fields', () => {
    const findings = mapTrivyReport(fixture());
    expect(findings.map((f) => f.ruleId)).toEqual(['DS-0002', 'AWS-0086']);

    const [docker, s3] = findings;
    expect(docker).toMatchObject({
      severity: 'high',
      title: "Image user should not be 'root' in infra/Dockerfile",
      filePath: 'infra/Dockerfile',
      controls: [SOC2_CHANGE_MANAGEMENT],
    });
    expect(docker.line).toBeUndefined();
    expect(docker.resource).toBeUndefined();
    expect(docker.description).toContain('Specify at least 1 USER command');
    expect(docker.description).toContain("Fix: Add 'USER <non root user name>'");
    expect(docker.description).toContain('https://avd.aquasec.com/misconfig/ds-0002');

    expect(s3).toMatchObject({
      severity: 'high',
      filePath: 'infra/main.tf',
      line: 12,
      resource: 'aws_s3_bucket.public',
    });
    expect(s3.description).toContain('(lines 12-15)');
    expect(s3.description).toContain('Fix: Enable blocking any PUT calls');
    expect(s3.snippet).toContain('acl    = "public-read"');
    expect(s3.title).toBe('S3 Access block should block public ACL in infra/main.tf');
    expect(s3.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('drops MEDIUM/LOW failures and PASS entries', () => {
    const ids = mapTrivyReport(fixture()).map((f) => f.ruleId);
    expect(ids).not.toContain('AWS-0089');
    expect(ids).not.toContain('DS-0026');
    expect(ids).not.toContain('AWS-0092');
    expect(IAC_SEVERITY_FLOOR).toBe('high');
    expect(trivySeveritiesFrom(IAC_SEVERITY_FLOOR)).toEqual(['HIGH', 'CRITICAL']);
    expect(mapTrivyReport(fixture(), new Map(), 'medium').map((f) => f.ruleId)).toContain(
      'AWS-0089',
    );
  });

  it('keeps fingerprints stable when lines shift above a finding', () => {
    const base = fixture();
    const shifted = fixture();
    const s3 = shifted.Results![1].Misconfigurations![0].CauseMetadata!;
    s3.StartLine = 40;
    s3.EndLine = 43;
    for (const [i, l] of s3.Code!.Lines!.entries()) l.Number = 40 + i;
    const fp = (r: TrivyReport) =>
      Object.fromEntries(mapTrivyReport(r).map((f) => [f.ruleId, f.fingerprint]));
    expect(fp(shifted)).toEqual(fp(base));
    expect(mapTrivyReport(shifted)[1].line).toBe(40);
  });

  it('tells identical causes in one file apart and separates resources', () => {
    const report: TrivyReport = {
      Results: [
        {
          Target: 'Dockerfile',
          Misconfigurations: [3, 9].map((n) => ({
            ID: 'DS-0029',
            Severity: 'HIGH',
            Status: 'FAIL',
            CauseMetadata: {
              StartLine: n,
              Code: { Lines: [{ Number: n, Content: 'RUN apt-get install curl', IsCause: true }] },
            },
          })),
        },
      ],
    };
    const fps = mapTrivyReport(report).map((f) => f.fingerprint);
    expect(new Set(fps).size).toBe(2);
  });

  it('treats a report with no results as a clean scan', () => {
    expect(mapTrivyReport({ SchemaVersion: 2, ArtifactName: '.' })).toEqual([]);
    expect(mapTrivyReport({ Results: null })).toEqual([]);
    expect(mapTrivyReport({ Results: [] })).toEqual([]);
    expect(mapTrivyReport({ Results: [{ Target: 'Dockerfile', Misconfigurations: [] }] })).toEqual(
      [],
    );
  });

  it('refuses malformed reports and targets outside the repo', () => {
    expect(() => mapTrivyReport([])).toThrow(IacScanError);
    expect(() => mapTrivyReport({ Results: {} })).toThrow(IacScanError);
    for (const Target of ['/tmp/x/Dockerfile', '../Dockerfile', 'a/../../b']) {
      expect(() =>
        mapTrivyReport({
          Results: [{ Target, Misconfigurations: [{ ID: 'X', Severity: 'HIGH', Status: 'FAIL' }] }],
        }),
      ).toThrow(IacScanError);
    }
  });

  it('maps severities', () => {
    expect(trivySeverity('CRITICAL')).toBe('critical');
    expect(trivySeverity('high')).toBe('high');
    expect(trivySeverity('UNKNOWN')).toBe('unknown');
    expect(trivySeverity(undefined)).toBe('unknown');
  });
});

describe('controls', () => {
  it('adds CIS controls only from the bundle compliance specs', async () => {
    const cache = cacheWith({
      'aws-cis-1.4.yaml': [
        'spec:',
        '  id: aws-cis-1.4',
        '  controls:',
        '  - id: 2.1.5',
        '    checks:',
        '    - id: AWS-0086',
        '    - id: AWS-0087',
        '  - id: "1.14"',
        '    checks:',
        '    - id: AWS-0146',
        '  - id: "bad id"',
        '    checks:',
        '    - id: AWS-0086',
      ].join('\n'),
      'docker-cis-1.6.0.yaml':
        "spec:\n  controls:\n    - id: '4.1'\n      checks:\n        - id: DS-0002\n",
    });
    const map = await loadControlMap(cache);
    const byRule = Object.fromEntries(mapTrivyReport(fixture(), map).map((f) => [f.ruleId, f]));
    expect(byRule['AWS-0086'].controls).toEqual(['CIS-AWS-2.1.5', SOC2_CHANGE_MANAGEMENT]);
    expect(byRule['DS-0002'].controls).toEqual(['CIS-DOCKER-4.1', SOC2_CHANGE_MANAGEMENT]);
  });

  it('matches AVD-prefixed ids and survives a missing bundle', async () => {
    const map = controlMapFromSpecs([
      {
        prefix: 'CIS-AWS',
        doc: { spec: { controls: [{ id: '1.14', checks: [{ id: 'AWS-0146' }] }] } },
      },
    ]);
    expect(map.get('AWS-0146')).toEqual(['CIS-AWS-1.14']);
    const report: TrivyReport = {
      Results: [
        {
          Target: 'main.tf',
          Misconfigurations: [{ AVDID: 'AVD-AWS-0146', Severity: 'HIGH', Status: 'FAIL' }],
        },
      ],
    };
    expect(mapTrivyReport(report, map)[0].controls).toEqual(['CIS-AWS-1.14', 'SOC2-CC8.1']);
    expect((await loadControlMap('/nonexistent/trivy-cache')).size).toBe(0);
  });
});

describe('createIacScanner', () => {
  it('runs trivy offline with the severity floor and skip dirs, and maps the report', async () => {
    runScannerMock.mockResolvedValueOnce(ok(fixture(), [{ path: 'chart.tgz', reason: 'archive' }]));
    const scanner = createIacScanner({ bin: '/usr/local/bin/trivy', cacheDir: '/nonexistent' });
    expect(scanner).toMatchObject({ category: 'iac', scanner: 'trivy' });
    const dir = workdir();
    const result = await scanner.run({ projectId: 'p', ref: 'main', workdir: dir });

    expect(runScannerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: 'trivy',
        bin: '/usr/local/bin/trivy',
        target: dir,
        excludes: [...IAC_SKIP_DIRS],
        severities: ['HIGH', 'CRITICAL'],
      }),
    );
    expect(result.findings.map((f) => f.ruleId)).toEqual(['DS-0002', 'AWS-0086']);
    expect(result.incompletePaths).toEqual(['chart.tgz']);
    expect(result.toolVersion).toBe('Version: 0.76.2');
  });

  it('builds an offline argv with skip dirs and severities', async () => {
    const dir = workdir();
    const args = await buildScannerArgs(
      {
        engine: 'trivy',
        target: dir,
        excludes: [...IAC_SKIP_DIRS],
        severities: trivySeveritiesFrom(IAC_SEVERITY_FLOOR),
      },
      os.tmpdir(),
      '.',
    );
    for (const flag of trivyOfflineArgs()) expect(args).toContain(flag);
    expect(args).toContain('--skip-check-update');
    expect(args).toContain('--cache-dir');
    expect(args[args.indexOf('--severity') + 1]).toBe('HIGH,CRITICAL');
    expect(args.filter((a) => a === '--skip-dirs')).toHaveLength(IAC_SKIP_DIRS.length);
    expect(args).toContain('**/node_modules');
    expect(args.at(-1)).toBe('.');
    await expect(
      buildScannerArgs({ engine: 'trivy', target: dir, excludes: ['a,b'] }, os.tmpdir(), '.'),
    ).rejects.toThrow(/not allowed/);
    await expect(
      buildScannerArgs(
        { engine: 'trivy', target: dir, severities: ['HIGH,LOW'] },
        os.tmpdir(),
        '.',
      ),
    ).rejects.toThrow(/not allowed/);
  });

  it('records a repo with no IaC files as a successful empty run', async () => {
    runScannerMock.mockResolvedValueOnce(ok({ SchemaVersion: 2, ArtifactName: '.' }));
    const result = await createIacScanner().run({ projectId: 'p', ref: 'r', workdir: workdir() });
    expect(result.findings).toEqual([]);
    expect(result.unavailable).toBeUndefined();
    expect(result.incompletePaths).toBeUndefined();
  });

  it('reports unavailable when trivy is missing or there is no export', async () => {
    runScannerMock.mockResolvedValueOnce({
      ok: false,
      reason: 'unavailable',
      message: 'trivy is not installed on this host',
    });
    const missing = await createIacScanner().run({ projectId: 'p', ref: 'r', workdir: workdir() });
    expect(missing).toEqual({ findings: [], unavailable: 'trivy not installed' });

    const noExport = await createIacScanner().run({ projectId: 'p', ref: 'r' });
    expect(noExport.unavailable).toBe('no repo export to scan');
    expect(runScannerMock).toHaveBeenCalledTimes(1);
  });

  it('throws a typed error on a failed run or bad report without echoing the payload', async () => {
    runScannerMock.mockResolvedValueOnce({
      ok: false,
      reason: 'failed',
      message: 'trivy exited with code 2',
    });
    const scanner = createIacScanner();
    const err = await scanner.run({ projectId: 'p', ref: 'r', workdir: workdir() }).catch((e) => e);
    expect(err).toBeInstanceOf(IacScanError);
    expect(err.reason).toBe('failed');

    const payload = 'AKIAIOSFODNN7EXAMPLE';
    runScannerMock.mockResolvedValueOnce(ok({ Results: payload }));
    const bad = await scanner.run({ projectId: 'p', ref: 'r', workdir: workdir() }).catch((e) => e);
    expect(bad).toBeInstanceOf(IacScanError);
    expect(bad.message).not.toContain(payload);
  });
});
