import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DISK_USAGE_WORKER_SOURCE } from './disk-usage-worker-source.js';
import { measureFolders } from './disk-usage.js';

const KB = 1024;
let dir: string;
const write = (name: string, kb: number) => {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(kb * KB, 1));
  return file;
};
const folder = (name: string) => ({ label: name, path: path.join(dir, name) });

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'disk-usage-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('measureFolders', () => {
  it('adds up folders, largest first, and skips one that is not there', async () => {
    write('small/a', 64);
    write('big/deep/er/b', 512);
    const sizes = await measureFolders([folder('small'), folder('big'), folder('gone')], dir);
    expect(sizes.map((s) => [s.label, s.complete])).toEqual([
      ['big', true],
      ['small', true],
    ]);
    expect(sizes[0]!.bytes).toBeGreaterThanOrEqual(512 * KB);
    expect(sizes[1]!.bytes).toBeLessThan(256 * KB);
  });

  it('counts a listed folder inside another once, a hard link once, and no link target', async () => {
    const file = write('outer/inner/a', 512);
    linkSync(write('outer/own', 64), path.join(dir, 'outer', 'same'));
    symlinkSync(file, path.join(dir, 'outer', 'link'));
    const sizes = await measureFolders([folder('outer'), folder('outer/inner')], dir);
    expect(sizes.map((s) => s.label)).toEqual(['outer/inner', 'outer']);
    expect(sizes[1]!.bytes).toBeLessThan(120 * KB);
  });

  it('estimates a folder it has no time to walk', async () => {
    // One empty folder among many full ones, so what is seen first says little.
    for (let i = 0; i < 400; i++) write(`many/${i}/sub/file`, 16);
    mkdirSync(path.join(dir, 'many', 'empty'));
    const source = DISK_USAGE_WORKER_SOURCE.replace('WALK_SHARE = 0.4', 'WALK_SHARE = 0');
    const [size] = await measureFolders([folder('many')], dir, 1_000, source);
    expect(size).toMatchObject({ label: 'many', complete: false });
    expect(size!.bytes).toBeGreaterThan(400 * 16 * KB * 0.8);
    expect(size!.bytes).toBeLessThan(400 * 16 * KB * 1.3);
  });
});
