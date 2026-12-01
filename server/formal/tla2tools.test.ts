import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cachedJarPath,
  ChecksumMismatchError,
  ensureTla2Tools,
  sha256Hex,
  TLA2TOOLS_PIN,
  type FetchLike,
} from './tla2tools.js';

const GOOD = new TextEncoder().encode('pretend this is tla2tools.jar');
const pin = {
  version: '0.0.1-test',
  url: 'https://example.invalid/tla2tools.jar',
  sha256: sha256Hex(GOOD),
};

function fetchReturning(bytes: Uint8Array, status = 200) {
  return vi.fn<FetchLike>(async () => ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.slice().buffer,
  }));
}

describe('ensureTla2Tools', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tla2tools-test-'));
    delete process.env.AGENT_HUB_FORMAL_CACHE_DIR;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('pins an official tlaplus release with a sha256', () => {
    expect(TLA2TOOLS_PIN.url).toBe(
      `https://github.com/tlaplus/tlaplus/releases/download/v${TLA2TOOLS_PIN.version}/tla2tools.jar`,
    );
    expect(TLA2TOOLS_PIN.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('caches under the gitignored .cache/formal directory', () => {
    expect(cachedJarPath(root, pin)).toBe(
      join(root, '.cache', 'formal', 'tla2tools-0.0.1-test.jar'),
    );
    const gitignore = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.gitignore'),
      'utf8',
    );
    expect(gitignore.split('\n')).toContain('.cache/');
  });

  it('resolves a relative cache override to an absolute path', async () => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      process.env.AGENT_HUB_FORMAL_CACHE_DIR = '.cache/custom';
      const expected = join(process.cwd(), '.cache', 'custom', 'tla2tools-0.0.1-test.jar');
      expect(cachedJarPath('relative-root', pin)).toBe(expected);
      const path = await ensureTla2Tools({
        repoRoot: 'relative-root',
        pin,
        fetchImpl: fetchReturning(GOOD),
      });
      expect(path).toBe(expected);
      expect(existsSync(expected)).toBe(true);
      delete process.env.AGENT_HUB_FORMAL_CACHE_DIR;
      expect(cachedJarPath('relative-root', pin)).toBe(
        join(process.cwd(), 'relative-root', '.cache', 'formal', 'tla2tools-0.0.1-test.jar'),
      );
    } finally {
      process.chdir(cwd);
      delete process.env.AGENT_HUB_FORMAL_CACHE_DIR;
    }
  });

  it('downloads, verifies, and caches the jar', async () => {
    const fetchImpl = fetchReturning(GOOD);
    const path = await ensureTla2Tools({ repoRoot: root, pin, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith(pin.url);
    expect(readFileSync(path)).toEqual(Buffer.from(GOOD));
  });

  it('reuses a verified cached jar without downloading', async () => {
    const target = cachedJarPath(root, pin);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, GOOD);
    const fetchImpl = fetchReturning(GOOD);
    expect(await ensureTla2Tools({ repoRoot: root, pin, fetchImpl })).toBe(target);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('replaces a cached jar whose hash no longer matches', async () => {
    const target = cachedJarPath(root, pin);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'tampered');
    const fetchImpl = fetchReturning(GOOD);
    await ensureTla2Tools({ repoRoot: root, pin, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(readFileSync(target)).toEqual(Buffer.from(GOOD));
  });

  it('fails loudly on a checksum mismatch and caches nothing', async () => {
    const fetchImpl = fetchReturning(new TextEncoder().encode('something else'));
    await expect(ensureTla2Tools({ repoRoot: root, pin, fetchImpl })).rejects.toBeInstanceOf(
      ChecksumMismatchError,
    );
    await expect(ensureTla2Tools({ repoRoot: root, pin, fetchImpl })).rejects.toThrow(
      /checksum mismatch[\s\S]*expected sha256/,
    );
    expect(existsSync(cachedJarPath(root, pin))).toBe(false);
  });

  it('reports HTTP failures', async () => {
    const fetchImpl = fetchReturning(GOOD, 404);
    await expect(ensureTla2Tools({ repoRoot: root, pin, fetchImpl })).rejects.toThrow(/HTTP 404/);
  });
});
