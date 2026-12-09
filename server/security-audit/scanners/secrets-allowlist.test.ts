import '../../test/setup.js';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runScannerMock, toolVersionMock, checkMock } = vi.hoisted(() => ({
  runScannerMock: vi.fn(),
  toolVersionMock: vi.fn(),
  checkMock: vi.fn(),
}));

vi.mock('../scanner-exec.js', () => ({ runScanner: runScannerMock }));
vi.mock('../tool-runner.js', () => ({ toolVersion: toolVersionMock }));
// The gitleaks gate has its own tests; here it passes every entry unless a
// test says otherwise.
vi.mock('./allowlist-gitleaks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./allowlist-gitleaks.js')>()),
  checkAllowlistEntries: checkMock,
}));

import {
  allowlistEntries,
  allowlistReason,
  createRepoRulesSecretsScanner,
  createSecretsScanner,
  gitleaksReportTemplate,
  mapGitleaksReport,
  repoAllowlistFromToml,
  SecretScanError,
  type AllowlistEntry,
  type GitleaksResult,
} from './secrets.js';

const AWS_KEY = 'AKIAQWERTYUIOPASDF12';

function hit(file: string, secret: string, allow?: string, line = 1): GitleaksResult {
  return {
    RuleID: 'aws-access-token',
    Description: 'AWS',
    File: file,
    StartLine: line,
    EndLine: line,
    SecretSha256: createHash('sha256').update(secret).digest('hex'),
    SecretLength: secret.length,
    SecretPrefix: secret.slice(0, 4),
    ...(allow !== undefined ? { Allow: allow } : {}),
  };
}

function exportTree(tree: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secrets-allow-'));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** Captures each run's template and answers with `json`. */
function engine(json: unknown) {
  const templates: string[] = [];
  runScannerMock.mockImplementation(async (opts: Record<string, unknown>) => {
    templates.push(readFileSync(opts.gitleaksReportTemplate as string, 'utf8'));
    return { ok: true, json, exitCode: 0, stderr: '', skipped: [] };
  });
  return templates;
}

beforeEach(() => {
  checkMock.mockReset().mockResolvedValue({ ok: true, refused: new Map() });
  runScannerMock.mockReset();
  toolVersionMock.mockReset().mockResolvedValue('8.30.1');
});

const hub = (kind: AllowlistEntry['kind'], pattern: string): AllowlistEntry => ({
  source: 'hub',
  kind,
  pattern,
  ...(kind === 'regex' ? { target: 'secret' as const } : {}),
});

describe('gitleaksReportTemplate with allowlist entries', () => {
  it('evaluates each kind inside gitleaks and writes only entry indexes', () => {
    const tpl = gitleaksReportTemplate([
      hub('path', '^docs/'),
      hub('regex', 'EXAMPLE$'),
      hub('stopword', 'Placeholder'),
      { source: 'repo', kind: 'regex', pattern: 'x"}}y\\d', target: 'line' },
    ]);
    expect(tpl).toContain('{{ if mustRegexMatch "^docs/" (trimPrefix "./" $f.File) }}0,{{ end }}');
    expect(tpl).toContain('{{ if mustRegexMatch "EXAMPLE$" $f.Secret }}1,{{ end }}');
    expect(tpl).toContain('{{ if contains "placeholder" (lower $f.Secret) }}2,{{ end }}');
    // Quotes and backslashes stay inside the Go string literal.
    expect(tpl).toContain('{{ if mustRegexMatch "x\\"}}y\\\\d" $f.Line }}3,{{ end }}');
    // Outside the conditions nothing of the secret, match or line is written.
    const outside = tpl.replace(
      /\{\{ if (mustRegexMatch|contains) [^\n]*? \}\}\d+,\{\{ end \}\}/g,
      '',
    );
    expect(outside).not.toMatch(/\.Match\b|\.Line\b/);
    expect(outside.split('$f.Secret')).toHaveLength(5);
  });

  it('is the plain template without entries', () => {
    expect(gitleaksReportTemplate([])).not.toContain('Allow');
  });
});

describe('mapGitleaksReport suppression', () => {
  const entries = [hub('path', '^docs/'), hub('stopword', 'example')];

  it('marks a finding with the first matching entry as its reason', () => {
    const [f] = mapGitleaksReport([hit('docs/a.md', AWS_KEY, '1,0,')], 'builtin', entries);
    expect(f!.suppressedBy).toBe('allowlisted: path ^docs/');
    const [g] = mapGitleaksReport([hit('a.ts', AWS_KEY, '1,')], 'builtin', entries);
    expect(g!.suppressedBy).toBe('allowlisted: stopword example');
  });

  it('leaves findings without a match, or with an unknown index, unsuppressed', () => {
    const out = mapGitleaksReport(
      [hit('a.ts', AWS_KEY, ''), hit('b.ts', AWS_KEY, '7,x,')],
      'builtin',
      entries,
    );
    expect(out.every((f) => f.suppressedBy === undefined)).toBe(true);
  });

  it('suppresses a secret seen twice in a file only when every occurrence matches', () => {
    const one = mapGitleaksReport(
      [hit('a.ts', AWS_KEY, '1,', 1), hit('a.ts', AWS_KEY, '', 9)],
      'builtin',
      entries,
    );
    expect(one).toHaveLength(1);
    expect(one[0]!.suppressedBy).toBeUndefined();
    const both = mapGitleaksReport(
      [hit('a.ts', AWS_KEY, '1,', 1), hit('a.ts', AWS_KEY, '1,', 9)],
      'builtin',
      entries,
    );
    expect(both[0]!.suppressedBy).toBe('allowlisted: stopword example');
  });

  it('names repo entries by a hash, never by the repo text', () => {
    const repo: AllowlistEntry = {
      source: 'repo',
      kind: 'regex',
      pattern: AWS_KEY,
      target: 'secret',
    };
    expect(allowlistReason(repo)).toMatch(
      /^allowlisted: repo \.gitleaks\.toml regex [0-9a-f]{10}$/,
    );
    expect(allowlistReason(repo)).not.toContain(AWS_KEY);
  });
});

describe('repoAllowlistFromToml', () => {
  it('takes only paths, regexes and stopwords from the allowlist tables', () => {
    const toml = [
      '[extend]',
      'path = "/etc/agent-hub/secret.toml"',
      'url = "https://example.com/gitleaks.toml"',
      '[allowlist]',
      'paths = ["^vendor/"]',
      'regexes = ["^test-"]',
      'stopwords = ["dummy-value"]',
      'commits = ["abc123"]',
      '[[allowlists]]',
      'regexTarget = "line"',
      'regexes = ["# fake$"]',
      '[[rules]]',
      'id = "x"',
      'regex = "x"',
      '[rules.allowlist]',
      'paths = ["^src/"]',
    ].join('\n');
    expect(repoAllowlistFromToml(toml)).toEqual([
      { source: 'repo', kind: 'path', pattern: '^vendor/' },
      { source: 'repo', kind: 'regex', pattern: '^test-', target: 'secret' },
      { source: 'repo', kind: 'stopword', pattern: 'dummy-value' },
      { source: 'repo', kind: 'regex', pattern: '# fake$', target: 'line' },
    ]);
  });

  it('skips tables it cannot apply as gitleaks would, and overbroad or invalid entries', () => {
    const toml = [
      '[[allowlists]]',
      'condition = "AND"',
      'paths = ["^a/"]',
      '[[allowlists]]',
      'targetRules = ["aws-access-token"]',
      'paths = ["^b/"]',
      '[[allowlists]]',
      'regexTarget = "commit"',
      'regexes = ["c"]',
      '[allowlist]',
      'paths = [".*", "**", "", "(?=x)", "^ok/"]',
      'stopwords = ["a"]',
    ].join('\n');
    expect(repoAllowlistFromToml(toml)).toEqual([
      { source: 'repo', kind: 'path', pattern: '^ok/' },
    ]);
  });

  it('returns nothing for invalid TOML', () => {
    expect(repoAllowlistFromToml('[allowlist\npaths = 1')).toEqual([]);
  });
});

describe('allowlistEntries', () => {
  const repoToml = '[allowlist]\npaths = ["^fixtures/"]\n';

  it('is empty by default: no suppression', () => {
    expect(allowlistEntries(undefined, repoToml)).toEqual([]);
    expect(allowlistEntries({}, repoToml)).toEqual([]);
  });

  it('uses the repo allowlist only when the project opted in', () => {
    expect(allowlistEntries({ paths: ['^docs/'] }, repoToml).map((e) => e.pattern)).toEqual([
      '^docs/',
    ]);
    expect(
      allowlistEntries({ paths: ['^docs/'], useRepoAllowlist: true }, repoToml).map(
        (e) => `${e.source}:${e.pattern}`,
      ),
    ).toEqual(['hub:^docs/', 'repo:^fixtures/']);
  });

  it('drops Hub entries that fail validation', () => {
    expect(allowlistEntries({ paths: ['.*', '^ok/'], regexes: ['(a'] }, null)).toEqual([
      { source: 'hub', kind: 'path', pattern: '^ok/' },
    ]);
  });
});

describe('secrets scanners with an allowlist', () => {
  const repoConfig = [
    '[extend]',
    'path = "/etc/passwd"',
    '[allowlist]',
    'paths = ["^fixtures/"]',
  ].join('\n');

  it('passes no repo pattern to gitleaks unless the project opted in', async () => {
    const dir = exportTree({ '.gitleaks.toml': repoConfig, 'a.ts': 'x' });
    const templates = engine([hit('fixtures/a.ts', AWS_KEY, '0,')]);
    const off = await createSecretsScanner().run({
      projectId: 'p',
      ref: 'r',
      workdir: dir,
      secretsAllowlist: { paths: ['^docs/'] },
    });
    expect(templates[0]).toContain('"^docs/"');
    expect(templates[0]).not.toContain('fixtures');
    expect(templates[0]).not.toContain('/etc/passwd');
    // Index 0 is the Hub path entry here.
    expect(off.findings[0]!.suppressedBy).toBe('allowlisted: path ^docs/');

    const on = await createSecretsScanner().run({
      projectId: 'p',
      ref: 'r',
      workdir: dir,
      secretsAllowlist: { useRepoAllowlist: true },
    });
    expect(templates[1]).toContain('"^fixtures/"');
    expect(templates[1]).not.toContain('/etc/passwd');
    expect(on.findings[0]!.suppressedBy).toMatch(/^allowlisted: repo \.gitleaks\.toml path /);
    // gitleaks never gets a config from the repo.
    for (const call of runScannerMock.mock.calls) {
      expect((call[0] as Record<string, unknown>).gitleaksConfigPath).toBeUndefined();
    }
  });

  it('applies the allowlist to repo-rule findings too', async () => {
    const dir = exportTree({
      '.gitleaks.toml': '[[rules]]\nid = "internal"\nregex = "itk_[a-z]+"\n',
    });
    runScannerMock.mockImplementation(async (opts: Record<string, unknown>) => {
      const cfg = readFileSync(opts.gitleaksConfigPath as string, 'utf8');
      const id = /id = "([^"]+)"/.exec(cfg)![1];
      return {
        ok: true,
        json: [{ ...hit('docs/t.md', 'itk_abcdefghijkl', '0,'), RuleID: id }],
        exitCode: 0,
        stderr: '',
        skipped: [],
      };
    });
    const result = await createRepoRulesSecretsScanner().run({
      projectId: 'p',
      ref: 'r',
      workdir: dir,
      secretsAllowlist: { paths: ['^docs/'] },
    });
    expect(result.findings[0]!.suppressedBy).toBe('allowlisted: path ^docs/');
  });

  it('fails in its own words when gitleaks refuses the allowlist', async () => {
    runScannerMock.mockResolvedValue({
      ok: false,
      reason: 'failed',
      message: 'error parsing regexp: SECRET_PATTERN',
    });
    const err = await createSecretsScanner()
      .run({
        projectId: 'p',
        ref: 'r',
        workdir: exportTree({}),
        secretsAllowlist: { paths: ['^docs/'] },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecretScanError);
    expect((err as Error).message).not.toContain('SECRET_PATTERN');
  });

  it('drops the entries the gitleaks gate refuses', async () => {
    const templates = engine([hit('docs/a.md', AWS_KEY, '0,')]);
    checkMock.mockResolvedValue({ ok: true, refused: new Map([[0, 'would match every file']]) });
    const result = await createSecretsScanner().run({
      projectId: 'p',
      ref: 'r',
      workdir: exportTree({}),
      secretsAllowlist: { paths: ['^vendor/', '^docs/'] },
    });
    expect(checkMock.mock.calls[0]![0].map((e: AllowlistEntry) => e.pattern)).toEqual([
      '^vendor/',
      '^docs/',
    ]);
    expect(templates[0]).not.toContain('^vendor/');
    // Index 0 in the scan's template is now ^docs/.
    expect(result.findings[0]!.suppressedBy).toBe('allowlisted: path ^docs/');
  });

  it('fails the run rather than scan with unchecked entries', async () => {
    engine([]);
    checkMock.mockResolvedValue({ ok: false, reason: 'timeout', message: 'timed out' });
    await expect(
      createSecretsScanner().run({
        projectId: 'p',
        ref: 'r',
        workdir: exportTree({}),
        secretsAllowlist: { paths: ['^docs/'] },
      }),
    ).rejects.toBeInstanceOf(SecretScanError);
    expect(runScannerMock).not.toHaveBeenCalled();
  });
});
