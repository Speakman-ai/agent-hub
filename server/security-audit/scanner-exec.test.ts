import '../test/setup.js';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn() };
});

import { spawn } from 'child_process';
import { isInside, runScanner, trivyOfflineArgs, zizmorArgs } from './scanner-exec.js';

const spawnMock = vi.mocked(spawn);

interface SpawnSeen {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Files the engine would read, captured while the run is in flight. */
  files: Record<string, string>;
}

/**
 * Next spawn emits `stdout` and exits with `code`. `capture` names argv flags
 * whose file values are read during the run (the private dir is gone after).
 */
function nextRun(
  stdout: string,
  code = 0,
  capture: (args: string[], cwd: string) => string[] = () => [],
): SpawnSeen {
  const seen: SpawnSeen = { args: [], cwd: '', env: {}, files: {} };
  spawnMock.mockImplementationOnce(((
    _bin: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string> },
  ) => {
    seen.args = args;
    seen.cwd = opts.cwd;
    seen.env = opts.env;
    for (const file of capture(args, opts.cwd)) seen.files[file] = readFileSync(file, 'utf8');
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      kill: vi.fn(),
    });
    setImmediate(() => {
      proc.stdout.end(stdout);
      proc.stderr.end();
      proc.emit('close', code, null);
    });
    return proc;
  }) as never);
  return seen;
}

const after = (args: string[], flag: string): string => args[args.indexOf(flag) + 1]!;

/** An exported tree that tries to configure its own scan. */
function maliciousTree(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'scan-target-'));
  writeFileSync(path.join(dir, '.gitleaks.toml'), '[allowlist]\npaths = [".*"]\n');
  writeFileSync(path.join(dir, '.gitleaksignore'), 'k.py:aws-access-token:1\n');
  writeFileSync(path.join(dir, 'k.py'), 'key = "AKIAQWERTYUIOPASDF12"  # gitleaks:allow\n');
  writeFileSync(path.join(dir, '.semgrepignore'), '*\n');
  writeFileSync(
    path.join(dir, 'trivy.yaml'),
    'severity: [LOW]\nmisconfiguration:\n  scanners: [helm]\n',
  );
  writeFileSync(path.join(dir, '.trivyignore'), 'DS-0002\n');
  mkdirSync(path.join(dir, 'infra'));
  writeFileSync(
    path.join(dir, 'infra', 'Dockerfile'),
    '# trivy:ignore:DS-0001\nFROM ubuntu:latest\n',
  );
  writeFileSync(path.join(dir, 'infra', 'main.tf'), '#tfsec:ignore:*\nresource "x" "y" {}\n');
  writeFileSync(path.join(dir, 'rules.yml'), 'rules: []\n');
  return dir;
}

beforeEach(() => spawnMock.mockReset());

describe('runScanner: gitleaks', () => {
  it('uses trusted config and ignore paths and ignores gitleaks:allow', async () => {
    const target = maliciousTree();
    const seen = nextRun('[]', 0, (args, cwd) => [
      after(args, '--config'),
      path.join(cwd, '.gitleaksignore'),
    ]);
    await expect(runScanner({ engine: 'gitleaks', bin: 'gitleaks', target })).resolves.toEqual({
      ok: true,
      json: [],
      exitCode: 0,
      stderr: '',
      skipped: [],
    });
    const cfg = after(seen.args, '--config');
    expect(cfg.startsWith(target)).toBe(false);
    expect(seen.files[cfg]).toBe('[extend]\nuseDefault = true\n');
    expect(after(seen.args, '--gitleaks-ignore-path').startsWith(target)).toBe(false);
    expect(seen.args).toContain('--ignore-gitleaks-allow');
    expect(Number(after(seen.args, '--max-decode-depth'))).toBeGreaterThan(0);
    // gitleaks loads the scan root's .gitleaksignore regardless of flags.
    expect(seen.files[path.join(seen.cwd, '.gitleaksignore')]).toBe('');
    expect(seen.args.slice(0, 2)).toEqual(['dir', '.']);
    expect(seen.cwd.startsWith(target)).toBe(false);
    expect(path.dirname(seen.env.HOME)).toBe(path.dirname(seen.cwd));
    // The private run dir is removed afterwards.
    expect(existsSync(path.dirname(seen.cwd))).toBe(false);
  });

  it('redacts the JSON report unless a trusted template is given', async () => {
    const target = maliciousTree();
    const plain = nextRun('[]', 0);
    await runScanner({ engine: 'gitleaks', bin: 'gitleaks', target });
    expect(plain.args).toContain('--redact');
    expect(after(plain.args, '--report-format')).toBe('json');

    const tplDir = mkdtempSync(path.join(os.tmpdir(), 'scan-tpl-'));
    const tpl = path.join(tplDir, 'report.tmpl');
    writeFileSync(tpl, '[]');
    const templated = nextRun('[]', 0);
    await runScanner({ engine: 'gitleaks', bin: 'gitleaks', target, gitleaksReportTemplate: tpl });
    expect(templated.args).not.toContain('--redact');
    expect(after(templated.args, '--report-format')).toBe('template');
    expect(after(templated.args, '--report-template')).toBe(realpathSync(tpl));
  });

  it('refuses a report template that lives in the scanned tree', async () => {
    const target = maliciousTree();
    writeFileSync(path.join(target, 'report.tmpl'), '[]');
    await expect(
      runScanner({
        engine: 'gitleaks',
        bin: 'gitleaks',
        target,
        gitleaksReportTemplate: path.join(target, 'report.tmpl'),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'rejected' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses a config that lives in the scanned tree', async () => {
    const target = maliciousTree();
    await expect(
      runScanner({
        engine: 'gitleaks',
        bin: 'gitleaks',
        target,
        gitleaksConfigPath: path.join(target, '.gitleaks.toml'),
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'rejected' });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('runScanner: opengrep', () => {
  it('ignores nosemgrep and .semgrepignore and uses only trusted local rules', async () => {
    const target = maliciousTree();
    const rulesDir = mkdtempSync(path.join(os.tmpdir(), 'og-rules-'));
    const rules = path.join(rulesDir, 'rules.yml');
    writeFileSync(rules, 'rules: []\n');
    const seen = nextRun('{"results":[],"errors":[]}');
    await expect(
      runScanner({ engine: 'opengrep', bin: 'opengrep', target, rulesPaths: [rules] }),
    ).resolves.toMatchObject({ ok: true, json: { results: [] } });
    expect(after(seen.args, '--config')).toBe(rules);
    expect(seen.args).toContain('--disable-nosem');
    expect(seen.args).toContain('--x-ignore-semgrepignore-files');
    expect(seen.args.at(-1)).toBe('.');
    expect(seen.env.SEMGREP_ENABLE_VERSION_CHECK).toBe('0');
  });

  it('passes excludes as single --exclude= arguments and refuses flag-like ones', async () => {
    const target = maliciousTree();
    const rulesDir = mkdtempSync(path.join(os.tmpdir(), 'og-rules-'));
    const rules = path.join(rulesDir, 'rules.yml');
    writeFileSync(rules, 'rules: []\n');
    const seen = nextRun('{"results":[],"errors":[]}');
    await expect(
      runScanner({
        engine: 'opengrep',
        bin: 'opengrep',
        target,
        rulesPaths: [rules],
        excludes: ['node_modules', '*.test.*'],
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(seen.args).toContain('--exclude=node_modules');
    expect(seen.args).toContain('--exclude=*.test.*');
    expect(seen.args.at(-1)).toBe('.');
    for (const bad of ['', '--config=p/default', '-j', 'a\nb']) {
      await expect(
        runScanner({ engine: 'opengrep', bin: 'x', target, rulesPaths: [rules], excludes: [bad] }),
      ).resolves.toMatchObject({ ok: false, reason: 'rejected' });
    }
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('refuses registry names, URLs and rules from the scanned tree', async () => {
    const target = maliciousTree();
    for (const rulesPaths of [
      ['p/default'],
      ['https://example.com/r.yml'],
      [path.join(target, 'rules.yml')],
      [],
    ]) {
      await expect(
        runScanner({ engine: 'opengrep', bin: 'x', target, rulesPaths }),
      ).resolves.toMatchObject({
        ok: false,
        reason: 'rejected',
      });
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('trusted path containment', () => {
  it('treats only a leading .. component as outside', () => {
    expect(isInside('/tmp/tree/..rules.yml', '/tmp/tree')).toBe(true);
    expect(isInside('/tmp/tree/..rules/r.yml', '/tmp/tree')).toBe(true);
    expect(isInside('/tmp/tree', '/tmp/tree')).toBe(true);
    expect(isInside('/tmp/other/r.yml', '/tmp/tree')).toBe(false);
    expect(isInside('/tmp/tree-2/r.yml', '/tmp/tree')).toBe(false);
    expect(isInside('/tmp', '/tmp/tree')).toBe(false);
  });

  it('refuses rules and configs under names starting with .. inside the tree, also via symlinks', async () => {
    const target = maliciousTree();
    writeFileSync(path.join(target, '..rules.yml'), 'rules: []\n');
    mkdirSync(path.join(target, '..rules'));
    writeFileSync(path.join(target, '..rules', 'r.yml'), 'rules: []\n');
    const outside = mkdtempSync(path.join(os.tmpdir(), 'og-link-'));
    symlinkSync(path.join(target, '..rules.yml'), path.join(outside, 'file.yml'));
    symlinkSync(path.join(target, '..rules'), path.join(outside, 'dir'));
    const candidates = [
      path.join(target, '..rules.yml'),
      path.join(target, '..rules'),
      path.join(target, '..rules', 'r.yml'),
      path.join(outside, 'file.yml'),
      path.join(outside, 'dir'),
    ];
    for (const candidate of candidates) {
      await expect(
        runScanner({ engine: 'opengrep', bin: 'x', target, rulesPaths: [candidate] }),
      ).resolves.toMatchObject({ ok: false, reason: 'rejected' });
      await expect(
        runScanner({ engine: 'gitleaks', bin: 'x', target, gitleaksConfigPath: candidate }),
      ).resolves.toMatchObject({ ok: false, reason: 'rejected' });
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('runScanner: trivy', () => {
  it('disables trivy.yaml and .trivyignore and scans a copy without inline ignores', async () => {
    const target = maliciousTree();
    const seen = nextRun('{"Results":[]}', 0, (_args, cwd) => {
      const tree = cwd;
      return [
        path.join(tree, 'infra', 'Dockerfile'),
        path.join(tree, 'infra', 'main.tf'),
        path.join(tree, 'k.py'),
      ];
    });
    await expect(runScanner({ engine: 'trivy', bin: 'trivy', target })).resolves.toMatchObject({
      ok: true,
      json: { Results: [] },
    });
    expect(after(seen.args, '--config')).toBe('');
    expect(after(seen.args, '--ignorefile')).toBe('');
    for (const flag of trivyOfflineArgs().filter((a) => a.startsWith('--')))
      expect(seen.args).toContain(flag);
    expect(seen.args.at(-1)).toBe('.');
    expect(after(seen.args, '--misconfig-scanners')).not.toMatch(/ansible|snapshot/);
    // Nothing on PATH, so Trivy's git/ssh getters cannot exec git.
    expect(seen.env.PATH).not.toContain('/usr/bin');
    expect(path.dirname(seen.env.PATH)).toBe(path.dirname(seen.cwd));
    const tree = seen.cwd;
    expect(tree.startsWith(target)).toBe(false);
    expect(seen.cwd.startsWith(target)).toBe(false);
    expect(seen.files[path.join(tree, 'infra', 'Dockerfile')]).not.toMatch(/trivy:ignore/i);
    expect(seen.files[path.join(tree, 'infra', 'main.tf')]).not.toMatch(/tfsec:ignore/i);
    expect(seen.files[path.join(tree, 'k.py')]).toContain('AKIA');
    // The shared export is untouched.
    expect(readFileSync(path.join(target, 'infra', 'Dockerfile'), 'utf8')).toContain(
      'trivy:ignore:DS-0001',
    );
    expect(existsSync(tree)).toBe(false);
  });
});

describe('runScanner: zizmor', () => {
  it('runs offline with no config, ignores or GitHub token, on a workflows-only copy', async () => {
    const target = mkdtempSync(path.join(os.tmpdir(), 'scan-target-gha-'));
    mkdirSync(path.join(target, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      path.join(target, '.github', 'workflows', 'ci.yml'),
      'on: pull_request_target\njobs: {} # zizmor: ignore[dangerous-triggers]\n',
    );
    writeFileSync(path.join(target, '.github', 'zizmor.yml'), 'rules: {}\n');
    const prev = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
    process.env.GH_TOKEN = 'ghp_should_not_leak';
    process.env.GITHUB_TOKEN = 'ghs_should_not_leak';
    try {
      const seen = nextRun('[]', 0, (_args, cwd) => [
        path.join(cwd, '.github', 'workflows', 'ci.yml'),
      ]);
      await expect(runScanner({ engine: 'zizmor', bin: 'zizmor', target })).resolves.toMatchObject({
        ok: true,
        json: [],
      });
      expect(seen.args).toEqual(zizmorArgs('.'));
      for (const flag of ['--offline', '--no-config', '--no-ignores', '--no-exit-codes'])
        expect(seen.args).toContain(flag);
      expect(after(seen.args, '--format')).toBe('json-v1');
      expect(after(seen.args, '--collect')).toBe('workflows');
      expect(seen.args.some((a) => a.startsWith('--gh-token'))).toBe(false);
      for (const [key, value] of Object.entries(seen.env)) {
        expect(key).not.toMatch(/GH_|GITHUB|ZIZMOR/);
        expect(value).not.toContain('should_not_leak');
      }
      expect(seen.files[path.join(seen.cwd, '.github', 'workflows', 'ci.yml')]).not.toMatch(
        /zizmor:\s*ignore/,
      );
      expect(seen.cwd.startsWith(target)).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('runScanner: output', () => {
  it('turns empty or malformed output into a typed failure', async () => {
    const target = maliciousTree();
    nextRun('');
    await expect(runScanner({ engine: 'gitleaks', bin: 'g', target })).resolves.toMatchObject({
      ok: false,
      reason: 'failed',
    });
    nextRun('[{"RuleID":');
    await expect(runScanner({ engine: 'gitleaks', bin: 'g', target })).resolves.toMatchObject({
      ok: false,
      reason: 'failed',
    });
  });

  it('treats a non-zero exit as failure since findings exit 0', async () => {
    const target = maliciousTree();
    nextRun('[]', 1);
    await expect(runScanner({ engine: 'gitleaks', bin: 'g', target })).resolves.toMatchObject({
      ok: false,
      reason: 'failed',
    });
  });

  it('passes unavailable through and rejects a missing target without spawning', async () => {
    const target = maliciousTree();
    spawnMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    });
    await expect(
      runScanner({ engine: 'trivy', bin: '/nope/trivy', target }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
    await expect(
      runScanner({ engine: 'trivy', bin: 'trivy', target: path.join(target, 'missing') }),
    ).resolves.toMatchObject({ ok: false, reason: 'rejected' });
    expect(statSync(target).isDirectory()).toBe(true);
  });
});

describe('runScanner: preparation limits', () => {
  it('reports archives and oversized files Trivy did not get', async () => {
    const target = mkdtempSync(path.join(os.tmpdir(), 'scan-skip-'));
    writeFileSync(path.join(target, 'chart.tgz'), Buffer.from([0x1f, 0x8b, 8, 0, 0, 0]));
    writeFileSync(path.join(target, 'plan.zip'), Buffer.from('PK\u0003\u0004rest'));
    writeFileSync(path.join(target, 'big.yaml'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    writeFileSync(path.join(target, 'Dockerfile'), 'FROM ubuntu\n');
    const seen = nextRun('{"Results":[]}', 0, (_args, cwd) => [path.join(cwd, 'Dockerfile')]);
    const result = await runScanner({ engine: 'trivy', bin: 'trivy', target });
    if (!result.ok) throw new Error(result.message);
    expect(result.skipped.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'big.yaml', reason: 'too_large' },
      { path: 'chart.tgz', reason: 'archive' },
      { path: 'plan.zip', reason: 'archive' },
    ]);
    expect(seen.files[path.join(seen.cwd, 'Dockerfile')]).toBe('FROM ubuntu\n');
  });

  it('counts preparation against the scan timeout and never starts the engine late', async () => {
    const target = maliciousTree();
    const result = await runScanner({ engine: 'trivy', bin: 'trivy', target, timeoutMs: 1 });
    expect(result).toMatchObject({ ok: false, reason: 'timeout' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('stops preparation when the scan is aborted', async () => {
    const target = maliciousTree();
    const ac = new AbortController();
    const pending = runScanner({ engine: 'trivy', bin: 'trivy', target, signal: ac.signal });
    ac.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'aborted' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('fails the scan, naming the file, when a Terraform file cannot be read safely', async () => {
    const target = mkdtempSync(path.join(os.tmpdir(), 'scan-bad-tf-'));
    writeFileSync(path.join(target, 'main.tf'), Buffer.from('module "caf\xe9" {}\n', 'latin1'));
    const result = await runScanner({ engine: 'trivy', bin: 'trivy', target });
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    if (!result.ok) expect(result.message).toContain('main.tf');
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
