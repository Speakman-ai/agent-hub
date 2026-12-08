import '../../test/setup.js';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runScannerMock, toolVersionMock } = vi.hoisted(() => ({
  runScannerMock: vi.fn(),
  toolVersionMock: vi.fn(),
}));

vi.mock('../scanner-exec.js', () => ({ runScanner: runScannerMock }));
vi.mock('../tool-runner.js', () => ({ toolVersion: toolVersionMock }));

import { parse as parseToml } from 'smol-toml';
import {
  CIS_AWS_ACCESS_KEY_ROTATION,
  GITLEAKS_REPORT_TEMPLATE,
  SOC2_LOGICAL_ACCESS,
  SecretScanError,
  buildTrustedGitleaksConfig,
  classifySecretRule,
  createRepoRulesSecretsScanner,
  createSecretsScanner,
  mapGitleaksReport,
  maskedSnippet,
  repoRuleId,
  secretFingerprint,
  secretsScanners,
  type GitleaksResult,
} from './secrets.js';

const PRIVATE_KEY =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAuZ9fixturekeymaterial\n-----END RSA PRIVATE KEY-----';
const AWS_KEY = 'AKIAQWERTYUIOPASDF12';
const PASSWORD = 'hunter2-correct-horse-battery';

/**
 * A report entry as {@link GITLEAKS_REPORT_TEMPLATE} writes it: Go's `len`
 * and `trunc 4` count bytes, and its JSON shows a cut character as U+FFFD.
 */
function hit(ruleId: string, file: string, line: number, secret: string): GitleaksResult {
  const bytes = Buffer.from(secret, 'utf8');
  return {
    RuleID: ruleId,
    Description: `gitleaks description of ${ruleId}`,
    File: file,
    StartLine: line,
    EndLine: line,
    SecretSha256: createHash('sha256').update(bytes).digest('hex'),
    SecretLength: bytes.length,
    SecretPrefix: bytes.length >= 12 ? bytes.subarray(0, 4).toString('utf8') : '',
  };
}

function report(pad = 0, aws = AWS_KEY): GitleaksResult[] {
  return [
    hit('private-key', 'deploy/id_rsa', 1 + pad, PRIVATE_KEY),
    hit('aws-access-token', './server/foo.ts', 2 + pad, aws),
    hit('generic-api-key', 'config/app.env', 3 + pad, PASSWORD),
  ];
}

function exportTree(tree: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secrets-export-'));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

beforeEach(() => {
  runScannerMock.mockReset();
  toolVersionMock.mockReset().mockResolvedValue('8.30.1');
});

describe('GITLEAKS_REPORT_TEMPLATE', () => {
  it('uses the secret only through a hash, its length or a 4-byte prefix', () => {
    const before = GITLEAKS_REPORT_TEMPLATE.split('$f.Secret').slice(0, -1);
    expect(before.length).toBe(4);
    for (const text of before) expect(text).toMatch(/(sha256sum |len |trunc 4 )$/);
    expect(GITLEAKS_REPORT_TEMPLATE).not.toMatch(/\.Match\b|\.Line\b/);
    // The prefix is only taken from secrets of 12 bytes or more.
    expect(GITLEAKS_REPORT_TEMPLATE).toContain(
      '{{ if ge (len $f.Secret) 12 }}{{ toJson (trunc 4 $f.Secret) }}',
    );
  });
});

describe('mapGitleaksReport', () => {
  it('maps rule, file, line, severity, title, controls and snippet', () => {
    const findings = mapGitleaksReport(report());
    expect(findings.map((f) => [f.ruleId, f.filePath, f.line, f.severity, f.snippet])).toEqual([
      ['private-key', 'deploy/id_rsa', 1, 'critical', '----********'],
      ['aws-access-token', 'server/foo.ts', 2, 'critical', 'AKIA********'],
      ['generic-api-key', 'config/app.env', 3, 'high', 'hunt********'],
    ]);
    expect(findings[1]!.title).toBe('AWS credential in server/foo.ts');
    expect(findings[1]!.description).toBe('gitleaks description of aws-access-token');
    expect(findings[0]!.controls).toEqual([SOC2_LOGICAL_ACCESS]);
    expect(findings[1]!.controls).toEqual([CIS_AWS_ACCESS_KEY_ROTATION, SOC2_LOGICAL_ACCESS]);
    expect(findings[1]!.fingerprint).toBe(
      secretFingerprint('server/foo.ts', 'aws-access-token', report()[1]!.SecretSha256!),
    );
  });

  it('never carries a raw secret', () => {
    const out = JSON.stringify(mapGitleaksReport(report()));
    for (const secret of [PRIVATE_KEY, AWS_KEY, PASSWORD, 'MIIEowIBAAKCAQEA', 'hunter2']) {
      expect(out).not.toContain(secret);
    }
  });

  it('keeps the fingerprint when only the line moves', () => {
    const before = mapGitleaksReport(report());
    const moved = mapGitleaksReport(report(4000));
    expect(moved.map((f) => f.fingerprint)).toEqual(before.map((f) => f.fingerprint));
    expect(moved.map((f) => f.line)).toEqual([4001, 4002, 4003]);
  });

  it('changes the fingerprint when the file, rule or secret changes', () => {
    const base = mapGitleaksReport([hit('aws-access-token', 'a.ts', 1, AWS_KEY)])[0]!;
    for (const other of [
      hit('aws-access-token', 'b.ts', 1, AWS_KEY),
      hit('generic-api-key', 'a.ts', 1, AWS_KEY),
      hit('aws-access-token', 'a.ts', 1, 'AKIAQWERTYUIOPASDF13'),
    ]) {
      expect(mapGitleaksReport([other])[0]!.fingerprint).not.toBe(base.fingerprint);
    }
  });

  it('keeps different secrets apart wherever they sit, and follows rotation', () => {
    const a = 'AKIAAAAAAAAAAAAAAAAA';
    const b = 'AKIABBBBBBBBBBBBBBBB';
    const c = 'AKIACCCCCCCCCCCCCCCC';
    const found = mapGitleaksReport([
      hit('aws-access-token', 'big.js', 330_001, a),
      hit('aws-access-token', 'big.js', 330_002, b),
      hit('aws-access-token', 'same-line.js', 1, a),
      hit('aws-access-token', 'same-line.js', 1, b),
    ]);
    expect(new Set(found.map((f) => f.fingerprint)).size).toBe(4);
    const rotated = mapGitleaksReport([
      hit('aws-access-token', 'big.js', 330_001, a),
      hit('aws-access-token', 'big.js', 330_002, c),
    ]);
    expect(rotated[0]!.fingerprint).toBe(found[0]!.fingerprint);
    expect(rotated[1]!.fingerprint).not.toBe(found[1]!.fingerprint);
  });

  it('merges the same secret twice in one file into its first line', () => {
    const findings = mapGitleaksReport([
      hit('aws-access-token', 'a.ts', 30, AWS_KEY),
      hit('aws-access-token', 'a.ts', 5, AWS_KEY),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.line).toBe(5);
  });

  it('refuses a report that is not an array or lacks secret hashes', () => {
    expect(() => mapGitleaksReport({ findings: [] })).toThrow(SecretScanError);
    expect(() => mapGitleaksReport([hit('aws-access-token', 'a.ts', 1, AWS_KEY), 'x'])).toThrow(
      SecretScanError,
    );
    const redacted = { ...hit('aws-access-token', 'a.ts', 1, AWS_KEY), SecretSha256: undefined };
    expect(() => mapGitleaksReport([redacted])).toThrow(/no secret hash/);
    expect(() => mapGitleaksReport([{ ...redacted, SecretSha256: 'REDACTED' }])).toThrow(
      SecretScanError,
    );
  });
});

describe('maskedSnippet', () => {
  it('keeps the 4-byte prefix only when it is whole', () => {
    expect(maskedSnippet('AKIA')).toBe('AKIA********');
    expect(maskedSnippet('')).toBe('****');
    expect(maskedSnippet(undefined)).toBe('****');
    // trunc 4 cut a multi-byte character.
    expect(maskedSnippet(hit('x', 'f', 1, 'é1234567890abc').SecretPrefix)).toBe('é12********');
    expect(maskedSnippet(hit('x', 'f', 1, '😀é1234567890').SecretPrefix)).toBe('😀********');
    expect(maskedSnippet(hit('x', 'f', 1, 'ab😀1234567890').SecretPrefix)).toBe('****');
  });
});

describe('classifySecretRule', () => {
  it.each([
    ['private-key', 'critical'],
    ['pkcs12-private-key', 'critical'],
    ['aws-access-token', 'critical'],
    ['gcp-api-key', 'critical'],
    ['azure-ad-client-secret', 'critical'],
    ['stripe-access-token', 'critical'],
    ['github-pat', 'critical'],
    ['gitlab-pat', 'critical'],
    ['slack-bot-token', 'critical'],
    ['generic-api-key', 'high'],
    ['jwt', 'high'],
    [repoRuleId('internal-token'), 'high'],
  ])('%s is %s', (rule, severity) => {
    expect(classifySecretRule(rule).severity).toBe(severity);
  });
});

describe('buildTrustedGitleaksConfig', () => {
  const repoToml = `
title = "repo"
[extend]
useDefault = false
path = "/etc/agent-hub/secrets.toml"
disabledRules = ["aws-access-token"]

[allowlist]
paths = [".*"]

[[allowlists]]
regexes = [".*"]

[[rules]]
id = "internal-token"
description = "Internal service token"
regex = '''itk_[a-z0-9]{32}'''
secretGroup = 0
keywords = ["itk_"]
tags = ["internal"]
skipReport = true
[rules.allowlist]
description = "fixtures"
paths = ['''fixtures/''']

[[rules]]
id = "aws-access-token"
regex = '''never-matches'''
`;

  it('holds only the repo detection rules, renamed, and nothing that hides findings', () => {
    const out = buildTrustedGitleaksConfig(repoToml)!;
    expect(parseToml(out)).toEqual({
      rules: [
        {
          id: repoRuleId('internal-token'),
          regex: 'itk_[a-z0-9]{32}',
          secretGroup: 0,
          keywords: ['itk_'],
          allowlists: [{ paths: ['fixtures/'] }],
        },
        { id: repoRuleId('aws-access-token'), regex: 'never-matches' },
      ],
    });
    expect(out).not.toContain('/etc/agent-hub');
    expect(out).not.toContain('Internal service token');
  });

  it('returns null for a config it cannot fully use', () => {
    expect(buildTrustedGitleaksConfig('[[rules]\nid =')).toBeNull();
    expect(buildTrustedGitleaksConfig('[[rules]]\nid = "no-pattern"\n')).toBeNull();
  });
});

describe('repoRuleId', () => {
  it.each(['internal-token', AWS_KEY, 'hunter2-correct-horse-battery', 'Has Spaces'])(
    'hashes %s to a stable id',
    (id) => {
      expect(repoRuleId(id)).toMatch(/^repo-rule-[0-9a-f]{10}$/);
      expect(repoRuleId(id)).toBe(repoRuleId(id));
      expect(repoRuleId(id)).not.toContain(id);
    },
  );
});

/** gitleaks as it behaves: a config holding a rule it cannot compile fails to load. */
function engine(builtinReport: unknown, repoReport: unknown = []) {
  const calls: { target: string; config: string | null; template: string | null }[] = [];
  runScannerMock.mockImplementation(async (opts: Record<string, unknown>) => {
    const cfgPath = opts.gitleaksConfigPath as string | undefined;
    const tplPath = opts.gitleaksReportTemplate as string | undefined;
    const cfg = cfgPath ? readFileSync(cfgPath, 'utf8') : null;
    calls.push({
      target: opts.target as string,
      config: cfg,
      template: tplPath ? readFileSync(tplPath, 'utf8') : null,
    });
    if (cfg && (cfg.includes('"["') || cfg.includes('secretGroup = 5'))) {
      return { ok: false, reason: 'failed', message: 'gitleaks exited with code 1' };
    }
    const json = cfg ? repoReport : builtinReport;
    return { ok: true, json, exitCode: 0, stderr: '', skipped: [] };
  });
  return calls;
}

describe('built-in secrets scanner', () => {
  it('scans the export with the default rules through the hashing template', async () => {
    const dir = exportTree({ 'a.ts': 'x' });
    const calls = engine(report());
    const scanner = createSecretsScanner({ bin: '/opt/gitleaks' });
    expect(scanner.category).toBe('secret');
    expect(scanner.scanner).toBe('gitleaks');
    const result = await scanner.run({ projectId: 'p', ref: 'abc', workdir: dir });
    const opts = runScannerMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts).toMatchObject({ engine: 'gitleaks', target: dir, bin: '/opt/gitleaks' });
    expect(opts.gitleaksConfigPath).toBeUndefined();
    expect(calls[0]!.template).toBe(GITLEAKS_REPORT_TEMPLATE);
    const tpl = opts.gitleaksReportTemplate as string;
    expect(tpl.startsWith(dir)).toBe(false);
    expect(() => readFileSync(tpl)).toThrow();
    expect(result.findings).toEqual(mapGitleaksReport(report()));
    expect(result.toolVersion).toBe('8.30.1');
    expect(toolVersionMock).toHaveBeenCalledWith('/opt/gitleaks', ['version']);
  });

  it('never reads the repo config', async () => {
    const dir = exportTree({
      '.gitleaks.toml': '[allowlist]\npaths = [".*"]\n[[rules]]\nid = "broken"\nregex = "["\n',
    });
    const calls = engine(report());
    const result = await createSecretsScanner().run({ projectId: 'p', ref: 'r', workdir: dir });
    expect(calls.map((c) => [c.target, c.config])).toEqual([[dir, null]]);
    expect(result.findings).toHaveLength(3);
  });

  it('fails rather than storing weaker identities when the report has no hashes', async () => {
    runScannerMock.mockResolvedValue({
      ok: true,
      json: [{ RuleID: 'aws-access-token', File: 'a.ts', Secret: 'REDACTED' }],
      exitCode: 0,
      stderr: '',
      skipped: [],
    });
    await expect(
      createSecretsScanner().run({ projectId: 'p', ref: 'r', workdir: exportTree({}) }),
    ).rejects.toBeInstanceOf(SecretScanError);
  });

  it('reports unavailable when gitleaks is missing', async () => {
    runScannerMock.mockResolvedValue({ ok: false, reason: 'unavailable', message: 'x' });
    await expect(
      createSecretsScanner().run({ projectId: 'p', ref: 'r', workdir: exportTree({}) }),
    ).resolves.toEqual({ findings: [], unavailable: 'gitleaks not installed' });
  });

  it('reports unavailable without a workdir and does not run', async () => {
    const result = await createSecretsScanner().run({ projectId: 'p', ref: 'r' });
    expect(result.unavailable).toBeTruthy();
    expect(runScannerMock).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'failed', 'aborted', 'output_too_large'] as const)(
    'throws a typed error on %s',
    async (reason) => {
      runScannerMock.mockResolvedValue({ ok: false, reason, message: `gitleaks ${reason}` });
      const err = await createSecretsScanner()
        .run({ projectId: 'p', ref: 'r', workdir: exportTree({}) })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SecretScanError);
      expect((err as SecretScanError).reason).toBe(reason);
    },
  );
});

describe('repo-rules secrets scanner', () => {
  const TOKEN = 'itk_a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4';
  const tokenHit = (ruleId: string) => ({
    ...hit(ruleId, 't.ts', 2, TOKEN),
    // gitleaks reports a repo rule's own description.
    Description: `Internal token like ${TOKEN} or ${AWS_KEY}`,
  });
  const run = (dir: string) =>
    createRepoRulesSecretsScanner().run({ projectId: 'p', ref: 'r', workdir: dir });
  const toml = (...lines: string[]) => lines.join('\n') + '\n';

  it('is a separate scanner in the secret category', () => {
    const scanner = createRepoRulesSecretsScanner();
    expect(scanner.category).toBe('secret');
    expect(scanner.scanner).toBe('gitleaks-repo-rules');
    expect(secretsScanners.map((s) => s.scanner)).toEqual(['gitleaks', 'gitleaks-repo-rules']);
  });

  it('runs only the repo rules from files outside the export, then removes them', async () => {
    const dir = exportTree({
      '.gitleaks.toml': toml(
        '[[rules]]',
        'id = "internal-token"',
        `description = "like ${AWS_KEY}"`,
        'regex = "itk_[a-z0-9]{32}"',
      ),
    });
    const calls = engine([], [tokenHit(repoRuleId('internal-token'))]);
    const result = await run(dir);
    expect(parseToml(calls[0]!.config!)).toEqual({
      rules: [{ id: repoRuleId('internal-token'), regex: 'itk_[a-z0-9]{32}' }],
    });
    expect(calls[0]!.template).toBe(GITLEAKS_REPORT_TEMPLATE);
    const opts = runScannerMock.mock.calls[0]![0] as Record<string, string>;
    for (const file of [opts.gitleaksConfigPath!, opts.gitleaksReportTemplate!]) {
      expect(file.startsWith(dir)).toBe(false);
      expect(() => readFileSync(file)).toThrow();
    }
    expect(result.findings.map((f) => [f.ruleId, f.snippet])).toEqual([
      [repoRuleId('internal-token'), 'itk_********'],
    ]);
  });

  it('never outputs a credential written into a repo rule description or id', async () => {
    const dir = exportTree({
      '.gitleaks.toml': toml(
        '[[rules]]',
        `id = "${AWS_KEY}"`,
        `description = "like ${TOKEN}"`,
        'regex = "itk_[a-z0-9]{32}"',
      ),
    });
    const id = repoRuleId(AWS_KEY);
    engine([], [tokenHit(id)]);
    const result = await run(dir);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.description).toBe(
      `Matched ${id}, a custom rule from the repository's .gitleaks.toml.`,
    );
    const out = JSON.stringify(result);
    for (const secret of [TOKEN, AWS_KEY, 'a1b2c3d4a1b2']) expect(out).not.toContain(secret);
  });

  it('ignores results for rules it did not configure', async () => {
    const dir = exportTree({ '.gitleaks.toml': toml('[[rules]]', 'id = "x"', 'regex = "x"') });
    engine([], [tokenHit('aws-access-token')]);
    await expect(run(dir)).resolves.toMatchObject({ findings: [] });
  });

  it('is a clean run only when there is no config or it defines no rules', async () => {
    await expect(run(exportTree({ 'a.ts': 'x' }))).resolves.toEqual({ findings: [] });
    await expect(
      run(exportTree({ '.gitleaks.toml': '[allowlist]\npaths = ["x"]\n' })),
    ).resolves.toEqual({ findings: [] });
    expect(runScannerMock).not.toHaveBeenCalled();
  });

  describe('a config it cannot evaluate fails the run, so earlier findings stay open', () => {
    const big = `# ${'x'.repeat(300 * 1024)}\n[[rules]]\nid = "x"\nregex = "x"\n`;
    const many = Array.from({ length: 101 }, (_, i) => `[[rules]]\nid = "r${i}"\nregex = "x"`);
    it.each([
      ['malformed TOML', '[[rules]]\nid = "x"\nregex = "x', /not valid TOML/],
      ['an oversized file', big, /larger than/],
      ['rules that is not a list', 'rules = "x"\n', /not a list/],
      ['a rule without a pattern', '[[rules]]\nid = "x"\n', /rule 1 has no usable/],
      ['too many rules', many.join('\n'), /more than 100 rules/],
    ])('%s', async (_name, text, message) => {
      const err = await run(exportTree({ '.gitleaks.toml': text })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SecretScanError);
      expect((err as SecretScanError).reason).toBe('failed');
      expect((err as SecretScanError).message).toMatch(message);
      expect(runScannerMock).not.toHaveBeenCalled();
    });

    it('a config that is not a regular file', async () => {
      const dir = exportTree({});
      mkdirSync(path.join(dir, '.gitleaks.toml'));
      await expect(run(dir)).rejects.toMatchObject({ reason: 'failed' });
      const linked = exportTree({ 'real.toml': '[[rules]]\nid = "x"\nregex = "x"\n' });
      symlinkSync(path.join(linked, 'real.toml'), path.join(linked, '.gitleaks.toml'));
      await expect(run(linked)).rejects.toMatchObject({ reason: 'failed' });
    });

    it('a rule gitleaks refuses to load, without quoting the config', async () => {
      const dir = exportTree({
        '.gitleaks.toml': toml(
          '[[rules]]',
          'id = "broken"',
          `regex = "[${AWS_KEY}"`,
          '[[rules]]',
          'id = "good"',
          'regex = "itk_[a-z0-9]{32}"',
        ),
      });
      runScannerMock.mockResolvedValue({
        ok: false,
        reason: 'failed',
        message: `gitleaks exited with code 1: repo-rule-x: error parsing regexp: [${AWS_KEY}`,
      });
      const err = (await run(dir).catch((e: unknown) => e)) as SecretScanError;
      expect(err.reason).toBe('failed');
      expect(err.message).not.toContain(AWS_KEY);
      expect(runScannerMock).toHaveBeenCalledTimes(1);
    });
  });

  it('fails its own run, not the built-in one, on oversized output', async () => {
    const dir = exportTree({
      '.gitleaks.toml': toml('[[rules]]', 'id = "everything"', 'regex = "."'),
    });
    runScannerMock.mockImplementation(async (opts: Record<string, unknown>) =>
      opts.gitleaksConfigPath
        ? { ok: false, reason: 'output_too_large', message: 'gitleaks output exceeded' }
        : { ok: true, json: report(), exitCode: 0, stderr: '', skipped: [] },
    );
    const err = await run(dir).catch((e: unknown) => e);
    expect((err as SecretScanError).reason).toBe('output_too_large');
    expect(runScannerMock.mock.calls[0]![0].maxOutputBytes).toBe(16 * 1024 * 1024);
    const builtin = await createSecretsScanner().run({ projectId: 'p', ref: 'r', workdir: dir });
    expect(builtin.findings.map((f) => f.ruleId)).toEqual([
      'private-key',
      'aws-access-token',
      'generic-api-key',
    ]);
  });

  it('fails its own run when the repo rules match too often', async () => {
    const dir = exportTree({ '.gitleaks.toml': toml('[[rules]]', 'id = "x"', 'regex = "."') });
    engine(
      [],
      Array.from({ length: 501 }, () => tokenHit(repoRuleId('x'))),
    );
    await expect(run(dir)).rejects.toMatchObject({ reason: 'output_too_large' });
  });

  it.each(['timeout', 'aborted'] as const)('fails on %s', async (reason) => {
    const dir = exportTree({ '.gitleaks.toml': toml('[[rules]]', 'id = "x"', 'regex = "x"') });
    runScannerMock.mockResolvedValue({ ok: false, reason, message: reason });
    await expect(run(dir)).rejects.toMatchObject({ reason });
  });
});
