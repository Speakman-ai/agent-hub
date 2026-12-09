import '../test/setup.js';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import {
  buildScanFindingsCardContent,
  buildSecurityCardContent,
  generateScanFindingsCard,
  generateSecurityCard,
} from './card-generation.js';
import type { ScanFinding } from './scan-findings-store.js';
import type { SecurityFindingRow } from './findings-store.js';
import { getRequest, createProject } from '../test/helpers.js';
import type supertest from 'supertest';

function row(overrides: Partial<SecurityFindingRow>): SecurityFindingRow {
  return {
    id: overrides.id ?? 'f1',
    project_id: overrides.project_id ?? 'p1',
    ecosystem: 'npm',
    package_name: overrides.package_name ?? 'lodash',
    package_version: overrides.package_version ?? '4.17.11',
    advisory_id: overrides.advisory_id ?? 'GHSA-a',
    severity: overrides.severity ?? 'high',
    summary: overrides.summary ?? 'Prototype pollution',
    fixed_version: overrides.fixed_version ?? '4.17.21',
    advisory_url: overrides.advisory_url ?? 'https://example.com/a',
    manifest_path: overrides.manifest_path ?? 'package-lock.json',
    status: 'open',
    first_seen_at: 1,
    last_seen_at: 1,
    scan_ref: 'main',
    last_scan_id: 'scan-1',
    ...overrides,
  };
}

describe('buildSecurityCardContent', () => {
  it('summarises the severity breakdown in the title and tags priority high for critical', () => {
    const { title, description, priority } = buildSecurityCardContent([
      row({ id: '1', severity: 'critical' }),
      row({ id: '2', severity: 'high', package_name: 'express' }),
      row({ id: '3', severity: 'high', package_name: 'minimist' }),
    ]);
    expect(title).toBe('[security] 3 vulnerable dependencies (1 critical, 2 high)');
    expect(priority).toBe('high');
    // Critical sorted first; bump suggestion + advisory link present.
    expect(description).toContain('**CRITICAL** `lodash@4.17.11` → bump to `4.17.21`');
    expect(description).toContain('([GHSA-a](https://example.com/a))');
  });

  it('uses the singular noun and notes when no fix is published', () => {
    const { title, description } = buildSecurityCardContent([
      row({ severity: 'medium', fixed_version: null }),
    ]);
    expect(title).toBe('[security] 1 vulnerable dependency (1 medium)');
    expect(description).toContain('(no fix published)');
  });
});

describe('generateSecurityCard', () => {
  let request: supertest.Agent;
  let getStmts: typeof import('../db.js').getStmts;

  beforeAll(async () => {
    request = await getRequest();
    ({ getStmts } = await import('../db.js'));
  });

  it('is a no-op when there are no new findings', () => {
    const result = generateSecurityCard(
      { stmts: getStmts(), broadcast: vi.fn() },
      { projectId: 'whatever', newFindings: [] },
    );
    expect(result).toEqual({ card: null, created: false });
  });

  it('creates a To Do card labelled security on the project board', async () => {
    const project = (await createProject()) as { id: string };
    const broadcast = vi.fn();
    const result = generateSecurityCard(
      { stmts: getStmts(), broadcast },
      {
        projectId: project.id,
        newFindings: [row({ project_id: project.id, severity: 'critical' })],
      },
    );
    expect(result.created).toBe(true);
    expect(broadcast).toHaveBeenCalledWith({ type: 'kanban_update', projectId: project.id });

    const board = await request.get(`/api/projects/${project.id}/board`).expect(200);
    const body = board.body as {
      columns: Array<{ id: string; name: string }>;
      cards: Array<{
        id: string;
        title: string;
        labels: string;
        column_id: string;
        priority: string;
      }>;
    };
    const card = body.cards.find((c) => c.id === result.card?.id);
    expect(card).toBeTruthy();
    expect(card?.title).toContain('[security]');
    expect(card?.labels).toBe('security,dependencies');
    expect(card?.priority).toBe('high');
    const todo = body.columns.find((c) => c.name.toLowerCase() === 'to do');
    expect(card?.column_id).toBe(todo?.id);
  });
});

function scanRow(over: Partial<ScanFinding>): ScanFinding {
  return {
    id: 'sf1',
    project_id: 'p1',
    category: 'code',
    scanner: 'opengrep',
    rule_id: 'command-injection',
    severity: 'high',
    title: 'Shell command built from input',
    description: '',
    file_path: 'server/run.ts',
    line: 12,
    resource: null,
    scope: null,
    fingerprint: 'fp',
    controls: [],
    snippet: 'exec(`git log ${name}`)',
    status: 'open',
    dismiss_reason: null,
    dismissed_by: null,
    dismissed_at: null,
    triage: null,
    first_seen_at: 1,
    last_seen_at: 1,
    last_scan_id: 'r1',
    ...over,
  };
}

describe('buildScanFindingsCardContent', () => {
  it('shows each AI triage verdict next to its finding and still lists false positives', () => {
    const { description } = buildScanFindingsCardContent('p1', [
      scanRow({
        id: 'a',
        triage: { verdict: 'likely_false_positive', explanation: 'Fixture.', triagedAt: 1 },
      }),
      scanRow({ id: 'b', title: 'Other', triage: null }),
    ]);
    expect(description).toContain(
      'Shell command built from input in `server/run.ts:12` (opengrep `command-injection`) · AI triage (advisory): likely false positive',
    );
    expect(description).toMatch(
      /\*\*HIGH\*\* Other in `server\/run.ts:12` \(opengrep `command-injection`\)$/m,
    );
  });

  it('groups findings by category with file:line or resource and links the Security page', () => {
    const { title, description, priority } = buildScanFindingsCardContent('my proj', [
      scanRow({ id: 'a', severity: 'high' }),
      scanRow({
        id: 'b',
        category: 'secret',
        scanner: 'gitleaks',
        rule_id: 'aws-access-token',
        severity: 'critical',
        title: 'AWS access key',
        file_path: 'config/prod.env',
        line: 3,
        snippet: 'AKIA****',
      }),
      scanRow({
        id: 'c',
        category: 'cloud',
        scanner: 'aws',
        rule_id: 's3-public',
        title: 'Public S3 bucket',
        file_path: null,
        line: null,
        resource: 'arn:aws:s3:::logs',
      }),
    ]);
    expect(title).toBe('[security] 3 security scan findings (1 critical, 2 high)');
    expect(priority).toBe('high');
    expect(description).toContain('[Security page](/#/security/my%20proj)');
    expect(description.indexOf('### Secrets')).toBeLessThan(description.indexOf('### Code'));
    expect(description.indexOf('### Code')).toBeLessThan(description.indexOf('### Cloud (AWS)'));
    expect(description).toContain('**CRITICAL** AWS access key in `config/prod.env:3`');
    expect(description).toContain('**HIGH** Shell command built from input in `server/run.ts:12`');
    expect(description).toContain('**HIGH** Public S3 bucket in `arn:aws:s3:::logs`');
    // Snippets, even masked ones, stay off the card.
    expect(description).not.toContain('AKIA');
    expect(description).not.toContain('git log');
  });
});

describe('buildScanFindingsCardContent with dependency findings', () => {
  it('puts dependencies in their own first section and counts them in the title', () => {
    const { title, description } = buildScanFindingsCardContent(
      'p1',
      [scanRow({ severity: 'critical', category: 'secret', title: 'Key' })],
      [row({ severity: 'medium', package_name: 'lodash' })],
    );
    expect(title).toBe('[security] 2 security scan findings (1 critical, 1 medium)');
    expect(description.indexOf('### Dependencies')).toBeLessThan(
      description.indexOf('### Secrets'),
    );
    expect(description).toContain('**MEDIUM** `lodash@4.17.11` → bump to `4.17.21`');
  });
});

describe('generateScanFindingsCard', () => {
  let getStmts: typeof import('../db.js').getStmts;

  beforeAll(async () => {
    await getRequest();
    ({ getStmts } = await import('../db.js'));
  });

  it('opens no card when nothing new is high or critical', () => {
    const broadcast = vi.fn();
    const result = generateScanFindingsCard(
      { stmts: getStmts(), broadcast },
      {
        projectId: 'whatever',
        findings: [scanRow({ severity: 'medium' }), scanRow({ id: 'x', severity: 'low' })],
      },
    );
    expect(result).toEqual({ card: null, created: false });
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('opens one card for the high and critical findings only', async () => {
    const project = (await createProject()) as { id: string };
    const result = generateScanFindingsCard(
      { stmts: getStmts(), broadcast: vi.fn() },
      {
        projectId: project.id,
        findings: [
          scanRow({ id: 'a', severity: 'critical', category: 'iac', scanner: 'trivy' }),
          scanRow({ id: 'b', severity: 'medium', title: 'Medium thing' }),
        ],
      },
    );
    expect(result.created).toBe(true);
    expect(result.card?.title).toBe('[security] 1 security scan finding (1 critical)');
    expect(result.card?.labels).toBe('security,iac');
    expect(result.card?.description).not.toContain('Medium thing');
  });

  it('opens one card for a dependency and a secret finding of the same scan', async () => {
    const project = (await createProject()) as { id: string };
    const result = generateScanFindingsCard(
      { stmts: getStmts(), broadcast: vi.fn() },
      {
        projectId: project.id,
        findings: [scanRow({ category: 'secret', scanner: 'gitleaks', severity: 'critical' })],
        dependencyFindings: [row({ project_id: project.id, severity: 'high' })],
      },
    );
    expect(result.created).toBe(true);
    expect(result.card?.labels).toBe('security,dependencies,secret');
    expect(result.card?.description).toContain('### Dependencies');
    expect(result.card?.description).toContain('### Secrets');
  });
});
