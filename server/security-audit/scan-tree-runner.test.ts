import '../test/setup.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { MAX_TOKENS, neutralizeTerraformSources } from './hcl-module-sources.js';
import { buildScanTree, isArchive } from './scan-tree.js';
import { prepareScanTree } from './scan-tree-runner.js';

function tree(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'scan-prep-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const dest = (): string => mkdtempSync(path.join(os.tmpdir(), 'scan-prep-dest-'));

describe('prepareScanTree (worker)', () => {
  it('builds the tree off the main thread and returns the report', async () => {
    const src = tree({
      'main.tf': 'module "m" {\n  source = "x/y/z"\n}\n',
      'a.tgz': Buffer.from([0x1f, 0x8b]),
    });
    const out = dest();
    const result = await prepareScanTree('trivy', src, out, { timeoutMs: 60_000 });
    expect(result).toEqual({
      ok: true,
      report: { skipped: [{ path: 'a.tgz', reason: 'archive' }] },
    });
    expect(readdirSync(out)).toEqual(['main.tf']);
  });

  it('times out', async () => {
    const src = tree({ 'main.tf': 'locals {}\n' });
    await expect(prepareScanTree('trivy', src, dest(), { timeoutMs: 1 })).resolves.toMatchObject({
      ok: false,
      reason: 'timeout',
    });
  });

  it('stops on abort, before or during the work', async () => {
    const src = tree({ 'main.tf': 'locals {}\n' });
    const pre = new AbortController();
    pre.abort();
    await expect(
      prepareScanTree('trivy', src, dest(), { timeoutMs: 60_000, signal: pre.signal }),
    ).resolves.toMatchObject({ ok: false, reason: 'aborted' });
    const mid = new AbortController();
    const pending = prepareScanTree('trivy', src, dest(), {
      timeoutMs: 60_000,
      signal: mid.signal,
    });
    mid.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'aborted' });
  });

  it('reports a file it cannot read safely as a failure', async () => {
    const src = tree({ 'main.tf': 'module "a" {\n' });
    const result = await prepareScanTree('trivy', src, dest(), { timeoutMs: 60_000 });
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    if (!result.ok) expect(result.message).toContain('main.tf');
  });

  it('turns a worker that runs out of heap into a failure, not a Hub crash', async () => {
    // A tiny heap cap makes any real work exhaust it.
    const src = tree({ 'main.tf': `locals {\n${'  a = 1\n'.repeat(200_000)}}\n` });
    const result = await prepareScanTree('trivy', src, dest(), { timeoutMs: 60_000, maxHeapMb: 4 });
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('preparation limits', () => {
  it('leaves oversized files out instead of reading them', async () => {
    const src = tree({ 'huge.tf': Buffer.alloc(3 * 1024 * 1024, 0x0a), 'ok.tf': 'locals {}\n' });
    const out = dest();
    const report = await buildScanTree('trivy', src, out);
    expect(report.skipped).toEqual([{ path: 'huge.tf', reason: 'too_large' }]);
    expect(existsSync(path.join(out, 'huge.tf'))).toBe(false);
  });

  it('caps tokens per Terraform file', () => {
    const text = `locals {\n${'a\n'.repeat(MAX_TOKENS)}}\n`;
    expect(neutralizeTerraformSources(text)).toMatchObject({
      ok: false,
      message: expect.stringContaining('tokens'),
    });
  });

  it('recognizes archive formats by content', () => {
    const tar = Buffer.alloc(512);
    tar.write('ustar', 257, 'latin1');
    for (const head of [
      Buffer.from([0x1f, 0x8b]),
      Buffer.from('PK\u0003\u0004', 'latin1'),
      Buffer.from('BZh9'),
      Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
      tar,
    ]) {
      expect(isArchive(head)).toBe(true);
    }
    expect(isArchive(Buffer.from('resource "x" "y" {}\n'))).toBe(false);
  });

  it('does not skip archives for gitleaks, which scans names and text itself', async () => {
    const src = tree({ 'a.tgz': Buffer.from([0x1f, 0x8b]) });
    const out = dest();
    expect((await buildScanTree('gitleaks', src, out)).skipped).toEqual([]);
    expect(existsSync(path.join(out, 'a.tgz'))).toBe(true);
  });
});

describe('cancellation during filesystem work', () => {
  function bigTree(): string {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3000; i += 1)
      files[`d${i % 30}/f${i}.tf`] = `locals {\n  a${i} = ${i}\n}\n`;
    return tree(files);
  }

  it('resolves only after the worker stopped writing', async () => {
    const out = dest();
    const ac = new AbortController();
    const pending = prepareScanTree('trivy', bigTree(), out, {
      timeoutMs: 60_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 50);
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'aborted' });
    const count = (): number =>
      readdirSync(out, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
    const before = count();
    await new Promise((r) => setTimeout(r, 300));
    expect(count()).toBe(before);
  });

  it('runScanner leaves no run dir behind after an abort or timeout mid-preparation', async () => {
    const { runScanner } = await import('./scanner-exec.js');
    const savedTmp = process.env.TMPDIR;
    const privateTmp = mkdtempSync(path.join(os.tmpdir(), 'scan-cleanup-'));
    process.env.TMPDIR = privateTmp;
    try {
      const target = bigTree();
      const ac = new AbortController();
      const aborted = runScanner({ engine: 'trivy', bin: 'trivy', target, signal: ac.signal });
      setTimeout(() => ac.abort(), 50);
      await expect(aborted).resolves.toMatchObject({ ok: false, reason: 'aborted' });
      await expect(
        runScanner({ engine: 'trivy', bin: 'trivy', target, timeoutMs: 80 }),
      ).resolves.toMatchObject({ ok: false, reason: 'timeout' });
      expect(readdirSync(privateTmp).filter((n) => n.startsWith('agenthub-'))).toEqual([]);
    } finally {
      process.env.TMPDIR = savedTmp;
    }
  });
});
