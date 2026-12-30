import '../test/setup.js';
import { PAUSED, autonomy } from '../test/autonomy.js';
import Database from 'better-sqlite3';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { autofixScannerTabsAfterScan } from './category-autofix.js';
import type { SecurityAutofixDeps } from './autofix.js';
import { SCAN_BATCH_MAX_FINDINGS, type DispatchScanBatchFixResult } from './fix-batch.js';
import {
  SECURITY_SCAN_SCHEMA,
  createScanFindingsStore,
  type ScanFinding,
  type ScanFindingsStore,
  type ScanRun,
} from './scan-findings-store.js';
import type { ScanCategory, ScanFindingInput } from './scan-types.js';
import type { Project } from '../types.js';

vi.mock('../native-pr/author-user.js', () => ({
  isKnownHubUserId: (id: string | null | undefined) => !!id && id !== 'ghost',
  attributionOptional: () => true,
}));

function project(over: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    gitHost: 'agenthub',
    agents: [{ id: 'lead', name: 'Lead', engine: 'claude-code', role: 'lead' }],
    securityAutoPr: { enabled: true, categories: { code: true, iac: true } },
    ...over,
  } as unknown as Project;
}

const input = (fingerprint: string): ScanFindingInput => ({
  ruleId: 'rule',
  severity: 'high',
  title: 'Finding',
  description: 'A finding.',
  filePath: `src/${fingerprint}.ts`,
  line: 1,
  fingerprint,
  controls: [],
});

let store: ScanFindingsStore;
let dispatch: ReturnType<typeof vi.fn>;
let sessionNo = 0;
let running = false;
const log = vi.fn();

/** One scan: each scanner either reports these fingerprints or fails. */
function scan(
  scanners: Array<{ scanner: string; category: ScanCategory; found: string[] | 'failed' }>,
  at: number,
): { dependency: null; runs: ScanRun[]; newFindings: ScanFinding[] } {
  const runs: ScanRun[] = [];
  const newFindings: ScanFinding[] = [];
  for (const s of scanners) {
    const recorded = store.recordRun({
      projectId: 'p1',
      scanner: s.scanner,
      category: s.category,
      ref: 'main',
      startedAt: at,
      finishedAt: at,
      ...(s.found === 'failed'
        ? { error: 'scanner crashed' }
        : { result: { findings: s.found.map(input) } }),
    });
    runs.push(recorded.run);
    newFindings.push(...recorded.newFindings, ...recorded.reopenedFindings);
  }
  return { dependency: null, runs, newFindings };
}

const code = (found: string[] | 'failed') => ({
  scanner: 'opengrep',
  category: 'code' as const,
  found,
});

function deps(): SecurityAutofixDeps {
  return {
    stmts: { getRunningBackgroundTasks: { all: () => [] } } as never,
    config: {} as never,
    findAgent: vi.fn() as never,
    handleChat: vi.fn() as never,
    store: {} as never,
    scanStore: store,
    dispatchScanBatch: dispatch as never,
  };
}

const after = (s: ReturnType<typeof scan>, over: Partial<Project> = {}, unattended = false) =>
  autofixScannerTabsAfterScan(deps(), {
    project: project(over),
    scan: s,
    ownerUserId: unattended ? null : 'user-1',
    unattended,
    log,
    tag: 't',
  });

/** Fingerprints handed to the nth dispatch call. */
const handedIn = (n: number) =>
  (dispatch.mock.calls[n]![1].findings as ScanFinding[]).map((f) => f.fingerprint).sort();

beforeEach(() => {
  const db = new Database(':memory:');
  db.exec(SECURITY_SCAN_SCHEMA);
  store = createScanFindingsStore(db);
  log.mockReset();
  sessionNo = 0;
  running = false;
  // A batch stays running until the test says otherwise.
  dispatch = vi.fn((_deps, args): DispatchScanBatchFixResult => {
    if (running) {
      return {
        sessionId: `batch-${sessionNo}`,
        session: {} as never,
        agentId: 'lead',
        findingCount: args.findings.length,
        omittedCount: 0,
        reused: true,
        cardId: null,
      };
    }
    running = true;
    sessionNo += 1;
    return {
      sessionId: `batch-${sessionNo}`,
      session: {} as never,
      agentId: 'lead',
      findingCount: args.findings.length,
      omittedCount: 0,
      reused: false,
      cardId: null,
    };
  });
});

describe('autofixScannerTabsAfterScan', () => {
  it('hands a tab its open findings once, then starts nothing on unchanged scans', () => {
    after(scan([code(['a'])], 1000));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(handedIn(0)).toEqual(['a']);
    expect(dispatch.mock.calls[0]![1].ownerUserId).toBe('user-1');
    expect(dispatch.mock.calls[0]![1].automation).toBe('push');

    running = false;
    expect(after(scan([code(['a'])], 2000))).toBeNull();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('gives a finding found during a running batch to the next batch', () => {
    after(scan([code(['a'])], 1000));
    after(scan([code(['a', 'b'])], 2000));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.results[1]!.value.reused).toBe(true);

    // The batch ends; a scan with nothing new still owes B a session.
    running = false;
    after(scan([code(['a', 'b'])], 3000));
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(handedIn(2)).toEqual(['b']);

    running = false;
    after(scan([code(['a', 'b'])], 4000));
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('keeps a finding owed while its scanner fails, and hands it once the scanner recovers', () => {
    const trivy = (found: string[] | 'failed') => ({
      scanner: 'trivy',
      category: 'iac' as const,
      found,
    });
    const zizmor = (found: string[]) => ({ scanner: 'zizmor', category: 'iac' as const, found });
    // A batch takes zizmor's first finding, then trivy finds one while it runs.
    after(scan([trivy([]), zizmor(['z1'])], 1000));
    after(scan([trivy(['t1']), zizmor(['z1'])], 2000));

    // Trivy fails; zizmor finds something new. Only zizmor's finding is confirmed.
    running = false;
    after(scan([trivy('failed'), zizmor(['z1', 'z2'])], 3000));
    expect(handedIn(dispatch.mock.calls.length - 1)).toEqual(['z2']);

    // Trivy recovers with the same finding, nothing new anywhere: t1 is still owed.
    running = false;
    after(scan([trivy(['t1']), zizmor(['z1', 'z2'])], 4000));
    expect(handedIn(dispatch.mock.calls.length - 1)).toEqual(['t1']);
  });

  it('leaves findings past the batch cap for the next batch', () => {
    const many = Array.from({ length: SCAN_BATCH_MAX_FINDINGS + 5 }, (_, i) => `f${i}`);
    after(scan([code(many)], 1000));
    expect(dispatch.mock.calls[0]![1].findings).toHaveLength(SCAN_BATCH_MAX_FINDINGS);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('5 left for the next batch'));

    running = false;
    after(scan([code(many)], 2000));
    expect(dispatch.mock.calls[1]![1].findings).toHaveLength(5);
    const all = new Set([...handedIn(0), ...handedIn(1)]);
    expect(all.size).toBe(many.length);
  });

  it('hands a reopened finding again', () => {
    after(scan([code(['a'])], 1000));
    running = false;
    after(scan([code([])], 2000)); // a fixed
    after(scan([code(['a'])], 3000)); // a back
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(handedIn(1)).toEqual(['a']);
  });

  it('only acts on tabs whose switch is on while Auto-fix is on', () => {
    const iac = { scanner: 'zizmor', category: 'iac' as const, found: ['z'] };
    after(scan([code(['a']), iac], 1000), {
      securityAutoPr: { enabled: true, categories: { code: true } },
    } as never);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![1].category).toBe('code');

    expect(
      after(scan([code(['b'])], 2000), {
        securityAutoPr: { enabled: false, categories: { code: true } },
      } as never),
    ).toBeNull();
    expect(after(scan([code(['c'])], 3000), { gitHost: 'github' } as never)).toBeNull();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('keeps scanner tabs off by default', () => {
    expect(
      after(scan([code(['a'])], 1000), { securityAutoPr: { enabled: true } } as never),
    ).toBeNull();
  });

  it('runs unattended scans as the self-running owner, and not while paused', () => {
    expect(after(scan([code(['a'])], 1000), { autonomy: PAUSED } as never, true)).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();

    after(scan([code(['a'])], 2000), { autonomy: autonomy() } as never, true);
    expect(dispatch.mock.calls[0]![1].ownerUserId).toBe('owner-1');
  });

  it('records nothing as handed when no agent can take the batch', () => {
    dispatch.mockReturnValueOnce(null);
    const out = after(scan([code(['a'])], 1000), { agents: [] } as never);
    expect(out?.skipped[0]?.error).toMatch(/No agent is available/);
    after(scan([code(['a'])], 2000));
    expect(handedIn(1)).toEqual(['a']);
  });

  it('logs and swallows a dispatch error, and the findings stay owed', () => {
    dispatch.mockImplementationOnce(() => {
      throw new Error('db gone');
    });
    const out = after(scan([code(['a'])], 1000));
    expect(out?.skipped[0]?.error).toMatch(/db gone/);
    after(scan([code(['a'])], 2000));
    expect(handedIn(1)).toEqual(['a']);
  });

  it('hands a finding again after a scan that skipped Auto-fix reopened it during a batch', () => {
    after(scan([code(['a'])], 1000));
    expect(handedIn(0)).toEqual(['a']);
    // An explicit Autofix scan (or one in another tab's run) fixes and then
    // reopens A while the batch runs, without this helper ever being called.
    scan([code([])], 2000);
    scan([code(['a'])], 3000);

    running = false;
    after(scan([code(['a'])], 4000));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(handedIn(1)).toEqual(['a']);
  });
});
