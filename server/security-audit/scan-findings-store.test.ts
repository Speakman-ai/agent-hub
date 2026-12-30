import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  SECURITY_SCAN_SCHEMA,
  createScanFindingsStore,
  migrateSecurityScanSchema,
  redactSecretSnippet,
  type ScanFindingsStore,
} from './scan-findings-store.js';
import type { ScanFindingInput } from './scan-types.js';

function finding(over: Partial<ScanFindingInput> = {}): ScanFindingInput {
  return {
    ruleId: 'sql-injection',
    severity: 'high',
    title: 'SQL built from request input',
    description: 'User input reaches a raw query.',
    filePath: 'server/db.ts',
    line: 10,
    fingerprint: 'fp-1',
    controls: ['SOC2-CC6.1'],
    ...over,
  };
}

let db: Database.Database;
let store: ScanFindingsStore;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(SECURITY_SCAN_SCHEMA);
  store = createScanFindingsStore(db);
});

const run = (findings: ScanFindingInput[], at: number, extra: object = {}) =>
  store.recordRun({
    projectId: 'p1',
    scanner: 'opengrep',
    category: 'code',
    ref: 'main',
    startedAt: at,
    finishedAt: at,
    result: { findings, toolVersion: '1.2.3' },
    ...extra,
  });

describe('scan findings store', () => {
  it('creates its tables idempotently', () => {
    expect(() => db.exec(SECURITY_SCAN_SCHEMA)).not.toThrow();
  });

  it('inserts new findings and upserts by (scanner, rule, fingerprint)', () => {
    const first = run([finding()], 1000);
    expect(first.newFindings).toHaveLength(1);
    expect(first.run).toMatchObject({
      status: 'succeeded',
      finding_count: 1,
      new_count: 1,
      tool_version: '1.2.3',
    });
    expect(first.newFindings[0]).toMatchObject({
      category: 'code',
      status: 'open',
      controls: ['SOC2-CC6.1'],
      line: 10,
      triage: null,
    });

    const second = run([finding({ line: 12, severity: 'critical' })], 2000);
    expect(second.newFindings).toHaveLength(0);
    expect(second.updated).toBe(1);
    const all = store.listFindings('p1');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      line: 12,
      severity: 'critical',
      first_seen_at: 1000,
      last_seen_at: 2000,
    });
  });

  it('marks findings fixed when a successful run of the same scanner no longer reports them', () => {
    run([finding(), finding({ fingerprint: 'fp-2' })], 1000);
    // Another scanner's findings are outside this scanner's sweep.
    store.recordRun({
      projectId: 'p1',
      scanner: 'gitleaks',
      category: 'secret',
      startedAt: 1000,
      finishedAt: 1000,
      result: { findings: [finding({ ruleId: 'aws-key', fingerprint: 'k' })] },
    });
    // Same-millisecond second run: the sweep keys on run id, not time.
    const s = run([finding()], 1000);
    expect(s.fixed).toBe(1);
    expect(s.run.fixed_count).toBe(1);
    const byFp = Object.fromEntries(store.listFindings('p1').map((f) => [f.fingerprint, f.status]));
    expect(byFp).toEqual({ 'fp-1': 'open', 'fp-2': 'fixed', k: 'open' });
  });

  it('keeps findings open in files a partial run could not fully read', () => {
    run(
      [
        finding({ fingerprint: 'in-broken', filePath: 'server/broken.ts' }),
        finding({ fingerprint: 'in-ok', filePath: 'server/ok.ts' }),
      ],
      1000,
    );
    // The next run parsed server/broken.ts only partly and reported nothing.
    const partial = run([], 2000, {
      result: { findings: [], incompletePaths: ['server/broken.ts'] },
    });
    expect(partial.fixed).toBe(1);
    const byFp = Object.fromEntries(store.listFindings('p1').map((f) => [f.fingerprint, f.status]));
    expect(byFp).toEqual({ 'in-broken': 'open', 'in-ok': 'fixed' });
    // Once the file parses again, its absence is evidence.
    run([], 3000);
    expect(store.listFindings('p1', { status: 'open' })).toEqual([]);
  });

  it('reopens a fixed finding that comes back and reports it as reopened', () => {
    run([finding()], 1000);
    run([], 2000);
    expect(store.listFindings('p1')[0].status).toBe('fixed');
    const s = run([finding()], 3000);
    expect(s.newFindings).toHaveLength(0);
    expect(s.reopenedFindings).toHaveLength(1);
    expect(s.reopenedFindings[0].status).toBe('open');
  });

  it('a failed run records itself and clears nothing', () => {
    run([finding()], 1000);
    const s = store.recordRun({
      projectId: 'p1',
      scanner: 'opengrep',
      category: 'code',
      startedAt: 2000,
      finishedAt: 2000,
      error: 'timed out',
    });
    expect(s.run).toMatchObject({ status: 'failed', error: 'timed out', fixed_count: 0 });
    expect(s.fixed).toBe(0);
    expect(store.listFindings('p1')[0].status).toBe('open');
  });

  it('an unavailable run records itself, ignores any findings and clears nothing', () => {
    run([finding()], 1000);
    const s = run([finding({ fingerprint: 'other' })], 2000, {
      result: { findings: [finding({ fingerprint: 'other' })], unavailable: 'opengrep not found' },
    });
    expect(s.run).toMatchObject({ status: 'unavailable', error: 'opengrep not found' });
    expect(s.newFindings).toHaveLength(0);
    const all = store.listFindings('p1');
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('open');
  });

  it('dismissed findings stay dismissed across re-scans and keep the reason', () => {
    const s = run([finding()], 1000);
    const dismissed = store.dismissFinding({
      projectId: 'p1',
      id: s.newFindings[0].id,
      reason: 'test fixture',
      dismissedBy: 'u1',
      now: 1500,
    });
    expect(dismissed).toMatchObject({
      status: 'dismissed',
      dismiss_reason: 'test fixture',
      dismissed_by: 'u1',
      dismissed_at: 1500,
    });
    const again = run([finding()], 2000);
    expect(again.newFindings).toHaveLength(0);
    expect(again.reopenedFindings).toHaveLength(0);
    expect(store.getFinding('p1', s.newFindings[0].id)?.status).toBe('dismissed');
    // The sweep only touches open rows, so an absent dismissed finding stays dismissed.
    run([], 3000);
    expect(store.getFinding('p1', s.newFindings[0].id)?.status).toBe('dismissed');
  });

  it('dismiss returns null for an unknown id or another project', () => {
    const s = run([finding()], 1000);
    expect(store.dismissFinding({ projectId: 'p1', id: 'nope' })).toBeNull();
    expect(store.dismissFinding({ projectId: 'p2', id: s.newFindings[0].id })).toBeNull();
  });

  it('never persists a raw secret', () => {
    const secret = 'AKIAABCDEFGHIJKLMNOP';
    const s = store.recordRun({
      projectId: 'p1',
      scanner: 'gitleaks',
      category: 'secret',
      startedAt: 1000,
      finishedAt: 1000,
      result: {
        findings: [
          finding({ ruleId: 'aws-access-key', fingerprint: 'a', snippet: secret }),
          finding({ ruleId: 'short', fingerprint: 'b', snippet: 'abc123' }),
        ],
      },
    });
    const [a, b] = s.newFindings;
    expect(a.snippet).toBe('AKIA****');
    expect(b.snippet).toBe('****');
    const raw = db.prepare('SELECT snippet FROM security_scan_findings').all() as Array<{
      snippet: string;
    }>;
    for (const r of raw) expect(r.snippet).not.toContain('ABCDEFGH');
  });

  it('keeps non-secret snippets but caps their length', () => {
    const s = run([finding({ snippet: 'x'.repeat(2000) })], 1000);
    expect(s.newFindings[0].snippet).toHaveLength(500);
  });

  it('redactSecretSnippet keeps at most a 4-character prefix', () => {
    expect(redactSecretSnippet('ghp_0123456789abcdef')).toBe('ghp_****');
    expect(redactSecretSnippet('12345678')).toBe('****');
  });

  it('counts open findings by category and severity', () => {
    run([finding(), finding({ fingerprint: 'fp-2', severity: 'low' })], 1000);
    const s = store.recordRun({
      projectId: 'p1',
      scanner: 'aws',
      category: 'cloud',
      startedAt: 1000,
      finishedAt: 1000,
      result: {
        findings: [
          finding({ ruleId: 's3-public', fingerprint: 'arn:aws:s3:::b', severity: 'critical' }),
        ],
      },
    });
    store.dismissFinding({ projectId: 'p1', id: s.newFindings[0].id });
    const counts = store.countOpenByCategory('p1');
    expect(counts.code).toEqual({ critical: 0, high: 1, medium: 0, low: 1, unknown: 0 });
    expect(counts.cloud.critical).toBe(0);
    expect(counts.secret).toEqual({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 });
  });

  it('filters the list by status and category', () => {
    run([finding()], 1000);
    store.recordRun({
      projectId: 'p1',
      scanner: 'trivy',
      category: 'iac',
      startedAt: 1000,
      finishedAt: 1000,
      result: { findings: [finding({ ruleId: 'AVD-DS-0002', fingerprint: 'Dockerfile' })] },
    });
    expect(store.listFindings('p1', { category: 'iac' }).map((f) => f.scanner)).toEqual(['trivy']);
    expect(store.listFindings('p1', { status: 'fixed' })).toEqual([]);
    expect(store.listFindings('p2')).toEqual([]);
  });

  it('stores triage as advisory data without changing status', () => {
    const s = run([finding()], 1000);
    const t = store.setTriage('p1', s.newFindings[0].id, {
      verdict: 'likely_false_positive',
      explanation: 'Constant input.',
      triagedAt: 1100,
    });
    expect(t).toMatchObject({ status: 'open', triage: { verdict: 'likely_false_positive' } });
  });

  it('lists runs newest first, filterable by scanner', () => {
    run([], 1000);
    run([], 2000, { error: 'boom', result: undefined });
    const runs = store.listRuns('p1', { scanner: 'opengrep' });
    expect(runs.map((r) => r.status)).toEqual(['failed', 'succeeded']);
  });
});

describe('not evaluated rules', () => {
  const cloud = (ruleId: string, fp: string): ScanFindingInput =>
    finding({ ruleId, fingerprint: fp, filePath: undefined, line: undefined, resource: fp });
  const cloudRun = (findings: ScanFindingInput[], at: number, notEvaluated?: object[]) =>
    store.recordRun({
      projectId: 'p1',
      scanner: 'aws',
      category: 'cloud',
      startedAt: at,
      finishedAt: at,
      result: { findings, notEvaluated } as never,
    });

  it('keeps open findings of a rule the run could not evaluate, and sweeps the rest', () => {
    cloudRun(
      [cloud('aws.iam.user-mfa', 'u1'), cloud('aws.ec2.ebs-default-encryption', 'r1')],
      1000,
    );
    const second = cloudRun([], 2000, [
      { ruleId: 'aws.iam.user-mfa', reason: 'access denied: iam:GetCredentialReport' },
    ]);
    expect(second.fixed).toBe(1);
    const byRule = Object.fromEntries(store.listFindings('p1').map((f) => [f.rule_id, f.status]));
    expect(byRule).toEqual({
      'aws.iam.user-mfa': 'open',
      'aws.ec2.ebs-default-encryption': 'fixed',
    });
    expect(second.run.not_evaluated).toEqual([
      { ruleId: 'aws.iam.user-mfa', reason: 'access denied: iam:GetCredentialReport' },
    ]);
    expect(store.listRuns('p1', { scanner: 'aws' })[0].not_evaluated).toEqual(
      second.run.not_evaluated,
    );
  });

  it('records null when every rule ran', () => {
    const r = cloudRun([], 1000);
    expect(r.run.not_evaluated).toBeNull();
  });

  it('adds the not_evaluated column to a runs table that predates it', () => {
    const legacy = new Database(':memory:');
    legacy.exec(SECURITY_SCAN_SCHEMA.replace(',\n    not_evaluated TEXT', ''));
    expect(() => legacy.prepare('SELECT not_evaluated FROM security_scan_runs').get()).toThrow();
    migrateSecurityScanSchema(legacy);
    migrateSecurityScanSchema(legacy);
    expect(() =>
      legacy.prepare('SELECT not_evaluated FROM security_scan_runs').get(),
    ).not.toThrow();
  });
});

describe('covered scopes', () => {
  const scoped = (fp: string, scope: string): ScanFindingInput =>
    finding({ ruleId: 'r', fingerprint: fp, filePath: undefined, line: undefined, scope });
  const rec = (findings: ScanFindingInput[], at: number, coveredScopes?: string[]) =>
    store.recordRun({
      projectId: 'p1',
      scanner: 'aws',
      category: 'cloud',
      startedAt: at,
      finishedAt: at,
      result: { findings, coveredScopes },
    });

  it('sweeps only findings whose scope the run covered', () => {
    rec([scoped('a', 'acct/eu-west-1'), scoped('b', 'acct/us-east-1')], 1000);
    expect(store.listFindings('p1')[0].scope).toMatch(/^acct\//);
    const r = rec([], 2000, ['acct/us-east-1']);
    expect(r.fixed).toBe(1);
    const status = Object.fromEntries(store.listFindings('p1').map((f) => [f.scope, f.status]));
    expect(status).toEqual({ 'acct/eu-west-1': 'open', 'acct/us-east-1': 'fixed' });
  });

  it('leaves unscoped rows alone when the run reports coverage', () => {
    rec([finding({ ruleId: 'r', fingerprint: 'old' })], 1000);
    expect(rec([], 2000, ['acct/global']).fixed).toBe(0);
  });

  it('adds the scope column to a findings table that predates it', () => {
    const legacy = new Database(':memory:');
    legacy.exec(SECURITY_SCAN_SCHEMA.replace('\n    scope TEXT,', ''));
    expect(() => legacy.prepare('SELECT scope FROM security_scan_findings').get()).toThrow();
    migrateSecurityScanSchema(legacy);
    expect(() => legacy.prepare('SELECT scope FROM security_scan_findings').get()).not.toThrow();
  });
});

describe('card queue', () => {
  it('queues high/critical new findings with the run and clears them only on delivery', () => {
    store.recordRun({
      projectId: 'p1',
      scanner: 'opengrep',
      category: 'code',
      startedAt: 1,
      finishedAt: 2,
      queueCard: true,
      result: {
        findings: [
          finding({ fingerprint: 'hi', severity: 'high' }),
          finding({ fingerprint: 'med', severity: 'medium' }),
        ],
      },
    });
    store.queueCardFindings('p1', 'dependency', ['dep-1']);
    const high = store.listFindings('p1').find((f) => f.fingerprint === 'hi')!;

    expect(() =>
      store.deliverPendingCard('p1', () => {
        throw new Error('card failed');
      }),
    ).toThrow('card failed');
    const seen = store.deliverPendingCard('p1', (pending) => pending);
    expect(seen).toEqual({ dependency: ['dep-1'], scan: [high.id] });
    expect(store.deliverPendingCard('p1', (pending) => pending)).toEqual({
      dependency: [],
      scan: [],
    });
  });

  it('queues nothing without queueCard', () => {
    store.recordRun({
      projectId: 'p1',
      scanner: 'opengrep',
      category: 'code',
      startedAt: 1,
      finishedAt: 2,
      result: { findings: [finding({ severity: 'critical' })] },
    });
    expect(store.deliverPendingCard('p1', (p) => p)).toEqual({ dependency: [], scan: [] });
  });
});

describe('allowlist suppression', () => {
  const R1 = 'allowlisted: path ^docs/';
  const R2 = 'allowlisted: stopword example';
  const one = () => store.listFindings('p1')[0]!;

  it('records a new allowlisted finding as dismissed, not new and not fixed', () => {
    const out = run([finding({ suppressedBy: R1 })], 1000, { queueCard: true });
    expect(out.newFindings).toHaveLength(0);
    expect(one()).toMatchObject({
      status: 'dismissed',
      dismiss_reason: R1,
      dismissed_by: 'allowlist',
      dismissed_at: 1000,
    });
    // Still reported next run: stays dismissed, never swept to fixed.
    const again = run([finding({ suppressedBy: R1 })], 2000);
    expect(again.fixed).toBe(0);
    expect(one()).toMatchObject({ status: 'dismissed', dismissed_at: 1000 });
  });

  it('dismisses an open finding once an entry matches and reopens it when the entry is removed', () => {
    run([finding()], 1000);
    run([finding({ suppressedBy: R1 })], 2000);
    expect(one()).toMatchObject({ status: 'dismissed', dismiss_reason: R1 });
    run([finding({ suppressedBy: R2 })], 3000);
    expect(one()).toMatchObject({ status: 'dismissed', dismiss_reason: R2, dismissed_at: 3000 });
    const reopened = run([finding()], 4000);
    expect(reopened.reopenedFindings.map((f) => f.status)).toEqual(['open']);
    expect(one()).toMatchObject({
      status: 'open',
      dismiss_reason: null,
      dismissed_by: null,
      dismissed_at: null,
    });
  });

  it("never overrides or reopens a person's dismissal", () => {
    run([finding()], 1000);
    const id = one().id;
    store.dismissFinding({ projectId: 'p1', id, reason: 'test key', dismissedBy: 'u1' });
    run([finding({ suppressedBy: R1 })], 2000);
    expect(one()).toMatchObject({
      status: 'dismissed',
      dismiss_reason: 'test key',
      dismissed_by: 'u1',
    });
    run([finding()], 3000);
    expect(one()).toMatchObject({ status: 'dismissed', dismissed_by: 'u1' });
  });

  it('marks an allowlisted finding fixed once the scan stops reporting it', () => {
    run([finding({ suppressedBy: R1 })], 1000);
    const out = run([], 2000);
    expect(out.fixed).toBe(1);
    expect(one()).toMatchObject({ status: 'fixed', dismiss_reason: null, dismissed_by: null });
  });
});

describe('Auto-fix handed records', () => {
  it('lives only while the finding is open, whoever changes its status', () => {
    run([finding({ fingerprint: 'a' }), finding({ fingerprint: 'b' })], 1000);
    const [a, b] = store
      .listFindings('p1')
      .sort((x, y) => x.fingerprint.localeCompare(y.fingerprint));
    store.markAutofixHanded('p1', [a!.id, b!.id], 'batch-1');
    expect(store.autofixHandedIds('p1')).toEqual(new Set([a!.id, b!.id]));

    // A run that fixes A drops its record; reopening it later starts clean.
    run([finding({ fingerprint: 'b' })], 2000);
    expect(store.autofixHandedIds('p1')).toEqual(new Set([b!.id]));
    const reopened = run([finding({ fingerprint: 'a' }), finding({ fingerprint: 'b' })], 3000);
    expect(reopened.reopenedFindings.map((f) => f.id)).toEqual([a!.id]);
    expect(store.autofixHandedIds('p1')).toEqual(new Set([b!.id]));

    // A person's dismissal drops it too.
    store.dismissFinding({ projectId: 'p1', id: b!.id, reason: 'accepted risk' });
    expect(store.autofixHandedIds('p1')).toEqual(new Set());
  });

  it('keeps records through a failed run', () => {
    run([finding({ fingerprint: 'a' })], 1000);
    const [a] = store.listFindings('p1');
    store.markAutofixHanded('p1', [a!.id], 'batch-1');
    store.recordRun({
      projectId: 'p1',
      scanner: 'opengrep',
      category: 'code',
      ref: 'main',
      startedAt: 2000,
      finishedAt: 2000,
      error: 'crashed',
    });
    expect(store.autofixHandedIds('p1')).toEqual(new Set([a!.id]));
  });
});
