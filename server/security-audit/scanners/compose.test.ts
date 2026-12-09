import '../../test/setup.js';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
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
  COMPOSE_EXCLUDES,
  COMPOSE_INCLUDES,
  COMPOSE_RULES_DIR,
  COMPOSE_SECRET_RULE,
  createComposeScanner,
  environmentKey,
  isComposePath,
} from './compose.js';
import { SOC2_CHANGE_MANAGEMENT, SastScanError } from './sast.js';
import { buildScannerArgs } from '../scanner-exec.js';

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__');

/**
 * Real `opengrep scan --json` output of the compose pack over the files in
 * `__fixtures__/compose`, so offsets point at the export below.
 */
function report(): any {
  return JSON.parse(readFileSync(path.join(FIXTURE, 'opengrep-compose-report.json'), 'utf8'));
}

function exportTree(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'compose-export-'));
  cpSync(path.join(FIXTURE, 'compose'), dir, { recursive: true });
  return dir;
}

function ok(json: unknown) {
  return { ok: true, json, exitCode: 0, stderr: '', skipped: [] };
}

beforeEach(() => {
  runScannerMock.mockReset();
  toolVersionMock.mockReset();
  toolVersionMock.mockResolvedValue('2.1.0');
});

async function scan(json: unknown = report()) {
  runScannerMock.mockResolvedValue(ok(json));
  const workdir = exportTree();
  const res = await createComposeScanner().run({ projectId: 'p', ref: 'abc', workdir });
  return { res, workdir };
}

describe('createComposeScanner', () => {
  it('runs Opengrep on compose files only, with the compose pack', async () => {
    const { workdir } = await scan();
    const scanner = createComposeScanner();
    expect(scanner).toMatchObject({ category: 'iac', scanner: 'opengrep-compose' });
    expect(runScannerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: 'opengrep',
        target: workdir,
        rulesPaths: [COMPOSE_RULES_DIR],
        includes: [...COMPOSE_INCLUDES],
        excludes: [...COMPOSE_EXCLUDES],
      }),
    );
  });

  it('maps each compose issue with rule, line, fix hint and controls', async () => {
    const { res } = await scan();
    const deploy = res.findings.filter((f) => f.filePath === 'deploy/docker-compose.yml');
    expect(deploy.map((f) => [f.ruleId, f.line, f.severity])).toEqual([
      ['compose-privileged', 4, 'critical'],
      ['compose-host-network', 5, 'high'],
      ['compose-host-pid', 6, 'high'],
      ['compose-dangerous-capability', 8, 'high'],
      ['compose-docker-socket-mount', 11, 'critical'],
      ['compose-environment-secret', 14, 'high'],
      ['compose-dangerous-capability', 19, 'high'],
      ['compose-environment-secret', 21, 'high'],
    ]);
    const byRule = Object.fromEntries(deploy.map((f) => [f.ruleId, f]));
    expect(byRule['compose-privileged']).toMatchObject({
      title: 'Privileged container in deploy/docker-compose.yml',
      controls: ['CIS-DOCKER-5.4', SOC2_CHANGE_MANAGEMENT],
      snippet: 'privileged: true',
    });
    expect(byRule['compose-privileged']!.description).toContain('Fix: Remove privileged: true');
    expect(byRule['compose-docker-socket-mount']!.controls).toContain('CIS-DOCKER-5.31');
    expect(byRule['compose-host-network']!.controls).toContain('CIS-DOCKER-5.9');
    expect(byRule['compose-host-pid']!.controls).toContain('CIS-DOCKER-5.15');
    expect(byRule['compose-dangerous-capability']!.controls).toContain('CIS-DOCKER-5.3');
    for (const f of res.findings) expect(f.controls).toContain(SOC2_CHANGE_MANAGEMENT);
    expect(res.incompletePaths).toBeUndefined();
    expect(res.toolVersion).toBe('2.1.0');
  });

  it('never keeps a literal secret: snippet masked, fingerprint by variable name', async () => {
    const { res } = await scan();
    const secrets = res.findings.filter((f) => f.ruleId === COMPOSE_SECRET_RULE);
    expect(secrets).toHaveLength(4);
    for (const f of secrets) {
      expect(f.snippet).toBe('DB_PASSWORD=****');
      expect(JSON.stringify(f)).not.toContain('changeme-literal');
    }
    // Same variable twice in one file: told apart by order, stable across values.
    const deploy = secrets.filter((f) => f.filePath === 'deploy/docker-compose.yml');
    expect(new Set(deploy.map((f) => f.fingerprint)).size).toBe(2);

    const rotated = mkdtempSync(path.join(os.tmpdir(), 'compose-rotated-'));
    cpSync(path.join(FIXTURE, 'compose'), rotated, { recursive: true });
    // Same length, so the engine offsets still hold.
    for (const file of ['deploy/docker-compose.yml', 'compose.override.yaml']) {
      const p = path.join(rotated, file);
      writeFileSync(p, readFileSync(p, 'utf8').replaceAll('changeme-literal', 'rotated-literal!'));
    }
    runScannerMock.mockResolvedValue(ok(report()));
    const again = await createComposeScanner().run({ projectId: 'p', ref: 'b', workdir: rotated });
    expect(
      again.findings.filter((f) => f.ruleId === COMPOSE_SECRET_RULE).map((f) => f.fingerprint),
    ).toEqual(secrets.map((f) => f.fingerprint));
  });

  it('keeps secrets on a flow-style line out of every finding', async () => {
    // One service on one line: the privileged and capability matches share
    // their line with DB_PASSWORD.
    const workdir = mkdtempSync(path.join(os.tmpdir(), 'compose-flow-'));
    cpSync(path.join(FIXTURE, 'compose-flow'), workdir, { recursive: true });
    const json = JSON.parse(
      readFileSync(path.join(FIXTURE, 'opengrep-compose-flow-report.json'), 'utf8'),
    );
    runScannerMock.mockResolvedValue(ok(json));
    const res = await createComposeScanner().run({ projectId: 'p', ref: 'a', workdir });
    expect(JSON.stringify(res.findings)).not.toContain('literal-secret');
    const byRule = Object.fromEntries(res.findings.map((f) => [f.ruleId, f]));
    expect(byRule['compose-privileged']!.snippet).toBe('privileged: true');
    expect(byRule['compose-dangerous-capability']!.snippet).toBe('ALL');
    expect(byRule[COMPOSE_SECRET_RULE]!.snippet).toBe('DB_PASSWORD=****');
    // Keyed by the variable, not by the first key on the line.
    const other = JSON.parse(JSON.stringify(json));
    const flow = path.join(workdir, 'docker-compose.yml');
    writeFileSync(flow, readFileSync(flow, 'utf8').replace('literal-secret', 'another-secret'));
    runScannerMock.mockResolvedValue(ok(other));
    const again = await createComposeScanner().run({ projectId: 'p', ref: 'b', workdir });
    expect(again.findings.find((f) => f.ruleId === COMPOSE_SECRET_RULE)!.fingerprint).toBe(
      byRule[COMPOSE_SECRET_RULE]!.fingerprint,
    );
  });

  it('marks compose files the engine did not scan or warned about as incomplete', async () => {
    const json = report();
    json.paths.scanned = ['deploy/docker-compose.yml'];
    json.results = json.results.filter((r: any) => r.path === 'deploy/docker-compose.yml');
    const { res } = await scan(json);
    // not-compose.yml is not a compose file, so it is never expected.
    expect(res.incompletePaths).toEqual(['compose.override.yaml']);

    const warned = report();
    warned.errors = [{ level: 'warn', type: 'Syntax error', path: 'compose.override.yaml' }];
    expect((await scan(warned)).res.incompletePaths).toEqual(['compose.override.yaml']);
  });

  it('reports a missing engine as unavailable and fails on other errors', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'unavailable', message: 'x' });
    const workdir = exportTree();
    expect(await createComposeScanner().run({ projectId: 'p', ref: 'a', workdir })).toEqual({
      findings: [],
      unavailable: 'opengrep not installed',
    });
    runScannerMock.mockResolvedValue({ ok: false, reason: 'timeout', message: 'slow' });
    await expect(createComposeScanner().run({ projectId: 'p', ref: 'a', workdir })).rejects.toThrow(
      SastScanError,
    );
  });
});

describe('compose file selection', () => {
  it('takes compose and docker-compose files outside dependency and fixture dirs', () => {
    expect(isComposePath('docker-compose.yml')).toBe(true);
    expect(isComposePath('deploy/compose.prod.yaml')).toBe(true);
    expect(isComposePath('docker-compose.override.yaml')).toBe(true);
    expect(isComposePath('not-compose.yml')).toBe(false);
    expect(isComposePath('k8s/deployment.yaml')).toBe(false);
    expect(isComposePath('.github/workflows/ci.yml')).toBe(false);
    expect(isComposePath('node_modules/x/docker-compose.yml')).toBe(false);
    expect(isComposePath('a/fixtures/compose.yml')).toBe(false);
  });

  it('passes includes to Opengrep as single --include= arguments', async () => {
    const target = exportTree();
    const work = mkdtempSync(path.join(os.tmpdir(), 'compose-work-'));
    const args = await buildScannerArgs(
      {
        engine: 'opengrep',
        target,
        rulesPaths: [COMPOSE_RULES_DIR],
        includes: [...COMPOSE_INCLUDES],
        excludes: [...COMPOSE_EXCLUDES],
      },
      work,
      '.',
    );
    for (const p of COMPOSE_INCLUDES) expect(args).toContain(`--include=${p}`);
    expect(args).toContain('--disable-nosem');
    await expect(
      buildScannerArgs(
        { engine: 'opengrep', target, rulesPaths: [COMPOSE_RULES_DIR], includes: ['--config=x'] },
        work,
        '.',
      ),
    ).rejects.toThrow(/include pattern is not allowed/);
    await expect(
      buildScannerArgs({ engine: 'trivy', target, includes: ['compose.yml'] }, work, '.'),
    ).rejects.toThrow(/does not take include patterns/);
  });

  it('reads the variable name of map and list environment entries', () => {
    expect(environmentKey('DB_PASSWORD: x')).toBe('DB_PASSWORD');
    expect(environmentKey('- DB_PASSWORD=x')).toBe('DB_PASSWORD');
    expect(environmentKey('"API_KEY": "x"')).toBe('API_KEY');
  });
});
