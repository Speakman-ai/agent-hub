/**
 * Runs the real gitleaks and Trivy binaries against trees that try to steer
 * their own scan. Skipped where the engines are not installed (they are in the
 * server image; point GITLEAKS_BIN / TRIVY_BIN / TRIVY_CACHE_DIR at pinned
 * builds to run it elsewhere). Each case first shows the attack works against
 * the bare engine, then that runScanner defeats it.
 */
import '../test/setup.js';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import config from '../config.js';
import { neutralizeTerraformSources } from './hcl-module-sources.js';
import { runScanner, trivyOfflineArgs } from './scanner-exec.js';

function rewrite(tf: string): string {
  const result = neutralizeTerraformSources(tf);
  if (!result.ok) throw new Error(result.message);
  return result.text;
}
import { runTool } from './tool-runner.js';

interface GitleaksFinding {
  RuleID: string;
  File: string;
  Fingerprint: string;
}

describe.skipIf(!existsSync(config.gitleaksBin))('gitleaks (real engine)', () => {
  it('reports a finding the tree suppresses with .gitleaksignore', async () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), 'rg-gitleaks-'));
    writeFileSync(path.join(tree, 'k.py'), 'aws_key = "AKIAQWERTYUIOPASDF12"\n');

    const first = await runScanner<GitleaksFinding[]>({ engine: 'gitleaks', target: tree });
    if (!first.ok) throw new Error(first.message);
    expect(first.json.length).toBeGreaterThan(0);
    const fingerprint = first.json[0]!.Fingerprint;
    expect(fingerprint.startsWith('k.py:')).toBe(true);

    writeFileSync(path.join(tree, '.gitleaksignore'), `${fingerprint}\n`);
    const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'rg-gitleaks-cfg-'));
    writeFileSync(path.join(cfgDir, 'c.toml'), '[extend]\nuseDefault = true\n');
    mkdirSync(path.join(cfgDir, 'ignore'));
    const bare = await runTool({
      bin: config.gitleaksBin,
      cwd: tree,
      args: [
        'dir',
        '.',
        '--config',
        path.join(cfgDir, 'c.toml'),
        '--gitleaks-ignore-path',
        path.join(cfgDir, 'ignore'),
        '--report-format',
        'json',
        '--report-path',
        '-',
        '--exit-code',
        '0',
      ],
    });
    if (!bare.ok) throw new Error(bare.message);
    expect(JSON.parse(bare.stdout)).toEqual([]);

    const scanned = await runScanner<GitleaksFinding[]>({ engine: 'gitleaks', target: tree });
    if (!scanned.ok) throw new Error(scanned.message);
    expect(scanned.json.map((f) => f.Fingerprint)).toContain(fingerprint);
  });
});

describe.skipIf(!existsSync(config.trivyBin))('trivy (real engine)', () => {
  let server: http.Server;
  let port = 0;
  /** TCP connections, so non-HTTP clients (ssh) count too. */
  let connections = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    server.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('never fetches Terraform module sources the tree names', async () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), 'rg-trivy-'));
    // The nested-heredoc file that once hid a module from the rewrite lexer.
    writeFileSync(
      path.join(tree, 'nested.tf'),
      'locals {\n  x = <<OUTER\n${<<INNER\nOUTER\n{{{\nINNER\n}\nOUTER\n}\n' +
        `module "nested" { source = "http://127.0.0.1:${port}/m.zip" }\n`,
    );
    writeFileSync(
      path.join(tree, 'main.tf'),
      [
        // ssh ignores proxy variables, so this reaches loopback from runTool's env.
        `module "ssh" {\n  source = "git::ssh://git@127.0.0.1:${port}/repo.git"\n}`,
        `module "git" {\n  source = "git::http://127.0.0.1:${port}/repo.git"\n}`,
        `module "zip" {\n  source = "http://127.0.0.1:${port}/mod.zip"\n}`,
        // HCL reads comments as whitespace; Go skips proxies for loopback.
        `module "commented" {\n  source /* c */ = "http://127.0.0.1:${port}/c.zip"\n}`,
        `module "commented2" {\n  /**/source/**/=/**/"git::http://127.0.0.1:${port}/c.git"\n}`,
        `module "reg" { source = "127.0.0.1:${port}/ns/name/aws" }`,
        'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}',
      ].join('\n'),
    );

    const bare = await runTool({
      bin: config.trivyBin,
      cwd: tree,
      args: ['config', ...trivyOfflineArgs(), '--quiet', '--format', 'json', '.'],
    });
    expect(bare.ok).toBe(true);
    expect(connections).toBeGreaterThan(0);

    connections = 0;
    const scanned = await runScanner<{ Results?: unknown[] }>({ engine: 'trivy', target: tree });
    if (!scanned.ok) throw new Error(scanned.message);
    expect(connections).toBe(0);
  }, 120_000);

  it('the source rewrite alone stops comment-hidden and Unicode-labelled sources, with git still on PATH', async () => {
    const variants = [
      `module "c" {\n  source /* c */ = "git::ssh://git@127.0.0.1:${port}/r.git"\n}\n`,
      `module café { source = "git::ssh://git@127.0.0.1:${port}/r.git" }\n`,
      'locals {\n  x = <<OUTER\n${<<INNER\nOUTER\n{{{\nINNER\n}\nOUTER\n}\n' +
        `module "m" { source = "git::ssh://git@127.0.0.1:${port}/r.git" }\n`,
    ];
    const run = (cwd: string) =>
      runTool({
        bin: config.trivyBin,
        cwd,
        args: ['config', ...trivyOfflineArgs(), '--quiet', '--format', 'json', '.'],
      });
    for (const tf of variants) {
      const bareTree = mkdtempSync(path.join(os.tmpdir(), 'rg-trivy-bare-'));
      writeFileSync(path.join(bareTree, 'main.tf'), tf);
      const rewritten = mkdtempSync(path.join(os.tmpdir(), 'rg-trivy-rewritten-'));
      writeFileSync(path.join(rewritten, 'main.tf'), rewrite(tf));

      connections = 0;
      await run(bareTree);
      expect(connections, tf).toBeGreaterThan(0);

      connections = 0;
      await run(rewritten);
      expect(connections, tf).toBe(0);
    }
  }, 120_000);

  it('still scans a file whose locals hold nested source keys', async () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), 'rg-trivy-locals-'));
    writeFileSync(
      path.join(tree, 'main.tf'),
      'locals {\n  source = {\n    source = "remote"\n  }\n}\n' +
        'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n',
    );
    const scanned = await runScanner<{
      Results?: Array<{ Target: string; Misconfigurations?: unknown[] }>;
    }>({ engine: 'trivy', target: tree });
    if (!scanned.ok) throw new Error(scanned.message);
    const main = scanned.json.Results?.find((r) => r.Target === 'main.tf');
    expect(main?.Misconfigurations?.length ?? 0).toBeGreaterThan(0);
  }, 120_000);

  it('reports findings at the repo line numbers after rewriting multi-line sources', async () => {
    const tree = mkdtempSync(path.join(os.tmpdir(), 'rg-trivy-lines-'));
    writeFileSync(
      path.join(tree, 'main.tf.json'),
      `{
  "module": {
    "m": {
      "source": {
        "multi": "line"
      }
    }
  },
  "resource": {
    "aws_s3_bucket": {
      "b": {
        "bucket": "x"
      }
    }
  }
}
`,
    );
    writeFileSync(
      path.join(tree, 'main.tf'),
      [
        'module "h" {',
        '  source = <<EOT',
        `git::ssh://git@127.0.0.1:${port}/r.git`,
        'EOT',
        '}',
        'resource "aws_s3_bucket" "c" {',
        '  bucket = "y"',
        '}',
        '',
      ].join('\n'),
    );
    type Report = {
      Results?: Array<{
        Target: string;
        Misconfigurations?: Array<{ ID: string; CauseMetadata?: { StartLine?: number } }>;
      }>;
    };
    const lines = (report: Report): string[] =>
      (report.Results ?? [])
        .flatMap((r) =>
          (r.Misconfigurations ?? []).map(
            (m) => `${r.Target}:${m.ID}:${m.CauseMetadata?.StartLine ?? '?'}`,
          ),
        )
        .sort();

    const bare = await runTool({
      bin: config.trivyBin,
      cwd: tree,
      args: ['config', ...trivyOfflineArgs(), '--quiet', '--format', 'json', '.'],
    });
    if (!bare.ok) throw new Error(bare.message);
    const expected = lines(JSON.parse(bare.stdout) as Report);
    expect(expected.some((l) => l.startsWith('main.tf.json:'))).toBe(true);
    expect(expected.some((l) => l.startsWith('main.tf:'))).toBe(true);

    const scanned = await runScanner<Report>({ engine: 'trivy', target: tree });
    if (!scanned.ok) throw new Error(scanned.message);
    expect(lines(scanned.json)).toEqual(expected);
  }, 120_000);

  it('Helm and Kubernetes inline ignores, literal or template-generated, suppress nothing', async () => {
    // Guard on the pinned engine: if a Trivy bump starts honouring these, this
    // fails and the scan tree must handle rendered suppressions first.
    const pod = (marker: string): string =>
      `apiVersion: v1\nkind: Pod\nmetadata:\n  name: p\nspec:\n  containers:\n${marker}  - name: a\n    image: nginx\n`;
    const chart = (marker: string): string => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'rg-trivy-helm-'));
      mkdirSync(path.join(dir, 'chart', 'templates'), { recursive: true });
      writeFileSync(
        path.join(dir, 'chart', 'Chart.yaml'),
        'apiVersion: v2\nname: c\nversion: 0.1.0\n',
      );
      writeFileSync(path.join(dir, 'chart', 'templates', 'pod.yaml'), pod(marker));
      mkdirSync(path.join(dir, 'k8s'));
      writeFileSync(path.join(dir, 'k8s', 'pod.yaml'), pod(marker));
      return dir;
    };
    type Report = {
      Results?: Array<{ Target: string; Misconfigurations?: Array<{ ID: string }> }>;
    };
    const ids = (r: Report): string[] =>
      (r.Results ?? [])
        .flatMap((x) => (x.Misconfigurations ?? []).map((m) => `${x.Target}:${m.ID}`))
        .sort();
    const bare = async (dir: string): Promise<string[]> => {
      const res = await runTool({
        bin: config.trivyBin,
        cwd: dir,
        args: ['config', ...trivyOfflineArgs(), '--quiet', '--format', 'json', '.'],
      });
      if (!res.ok) throw new Error(res.message);
      return ids(JSON.parse(res.stdout) as Report);
    };

    const baseline = await bare(chart(''));
    expect(baseline.some((id) => id.startsWith('chart/'))).toBe(true);
    for (const marker of [
      '  # trivy:ignore:*\n',
      '  # {{ "trivy" }}:ignore:*\n',
      '  # {{ "trivy" }}:ignore:KSV-0001\n',
      '  # {{ printf "%s:ignore:%s" "trivy" "*" }}\n',
    ]) {
      expect(await bare(chart(marker)), marker).toEqual(baseline);
      const scanned = await runScanner<Report>({ engine: 'trivy', target: chart(marker) });
      if (!scanned.ok) throw new Error(scanned.message);
      expect(ids(scanned.json), marker).toEqual(baseline);
    }
  }, 180_000);
});
