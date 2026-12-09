import '../test/setup.js';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SECURITY_SCAN_SCHEMA,
  createScanFindingsStore,
  type ScanFindingsStore,
} from './scan-findings-store.js';
import {
  __resetSecurityScanLocks,
  beginSecurityScan,
  checkSecurityTools,
  defaultScanners,
  enabledSecurityCategories,
  runAllSecurityScans,
  SecurityScanBusyError,
  securityScanInProgress,
  whenSecurityScanIdle,
  type RunAllDeps,
} from './run-all.js';
import { SecurityScanError, type RunSecurityScanDeps, type RunSecurityScanResult } from './run.js';
import type { ScanFindingInput, ScanRunResult, Scanner } from './scan-types.js';
import type { RepoExport } from './repo-export.js';
import type { Project } from '../types.js';

function project(over: Partial<Project> = {}): Project {
  return { id: 'p1', name: 'P1', cwd: '/tmp/p1', gitHost: 'agenthub', ...over } as Project;
}

function finding(over: Partial<ScanFindingInput> = {}): ScanFindingInput {
  return {
    ruleId: 'rule-a',
    severity: 'high',
    title: 'A finding',
    description: '',
    filePath: 'src/a.ts',
    line: 1,
    fingerprint: 'fp-a',
    controls: [],
    ...over,
  };
}

function scanner(
  category: Scanner['category'],
  name: string,
  run: (ctx: Parameters<Scanner['run']>[0]) => Promise<ScanRunResult>,
): Scanner & { run: ReturnType<typeof vi.fn> } {
  return { category, scanner: name, run: vi.fn(run) };
}

function dependencyResult(over: Partial<RunSecurityScanResult> = {}): RunSecurityScanResult {
  return {
    ref: 'main',
    scannedManifests: [],
    presentManifests: [],
    failedManifests: [],
    truncated: false,
    dependencyCount: 3,
    vulnerableFindings: 2,
    dryRun: false,
    summary: { newFindings: [], reopenedFindings: [], updated: 2, fixed: 1, suppressed: 0 },
    cardId: null,
    autoPr: null,
    ...over,
  };
}

function cardFingerprints(gen: ReturnType<typeof vi.fn>, call: number): string[] {
  return (gen.mock.calls[call]?.[1] as { findings: Array<{ fingerprint: string }> }).findings
    .map((f) => f.fingerprint)
    .sort();
}

/**
 * A dependency scan that persists `ids` as new findings: like runSecurityScan
 * it hands them to its card hook, which run-all turns into the card queue.
 */
function dependencyScanFinding(ids: string[]) {
  return vi.fn(async (scanDeps: RunSecurityScanDeps, args: { project: Project }) => {
    scanDeps.cardGenerator?.({} as never, {
      projectId: args.project.id,
      newFindings: ids.map((id) => ({ id })) as never,
    });
    return dependencyResult();
  });
}

/** Dependency store whose findings are all open. */
function dependencyStore(): RunAllDeps['store'] {
  return {
    getFinding: (_p: string, id: string) => ({ id, status: 'open', severity: 'high' }),
  } as never;
}

let db: Database.Database;
let scanStore: ScanFindingsStore;
let cleanup: ReturnType<typeof vi.fn<() => Promise<void>>>;
let exportRepo: ReturnType<typeof vi.fn>;
let clock: number;

function deps(over: Partial<RunAllDeps> = {}): RunAllDeps {
  return {
    stmts: {} as RunAllDeps['stmts'],
    broadcast: vi.fn(),
    scanStore,
    runDependencyScan: vi.fn().mockResolvedValue(dependencyResult()),
    exportRepo: exportRepo as unknown as RunAllDeps['exportRepo'],
    defaultBranch: async () => 'main',
    branchTip: async () => 'c0ffee',
    isHosted: () => true,
    cardGenerator: vi.fn().mockReturnValue({ card: null, created: false }),
    now: () => (clock += 10),
    log: () => {},
    ...over,
  };
}

beforeEach(() => {
  __resetSecurityScanLocks();
  db = new Database(':memory:');
  db.exec(SECURITY_SCAN_SCHEMA);
  scanStore = createScanFindingsStore(db);
  cleanup = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  exportRepo = vi.fn(
    async (): Promise<RepoExport> => ({ dir: '/tmp/export', commit: 'c0ffee', cleanup }),
  );
  clock = 1_000;
});
afterEach(() => __resetSecurityScanLocks());

describe('runAllSecurityScans', () => {
  it('records one run per scanner: succeeded, failed and unavailable', async () => {
    // An earlier finding of the scanner that will throw: a failed run must not
    // mark it fixed.
    scanStore.recordRun({
      projectId: 'p1',
      scanner: 'opengrep',
      category: 'code',
      startedAt: 1,
      finishedAt: 2,
      result: { findings: [finding({ ruleId: 'old', fingerprint: 'old' })] },
    });
    const ok = scanner('secret', 'gitleaks', async () => ({
      findings: [finding({ severity: 'critical' })],
      toolVersion: '8.28.0',
    }));
    const throwing = scanner('code', 'opengrep', async () => {
      throw new Error('opengrep exited with code 2: boom\nmore output');
    });
    const missing = scanner('iac', 'trivy', async () => ({
      findings: [],
      unavailable: 'trivy not installed',
    }));

    const result = await runAllSecurityScans(deps({ scanners: [ok, throwing, missing] }), {
      project: project(),
      categories: ['secret', 'code', 'iac'],
      trigger: 'manual',
    });

    const byScanner = Object.fromEntries(result.runs.map((r) => [r.scanner, r]));
    expect(byScanner.gitleaks).toMatchObject({
      status: 'succeeded',
      category: 'secret',
      finding_count: 1,
      new_count: 1,
      tool_version: '8.28.0',
      ref: 'c0ffee',
    });
    expect(byScanner.opengrep).toMatchObject({
      status: 'failed',
      error: 'opengrep exited with code 2: boom',
    });
    expect(byScanner.trivy).toMatchObject({
      status: 'unavailable',
      error: 'trivy not installed',
    });
    expect(byScanner.gitleaks!.finished_at).toBeGreaterThan(byScanner.gitleaks!.started_at);
    expect(scanStore.listFindings('p1', { category: 'code' })[0]?.status).toBe('open');
    expect(result.commit).toBe('c0ffee');
  });

  it('exports the repo once for every repo scanner and removes it when one throws', async () => {
    const workdirs: Array<string | undefined> = [];
    const allowlists: unknown[] = [];
    const seen = (ctx: Parameters<Scanner['run']>[0]) => {
      workdirs.push(ctx.workdir);
      allowlists.push(ctx.secretsAllowlist);
      return Promise.resolve({ findings: [] });
    };
    const scanners = [
      scanner('secret', 'gitleaks', seen),
      scanner('secret', 'gitleaks-repo-rules', seen),
      scanner('code', 'opengrep', async () => {
        throw new Error('crash');
      }),
      scanner('iac', 'trivy', seen),
    ];
    const secretsAllowlist = { paths: ['^docs/'] };
    await runAllSecurityScans(deps({ scanners }), {
      project: project({ securityScan: { secretsAllowlist } }),
      categories: ['secret', 'code', 'iac'],
      trigger: 'manual',
    });
    // Every scanner gets the project's allowlist; only the secret ones use it.
    expect(allowlists).toEqual([secretsAllowlist, secretsAllowlist, secretsAllowlist]);
    expect(exportRepo).toHaveBeenCalledTimes(1);
    expect(exportRepo).toHaveBeenCalledWith('p1', 'main');
    expect(workdirs).toEqual(['/tmp/export', '/tmp/export', '/tmp/export']);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('does not export when only dependency and cloud are requested', async () => {
    const cloud = scanner('cloud', 'aws', async () => ({ findings: [] }));
    await runAllSecurityScans(deps({ scanners: [cloud] }), {
      project: project(),
      categories: ['dependency', 'cloud'],
      trigger: 'manual',
    });
    expect(exportRepo).not.toHaveBeenCalled();
    expect(cloud.run).toHaveBeenCalledWith({ projectId: 'p1', ref: 'aws', workdir: undefined });
  });

  it('persists nothing from a commit the branch moved past during the scan', async () => {
    // An open finding the old commit no longer has: a stale run must not fix it.
    scanStore.recordRun({
      projectId: 'p1',
      scanner: 'gitleaks',
      category: 'secret',
      startedAt: 1,
      finishedAt: 2,
      result: { findings: [finding({ fingerprint: 'kept', severity: 'critical' })] },
    });
    let tip = 'c0ffee';
    const cardGenerator = vi.fn();
    const gitleaks = scanner('secret', 'gitleaks', async () => {
      tip = 'newer'; // a push lands while the engine reads the export
      return { findings: [finding({ fingerprint: 'stale-new', severity: 'critical' })] };
    });
    const opengrep = scanner('code', 'opengrep', async () => ({ findings: [] }));
    const result = await runAllSecurityScans(
      deps({ cardGenerator, branchTip: async () => tip, scanners: [gitleaks, opengrep] }),
      { project: project(), categories: ['secret', 'code'], trigger: 'schedule' },
    );
    expect(result.runs.map((r) => [r.scanner, r.status])).toEqual([
      ['gitleaks', 'failed'],
      ['opengrep', 'failed'],
    ]);
    expect(result.runs[0]!.error).toContain('moved past c0ffee during the scan');
    // The later scanner is not even run against the stale tree.
    expect(opengrep.run).not.toHaveBeenCalled();
    const stored = scanStore.listFindings('p1');
    expect(stored.map((f) => [f.fingerprint, f.status])).toEqual([['kept', 'open']]);
    expect(cardGenerator).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('persists nothing when the default branch is switched during the scan', async () => {
    let defaultBranch = 'main';
    const cardGenerator = vi.fn();
    const gitleaks = scanner('secret', 'gitleaks', async () => {
      defaultBranch = 'release'; // admin switches the default; main does not move
      return { findings: [finding({ severity: 'critical' })] };
    });
    const result = await runAllSecurityScans(
      deps({
        cardGenerator,
        defaultBranch: async () => defaultBranch,
        branchTip: async () => 'c0ffee',
        scanners: [gitleaks],
      }),
      { project: project(), categories: ['secret'], trigger: 'manual' },
    );
    expect(result.runs[0]).toMatchObject({ status: 'failed' });
    expect(result.runs[0]!.error).toContain('default branch changed from main to release');
    expect(scanStore.listFindings('p1')).toEqual([]);
    expect(scanStore.deliverPendingCard('p1', (p) => p)).toEqual({ dependency: [], scan: [] });
    expect(cardGenerator).not.toHaveBeenCalled();
  });

  it('records the run as failed when the tip cannot be confirmed', async () => {
    const result = await runAllSecurityScans(
      deps({
        branchTip: async () => {
          throw new Error('git broke');
        },
        scanners: [scanner('secret', 'gitleaks', async () => ({ findings: [finding()] }))],
      }),
      { project: project(), categories: ['secret'], trigger: 'manual' },
    );
    expect(result.runs[0]).toMatchObject({ status: 'failed' });
    expect(scanStore.listFindings('p1')).toEqual([]);
  });

  it('records every repo scanner as failed when the export fails', async () => {
    exportRepo.mockRejectedValueOnce(new Error('repo is 900 bytes, over the cap'));
    const scanners = [
      scanner('secret', 'gitleaks', async () => ({ findings: [] })),
      scanner('code', 'opengrep', async () => ({ findings: [] })),
    ];
    const result = await runAllSecurityScans(deps({ scanners }), {
      project: project(),
      categories: ['secret', 'code'],
      trigger: 'manual',
    });
    expect(result.runs.map((r) => [r.scanner, r.status, r.error])).toEqual([
      ['gitleaks', 'failed', 'repo export failed: repo is 900 bytes, over the cap'],
      ['opengrep', 'failed', 'repo export failed: repo is 900 bytes, over the cap'],
    ]);
    expect(scanners[0]!.run).not.toHaveBeenCalled();
  });

  it('records repo scanners as unavailable for a repo that is not hosted', async () => {
    const result = await runAllSecurityScans(
      deps({
        isHosted: () => false,
        scanners: [scanner('secret', 'gitleaks', async () => ({ findings: [] }))],
      }),
      { project: project(), categories: ['secret'], trigger: 'manual' },
    );
    expect(result.runs[0]).toMatchObject({
      status: 'unavailable',
      error: 'project is not Agent Hub-hosted',
    });
    expect(exportRepo).not.toHaveBeenCalled();
  });

  it('runs the dependency scan with its card queued, not opened, and records its run', async () => {
    const runDependencyScan = vi.fn().mockResolvedValue(dependencyResult());
    const result = await runAllSecurityScans(deps({ runDependencyScan, scanners: [] }), {
      project: project(),
      categories: ['dependency'],
      trigger: 'schedule',
    });
    const [scanDeps, scanArgs] = runDependencyScan.mock.calls[0] as [
      { cardGenerator?: unknown },
      Record<string, unknown>,
    ];
    expect(scanArgs).toMatchObject({ generateCard: true, createdBy: null });
    // The dependency scan's own card is replaced by the queueing hook.
    expect(typeof scanDeps.cardGenerator).toBe('function');
    expect(result.dependency?.vulnerableFindings).toBe(2);
    const [run] = scanStore.latestRuns('p1');
    expect(run).toMatchObject({
      category: 'dependency',
      scanner: 'osv',
      status: 'succeeded',
      finding_count: 2,
      fixed_count: 1,
    });
  });

  it('keeps scanning other categories when the dependency scan fails', async () => {
    const runDependencyScan = vi.fn().mockRejectedValue(new Error('OSV down'));
    const secret = scanner('secret', 'gitleaks', async () => ({ findings: [] }));
    const result = await runAllSecurityScans(deps({ runDependencyScan, scanners: [secret] }), {
      project: project(),
      categories: ['dependency', 'secret'],
      trigger: 'schedule',
    });
    expect(result.dependencyError).toBe('OSV down');
    expect(secret.run).toHaveBeenCalledTimes(1);
    const runs = Object.fromEntries(scanStore.latestRuns('p1').map((r) => [r.scanner, r.status]));
    expect(runs).toEqual({ osv: 'failed', gitleaks: 'succeeded' });
  });

  it('records a not-hosted dependency scan as unavailable', async () => {
    const runDependencyScan = vi
      .fn()
      .mockRejectedValue(new SecurityScanError('not hosted', 'not_hosted'));
    await runAllSecurityScans(deps({ runDependencyScan, scanners: [] }), {
      project: project(),
      categories: ['dependency'],
      trigger: 'manual',
    });
    expect(scanStore.latestRuns('p1')[0]).toMatchObject({ status: 'unavailable' });
  });

  it('hands new and reopened high/critical findings to one card, and none when nothing is new', async () => {
    const cardGenerator = vi.fn().mockReturnValue({ card: { id: 'card-1' }, created: true });
    let findings = [
      finding({ severity: 'critical', fingerprint: 'a' }),
      finding({ severity: 'medium', fingerprint: 'b' }),
    ];
    const secret = scanner('secret', 'gitleaks', async () => ({ findings }));
    const d = deps({ cardGenerator, scanners: [secret] });
    const args = {
      project: project(),
      categories: ['secret' as const],
      trigger: 'manual' as const,
    };

    const first = await runAllSecurityScans(d, args);
    expect(first.cardId).toBe('card-1');
    expect(cardGenerator).toHaveBeenCalledTimes(1);
    expect(cardFingerprints(cardGenerator, 0)).toEqual(['a']);

    // Same findings again: nothing new, no card.
    await runAllSecurityScans(d, args);
    expect(cardGenerator).toHaveBeenCalledTimes(1);

    // a goes away (fixed), then comes back: a regression reaches the card.
    findings = [finding({ severity: 'medium', fingerprint: 'b' })];
    await runAllSecurityScans(d, args);
    expect(cardGenerator).toHaveBeenCalledTimes(1);
    findings = [finding({ severity: 'critical', fingerprint: 'a' }), findings[0]!];
    const reopened = await runAllSecurityScans(d, args);
    expect(reopened.newFindings.map((f) => f.fingerprint)).toEqual(['a']);
    expect(cardGenerator).toHaveBeenCalledTimes(2);
  });

  it('keeps findings queued when the card fails, and the next scan opens exactly one card', async () => {
    const cardGenerator = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('board unavailable');
      })
      .mockReturnValue({ card: { id: 'card-2' }, created: true });
    const secret = scanner('secret', 'gitleaks', async () => ({
      findings: [finding({ severity: 'critical', fingerprint: 'a' })],
    }));
    const d = deps({ cardGenerator, scanners: [secret] });
    const args = { project: project(), categories: ['secret' as const], trigger: 'push' as const };

    const failed = await runAllSecurityScans(d, args);
    expect(failed.cardId).toBeNull();
    expect(scanStore.listFindings('p1')[0]?.status).toBe('open');

    // The finding is no longer new on the next scan, but it is still owed a card.
    const retry = await runAllSecurityScans(d, args);
    expect(retry.newFindings).toEqual([]);
    expect(retry.cardId).toBe('card-2');
    expect(cardGenerator).toHaveBeenCalledTimes(2);
    expect(cardFingerprints(cardGenerator, 1)).toEqual(['a']);

    await runAllSecurityScans(d, args);
    expect(cardGenerator).toHaveBeenCalledTimes(2);
  });

  it('drops queued findings that were dismissed before the card could open', async () => {
    const cardGenerator = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('board unavailable');
      })
      .mockReturnValue({ card: { id: 'card-3' }, created: true });
    const secret = scanner('secret', 'gitleaks', async () => ({
      findings: [finding({ severity: 'critical', fingerprint: 'a' })],
    }));
    const d = deps({ cardGenerator, scanners: [secret] });
    const args = { project: project(), categories: ['secret' as const], trigger: 'push' as const };
    await runAllSecurityScans(d, args);
    const [f] = scanStore.listFindings('p1');
    scanStore.dismissFinding({ projectId: 'p1', id: f!.id });
    const retry = await runAllSecurityScans(d, args);
    expect(retry.cardId).toBeNull();
    expect(cardGenerator).toHaveBeenCalledTimes(1);
  });

  it('opens one card for new dependency and scanner findings together', async () => {
    const cardGenerator = vi.fn().mockReturnValue({ card: { id: 'card-1' }, created: true });
    const secret = scanner('secret', 'gitleaks', async () => ({
      findings: [finding({ severity: 'critical' })],
    }));
    const result = await runAllSecurityScans(
      deps({
        cardGenerator,
        runDependencyScan: dependencyScanFinding(['d1']),
        store: dependencyStore(),
        scanners: [secret],
      }),
      { project: project(), categories: ['dependency', 'secret'], trigger: 'push' },
    );
    expect(cardGenerator).toHaveBeenCalledTimes(1);
    const cardArgs = cardGenerator.mock.calls[0]?.[1] as {
      findings: Array<{ category: string }>;
      dependencyFindings: Array<{ id: string }>;
    };
    expect(cardArgs.dependencyFindings.map((f) => f.id)).toEqual(['d1']);
    expect(cardArgs.findings.map((f) => f.category)).toEqual(['secret']);
    expect(result.cardId).toBe('card-1');
  });

  it('opens a card for new dependency findings alone', async () => {
    const cardGenerator = vi.fn().mockReturnValue({ card: null, created: false });
    await runAllSecurityScans(
      deps({
        cardGenerator,
        runDependencyScan: dependencyScanFinding(['d2']),
        store: dependencyStore(),
        scanners: [],
      }),
      { project: project(), categories: ['dependency'], trigger: 'schedule' },
    );
    expect(cardGenerator).toHaveBeenCalledTimes(1);
  });

  it('opens no card when card generation is off', async () => {
    const cardGenerator = vi.fn();
    await runAllSecurityScans(
      deps({
        cardGenerator,
        scanners: [scanner('secret', 'gitleaks', async () => ({ findings: [finding()] }))],
      }),
      { project: project(), categories: ['secret'], trigger: 'manual', generateCard: false },
    );
    expect(cardGenerator).not.toHaveBeenCalled();
  });

  it('broadcasts start and finish with the run group id', async () => {
    const broadcast = vi.fn();
    const result = await runAllSecurityScans(deps({ broadcast, scanners: [] }), {
      project: project(),
      categories: ['dependency'],
      trigger: 'manual',
    });
    const events = broadcast.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(events.map((e) => e.state)).toEqual(['started', 'finished']);
    expect(events[0]).toMatchObject({
      type: 'security_scan_update',
      projectId: 'p1',
      runGroupId: result.runGroupId,
      categories: ['dependency'],
    });
  });
});

describe('AI triage', () => {
  const triageArgs = (over: Partial<Project['securityScan']> = {}) => ({
    project: project({ securityScan: { aiTriage: true, ...over } }),
    categories: ['secret' as const, 'code' as const, 'cloud' as const],
    trigger: 'manual' as const,
  });
  const verdict = '{"verdict":"likely_false_positive","explanation":"Test fixture."}';

  function triageScanners() {
    return [
      scanner('secret', 'gitleaks', async () => ({
        findings: [finding({ fingerprint: 's1', severity: 'critical' })],
      })),
      scanner('code', 'opengrep', async () => ({
        findings: [
          finding({ fingerprint: 'c1' }),
          finding({ fingerprint: 'c2', severity: 'medium' }),
        ],
      })),
      scanner('cloud', 'aws', async () => ({
        findings: [finding({ fingerprint: 'k1', filePath: undefined, resource: 'arn:x' })],
      })),
    ];
  }

  it('is off by default', async () => {
    const triageRunner = vi.fn();
    await runAllSecurityScans(deps({ scanners: triageScanners(), triageRunner }), {
      ...triageArgs(),
      project: project(),
    });
    expect(triageRunner).not.toHaveBeenCalled();
  });

  it('triages new high/critical repo findings before the export is removed and puts verdicts on the card', async () => {
    const order: string[] = [];
    cleanup.mockImplementation(async () => {
      order.push('cleanup');
    });
    const runner = vi.fn(async ({ prompt }: { prompt: string }) => {
      order.push('triage');
      expect(prompt).toContain('UNTRUSTED FINDING');
      return { output: verdict, model: 'm' };
    });
    const cardGenerator = vi.fn().mockReturnValue({ card: { id: 'card-1' }, created: true });
    await runAllSecurityScans(
      deps({ scanners: triageScanners(), triageRunner: () => ({ runner }), cardGenerator }),
      triageArgs(),
    );
    expect(runner).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['triage', 'triage', 'cleanup']);
    const triaged = scanStore.listFindings('p1').filter((f) => f.triage);
    expect(triaged.map((f) => f.fingerprint).sort()).toEqual(['c1', 's1']);
    expect(scanStore.listFindings('p1').every((f) => f.status === 'open')).toBe(true);
    const cardFindings = cardGenerator.mock.calls[0]![1].findings as Array<{
      fingerprint: string;
      triage: { verdict: string } | null;
    }>;
    expect(cardFindings.map((f) => f.fingerprint).sort()).toEqual(['c1', 'k1', 's1']);
    expect(cardFindings.find((f) => f.fingerprint === 'c1')?.triage?.verdict).toBe(
      'likely_false_positive',
    );

    // Nothing new on the next scan: no triage turn.
    runner.mockClear();
    await runAllSecurityScans(
      deps({ scanners: triageScanners(), triageRunner: () => ({ runner }), cardGenerator }),
      triageArgs(),
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it('drops an old verdict when a finding reopens and its new turn fails', async () => {
    let findings = [finding({ fingerprint: 'c1' })];
    const code = scanner('code', 'opengrep', async () => ({ findings }));
    const cardGenerator = vi.fn().mockReturnValue({ card: { id: 'card' }, created: true });
    const runner = vi.fn().mockResolvedValueOnce({ output: verdict, model: 'm' });
    const d = deps({ scanners: [code], triageRunner: () => ({ runner }), cardGenerator });
    const a = { ...triageArgs(), categories: ['code' as const] };

    await runAllSecurityScans(d, a);
    expect(scanStore.listFindings('p1')[0]?.triage?.verdict).toBe('likely_false_positive');
    findings = [];
    await runAllSecurityScans(d, a);
    expect(scanStore.listFindings('p1')[0]?.status).toBe('fixed');
    findings = [finding({ fingerprint: 'c1' })];
    runner.mockRejectedValueOnce(new Error('timed out'));
    await runAllSecurityScans(d, a);

    expect(runner).toHaveBeenCalledTimes(2);
    expect(scanStore.listFindings('p1')[0]?.triage).toBeNull();
    const last = cardGenerator.mock.calls.at(-1)![1].findings as Array<{ triage: unknown }>;
    expect(last[0]?.triage).toBeNull();
  });

  it('triages open findings that predate turning triage on, only in scanned categories', async () => {
    const runner = vi.fn(async () => ({ output: verdict, model: 'm' }));
    await runAllSecurityScans(deps({ scanners: triageScanners() }), {
      ...triageArgs(),
      project: project(),
    });
    expect(scanStore.listFindings('p1').some((f) => f.triage)).toBe(false);

    // Same findings, nothing new: the existing high/critical ones still get a verdict.
    await runAllSecurityScans(
      deps({ scanners: triageScanners(), triageRunner: () => ({ runner }) }),
      { ...triageArgs(), categories: ['code' as const] },
    );
    expect(runner).toHaveBeenCalledTimes(1);
    const triaged = scanStore.listFindings('p1').filter((f) => f.triage);
    expect(triaged.map((f) => f.fingerprint)).toEqual(['c1']);
  });

  it('gives a new high finding the slot ahead of an older untriaged critical one', async () => {
    let findings = [finding({ fingerprint: 'old', severity: 'critical' })];
    const code = scanner('code', 'opengrep', async () => ({ findings }));
    const a = { ...triageArgs({ aiTriageMaxPerRun: 1 }), categories: ['code' as const] };
    await runAllSecurityScans(deps({ scanners: [code] }), { ...a, project: project() });

    findings = [...findings, finding({ fingerprint: 'new', severity: 'high' })];
    const runner = vi.fn(async () => ({ output: verdict, model: 'm' }));
    await runAllSecurityScans(deps({ scanners: [code], triageRunner: () => ({ runner }) }), a);

    expect(runner).toHaveBeenCalledTimes(1);
    const triaged = scanStore.listFindings('p1').filter((f) => f.triage);
    expect(triaged.map((f) => f.fingerprint)).toEqual(['new']);
  });

  it('retries a finding whose triage turn failed on the next scan', async () => {
    const code = scanner('code', 'opengrep', async () => ({
      findings: [finding({ fingerprint: 'c1' })],
    }));
    const runner = vi
      .fn()
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValueOnce({ output: verdict, model: 'm' });
    const d = deps({ scanners: [code], triageRunner: () => ({ runner }) });
    const a = { ...triageArgs(), categories: ['code' as const] };

    await runAllSecurityScans(d, a);
    expect(scanStore.listFindings('p1')[0]?.triage).toBeNull();
    await runAllSecurityScans(d, a);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(scanStore.listFindings('p1')[0]?.triage?.verdict).toBe('likely_false_positive');
  });

  it('honours aiTriageMaxPerRun', async () => {
    const runner = vi.fn(async () => ({ output: verdict, model: 'm' }));
    await runAllSecurityScans(
      deps({ scanners: triageScanners(), triageRunner: () => ({ runner }) }),
      triageArgs({ aiTriageMaxPerRun: 1 }),
    );
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('still records runs, opens the card and removes the export when triage throws', async () => {
    const cardGenerator = vi.fn().mockReturnValue({ card: { id: 'card-1' }, created: true });
    const result = await runAllSecurityScans(
      deps({
        scanners: triageScanners(),
        triageRunner: () => {
          throw new Error('boom');
        },
        cardGenerator,
      }),
      triageArgs(),
    );
    expect(result.runs.map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(result.cardId).toBe('card-1');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(scanStore.listFindings('p1').every((f) => f.triage === null)).toBe(true);
  });

  it('leaves triage null when the model call fails', async () => {
    const runner = vi.fn().mockRejectedValue(new Error('quota'));
    const result = await runAllSecurityScans(
      deps({ scanners: triageScanners(), triageRunner: () => ({ runner }) }),
      triageArgs(),
    );
    expect(runner).toHaveBeenCalledTimes(2);
    expect(result.runs).toHaveLength(3);
    expect(scanStore.listFindings('p1').every((f) => f.triage === null)).toBe(true);
  });
});

describe('per-project serialization', () => {
  it('refuses a second scan of the same project while one runs', async () => {
    let release!: () => void;
    const slow = scanner(
      'secret',
      'gitleaks',
      () => new Promise((resolve) => (release = () => resolve({ findings: [] }))),
    );
    const d = deps({ scanners: [slow] });
    const first = beginSecurityScan(d, {
      project: project(),
      categories: ['secret'],
      trigger: 'manual',
    });
    expect(first).not.toBeNull();
    expect(securityScanInProgress('p1')).toMatchObject({
      runGroupId: first!.lock.runGroupId,
      trigger: 'manual',
      categories: ['secret'],
    });
    expect(beginSecurityScan(d, { project: project(), trigger: 'schedule' })).toBeNull();
    await expect(
      runAllSecurityScans(d, { project: project(), trigger: 'push' }),
    ).rejects.toBeInstanceOf(SecurityScanBusyError);
    // Another project is not blocked.
    const other = beginSecurityScan(d, {
      project: project({ id: 'p2' }),
      categories: ['dependency'],
      trigger: 'manual',
    });
    expect(other).not.toBeNull();
    await other!.done;

    await vi.waitFor(() => expect(slow.run).toHaveBeenCalled());
    const idle = whenSecurityScanIdle('p1');
    release();
    await first!.done;
    await idle;
    expect(securityScanInProgress('p1')).toBeNull();
    expect(
      beginSecurityScan(d, { project: project(), categories: ['dependency'], trigger: 'manual' }),
    ).not.toBeNull();
  });

  it('releases the lock when the scan throws', async () => {
    const d = deps({
      scanners: [],
      scanStore: {
        ...scanStore,
        recordDependencyRun: () => {
          throw new Error('db gone');
        },
      },
      runDependencyScan: vi.fn().mockResolvedValue(dependencyResult()),
      broadcast: () => {
        throw new Error('ws gone');
      },
    });
    await runAllSecurityScans(d, {
      project: project(),
      categories: ['dependency'],
      trigger: 'manual',
    });
    expect(securityScanInProgress('p1')).toBeNull();
  });
});

describe('enabledSecurityCategories', () => {
  it('turns every category on by default except cloud without an infra profile', () => {
    expect(enabledSecurityCategories(project())).toEqual(['dependency', 'secret', 'code', 'iac']);
    const withProfile = project({ awsMonitoringProfile: 'monitor' } as Partial<Project>);
    expect(enabledSecurityCategories(withProfile)).toEqual([
      'dependency',
      'secret',
      'code',
      'iac',
      'cloud',
    ]);
  });

  it('honours explicit per-category settings', () => {
    const p = project({
      securityScan: { categories: { code: false, cloud: true } },
    });
    expect(enabledSecurityCategories(p)).toEqual(['dependency', 'secret', 'iac', 'cloud']);
    const off = project({
      awsMonitoringProfile: 'monitor',
      securityScan: { categories: { cloud: false } },
    } as Partial<Project>);
    expect(enabledSecurityCategories(off)).not.toContain('cloud');
  });

  it('never scans cloud on push', () => {
    const p = project({ awsMonitoringProfile: 'monitor' } as Partial<Project>);
    expect(enabledSecurityCategories(p, 'push')).toEqual(['dependency', 'secret', 'code', 'iac']);
  });
});

describe('defaultScanners', () => {
  it('runs Trivy, zizmor and the compose pack under iac, each as its own scanner', () => {
    const iac = defaultScanners()
      .filter((s) => s.category === 'iac')
      .map((s) => s.scanner);
    expect(iac).toEqual(['trivy', 'zizmor', 'opengrep-compose']);
    const ids = defaultScanners().map((s) => `${s.category}/${s.scanner}`);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('checkSecurityTools', () => {
  it('reports binaries by their version probe and cloud by the AWS profile', async () => {
    const version = vi.fn(async (bin: string) => (bin.includes('trivy') ? null : `${bin} 1.0`));
    const tools = await checkSecurityTools(project(), { version });
    const byEngine = Object.fromEntries(tools.map((t) => [t.engine, t]));
    expect(byEngine.osv).toMatchObject({ available: true });
    expect(byEngine.gitleaks).toMatchObject({ available: true, reason: null });
    expect(byEngine.trivy).toMatchObject({ available: false, reason: 'trivy not installed' });
    expect(byEngine.zizmor).toMatchObject({
      categories: ['iac'],
      available: true,
      version: expect.stringContaining('zizmor'),
    });
    // Opengrep runs the compose pack too, so it counts for iac.
    expect(byEngine.opengrep!.categories).toEqual(['code', 'iac']);
    expect(byEngine.aws).toMatchObject({
      available: false,
      reason: 'no AWS profile; connect AWS in Infrastructure',
    });
  });
});
