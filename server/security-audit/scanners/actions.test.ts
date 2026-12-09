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
  ActionsScanError,
  completedPathsOf,
  createActionsScanner,
  keepsZizmorFinding,
  listWorkflowFiles,
  mapZizmorReport,
  type ZizmorFinding,
} from './actions.js';
import { SOC2_CHANGE_MANAGEMENT } from './sast.js';

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), '__fixtures__');

/** Real `zizmor --persona auditor --format json-v1` output from the pinned release. */
function fixture(): ZizmorFinding[] {
  return JSON.parse(readFileSync(path.join(FIXTURE, 'zizmor-report.json'), 'utf8'));
}

const STDERR = [
  ' INFO zizmor: 🌈 zizmor v1.33.1',
  ' WARN collect_inputs: zizmor::registry::input: failed to parse input: did not find expected node content',
  ...['bad.yml', 'nperm.yml', 'opt-in.yml', 'prt.yml', 'wr.yml'].map(
    (f) => ` INFO audit: zizmor: 🌈 completed ./.github/workflows/${f}`,
  ),
].join('\n');

function ok(json: unknown, stderr = STDERR) {
  return { ok: true, json, exitCode: 0, stderr, skipped: [] };
}

/** An export holding workflow files, other YAML, and a zizmor config. */
function exportTree(workflows: string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'actions-export-'));
  mkdirSync(path.join(dir, '.github', 'workflows', 'nested'), { recursive: true });
  for (const name of workflows) {
    writeFileSync(path.join(dir, '.github', 'workflows', name), 'on: push\n');
  }
  writeFileSync(path.join(dir, '.github', 'workflows', 'nested', 'x.yml'), 'on: push\n');
  writeFileSync(path.join(dir, '.github', 'workflows', 'README.md'), '# docs\n');
  writeFileSync(path.join(dir, '.github', 'zizmor.yml'), 'rules: {}\n');
  writeFileSync(path.join(dir, 'compose.yml'), 'services: {}\n');
  return dir;
}

const ALL_WORKFLOWS = ['bad.yml', 'nperm.yml', 'opt-in.yml', 'prt.yml', 'wr.yml'];

beforeEach(() => {
  runScannerMock.mockReset();
  toolVersionMock.mockReset();
  toolVersionMock.mockResolvedValue('zizmor 1.33.1');
});

describe('mapZizmorReport', () => {
  it('flags pull_request_target and workflow_run, and an explicit unsafe PR checkout', () => {
    const findings = mapZizmorReport(fixture());
    const triggers = findings.filter((f) => f.ruleId === 'dangerous-triggers');
    expect(triggers.map((f) => f.filePath)).toEqual([
      '.github/workflows/bad.yml',
      '.github/workflows/opt-in.yml',
      '.github/workflows/prt.yml',
      '.github/workflows/wr.yml',
    ]);
    expect(triggers[0]).toMatchObject({
      severity: 'high',
      line: 3,
      title: expect.stringContaining('Privileged trigger'),
    });
    expect(triggers[0]!.description).toContain(
      'pull_request_target is almost always used insecurely',
    );
    expect(triggers[3]!.description).toContain('workflow_run');
    expect(triggers[0]!.description).toContain('Fix: Use pull_request or workflow_call');

    const checkout = findings.find((f) => f.ruleId === 'unsafe-checkout');
    expect(checkout).toMatchObject({
      filePath: '.github/workflows/opt-in.yml',
      severity: 'high',
      title: expect.stringContaining('checked out in a privileged workflow'),
    });
  });

  it('flags script injection from github.event fields', () => {
    const [inj] = mapZizmorReport(fixture()).filter((f) => f.ruleId === 'template-injection');
    expect(inj).toMatchObject({
      filePath: '.github/workflows/bad.yml',
      line: 13,
      severity: 'high',
      snippet: expect.stringContaining('github.event.pull_request.title'),
    });
    expect(inj!.description).toContain('Fix: Pass the value through an env: variable');
  });

  it('flags actions not pinned to a commit SHA, one finding per step', () => {
    const unpinned = mapZizmorReport(fixture()).filter((f) => f.ruleId === 'unpinned-uses');
    expect(unpinned.map((f) => f.line)).toEqual([9, 12]);
    expect(unpinned[1]!.snippet).toBe('someone/thing@main');
    expect(new Set(unpinned.map((f) => f.fingerprint)).size).toBe(2);
  });

  it('flags write-all and missing permissions, keeping the medium key audit', () => {
    const perms = mapZizmorReport(fixture()).filter((f) => f.ruleId === 'excessive-permissions');
    expect(perms.map((f) => [f.filePath, f.severity])).toEqual([
      ['.github/workflows/bad.yml', 'high'],
      ['.github/workflows/nperm.yml', 'medium'],
      ['.github/workflows/nperm.yml', 'medium'],
    ]);
    expect(perms[0]!.description).toContain('uses write-all permissions');
    expect(perms[1]!.description).toContain(
      'default permissions used due to no permissions: block',
    );
  });

  it('drops other audits below high, and every finding maps to SOC 2 CC8.1 under iac rules', () => {
    const findings = mapZizmorReport(fixture());
    // artipacked is medium and not a key audit.
    expect(findings.some((f) => f.ruleId === 'artipacked')).toBe(false);
    expect(findings).toHaveLength(11);
    for (const f of findings) expect(f.controls).toEqual([SOC2_CHANGE_MANAGEMENT]);
    expect(keepsZizmorFinding('cache-poisoning', 'high')).toBe(true);
    expect(keepsZizmorFinding('cache-poisoning', 'medium')).toBe(false);
    expect(keepsZizmorFinding('unpinned-uses', 'medium')).toBe(true);
    expect(keepsZizmorFinding('unpinned-uses', 'low')).toBe(false);
  });

  it('keeps fingerprints when lines move above a finding', () => {
    const before = mapZizmorReport(fixture());
    const shifted = fixture().map((f) => ({
      ...f,
      locations: f.locations?.map((l) => ({
        ...l,
        concrete: {
          ...l.concrete,
          location: {
            ...l.concrete?.location,
            start_point: { row: (l.concrete?.location?.start_point?.row ?? 0) + 5, column: 0 },
          },
        },
      })),
    }));
    const after = mapZizmorReport(shifted);
    expect(after.map((f) => f.fingerprint).sort()).toEqual(before.map((f) => f.fingerprint).sort());
    expect(after[0]!.line).toBe((before[0]!.line ?? 0) + 5);
  });

  it('refuses malformed reports and paths outside the repo', () => {
    expect(() => mapZizmorReport({})).toThrow(ActionsScanError);
    expect(() => mapZizmorReport([{ desc: 'x' }])).toThrow(/audit id/);
    const [first] = fixture().filter((f) => f.ident === 'template-injection');
    const escape = JSON.parse(JSON.stringify(first));
    for (const loc of escape.locations) loc.symbolic.key.Local.verbatim_path = '../etc/passwd';
    expect(() => mapZizmorReport([escape])).toThrow(/inside the repo/);
    const remote = JSON.parse(JSON.stringify(first));
    for (const loc of remote.locations) loc.symbolic.key = { Remote: { slug: 'a/b' } };
    expect(() => mapZizmorReport([remote])).toThrow(/local file/);
  });
});

describe('completedPathsOf / listWorkflowFiles', () => {
  it('reads completed workflows from the log, colour codes or not', () => {
    const done = completedPathsOf(
      `${STDERR}\n\u001b[32m INFO\u001b[0m audit: completed ./.github/workflows/my flow.yml\u001b[0m`,
    );
    expect([...done].sort()).toEqual(
      [...ALL_WORKFLOWS, 'my flow.yml'].map((f) => `.github/workflows/${f}`).sort(),
    );
  });

  it('lists only top-level .yml/.yaml files in .github/workflows', async () => {
    const dir = exportTree(['a.yml', 'b.yaml']);
    expect(await listWorkflowFiles(dir)).toEqual([
      '.github/workflows/a.yml',
      '.github/workflows/b.yaml',
    ]);
    expect(await listWorkflowFiles(mkdtempSync(path.join(os.tmpdir(), 'none-')))).toEqual([]);
  });
});

describe('createActionsScanner', () => {
  it('runs zizmor on the export and reports category iac, scanner zizmor', async () => {
    runScannerMock.mockResolvedValue(ok(fixture()));
    const scanner = createActionsScanner({ bin: '/opt/zizmor' });
    expect(scanner).toMatchObject({ category: 'iac', scanner: 'zizmor' });
    const workdir = exportTree(ALL_WORKFLOWS);
    const res = await scanner.run({ projectId: 'p', ref: 'abc', workdir });
    expect(runScannerMock).toHaveBeenCalledWith(
      expect.objectContaining({ engine: 'zizmor', bin: '/opt/zizmor', target: workdir }),
    );
    expect(res.findings).toHaveLength(11);
    expect(res.incompletePaths).toBeUndefined();
    expect(res.toolVersion).toBe('zizmor 1.33.1');
  });

  it('marks workflows zizmor did not complete as incomplete', async () => {
    runScannerMock.mockResolvedValue(ok([]));
    const workdir = exportTree([...ALL_WORKFLOWS, 'broken.yml']);
    const res = await createActionsScanner().run({ projectId: 'p', ref: 'abc', workdir });
    expect(res.incompletePaths).toEqual(['.github/workflows/broken.yml']);
  });

  it('treats "no inputs collected" as a clean run with every workflow incomplete', async () => {
    runScannerMock.mockResolvedValue({
      ok: false,
      reason: 'failed',
      message: 'zizmor exited with code 3: error: no inputs collected',
    });
    const workdir = exportTree(['broken.yml']);
    const res = await createActionsScanner().run({ projectId: 'p', ref: 'abc', workdir });
    expect(res).toMatchObject({
      findings: [],
      incompletePaths: ['.github/workflows/broken.yml'],
    });
  });

  it('does not run without workflows, and reports a missing binary as unavailable', async () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), 'no-workflows-'));
    writeFileSync(path.join(empty, 'docker-compose.yml'), 'services: {}\n');
    const res = await createActionsScanner().run({ projectId: 'p', ref: 'abc', workdir: empty });
    expect(res).toEqual({ findings: [], toolVersion: 'zizmor 1.33.1' });
    expect(runScannerMock).not.toHaveBeenCalled();

    toolVersionMock.mockResolvedValue(null);
    expect(await createActionsScanner().run({ projectId: 'p', ref: 'a', workdir: empty })).toEqual({
      findings: [],
      unavailable: 'zizmor not installed',
    });
    runScannerMock.mockResolvedValue({ ok: false, reason: 'unavailable', message: 'missing' });
    const withFlows = exportTree(['a.yml']);
    expect(
      await createActionsScanner().run({ projectId: 'p', ref: 'a', workdir: withFlows }),
    ).toEqual({ findings: [], unavailable: 'zizmor not installed' });
  });

  it('fails on other engine errors', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'timeout', message: 'zizmor timed out' });
    const workdir = exportTree(['a.yml']);
    await expect(createActionsScanner().run({ projectId: 'p', ref: 'a', workdir })).rejects.toThrow(
      ActionsScanError,
    );
  });
});
