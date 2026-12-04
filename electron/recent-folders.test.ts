import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  createRecentFolders as createStore,
  normalizeRecentFolder,
  type RecentFolders,
} from './recent-folders.js';

let tmp: string;
let file: string;
let stores: RecentFolders[] = [];
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'ah-recent-'));
  file = path.join(tmp, 'recent-folders.json');
});
afterEach(async () => {
  // Saves are written in the background; let them land before removing the dir.
  await Promise.all(stores.map((s) => s.flush()));
  stores = [];
  rmSync(tmp, { recursive: true, force: true });
});

function createRecentFolders(opts: Parameters<typeof createStore>[0]): RecentFolders {
  const store = createStore(opts);
  stores.push(store);
  return store;
}

function folder(name: string): string {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('recent folders', () => {
  it('lists the most recent first, without duplicates', async () => {
    const recent = createRecentFolders({ filePath: file });
    const [a, b] = [folder('a'), folder('b')];
    expect(recent.add(a)).toBe(true);
    expect(recent.add(b)).toBe(true);
    expect(recent.add(a)).toBe(true);
    expect(recent.list()).toEqual([a, b]);
    await recent.flush();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ folders: [a, b] });
    // A fresh store reads the saved list.
    expect(createRecentFolders({ filePath: file }).list()).toEqual([a, b]);
  });

  it('keeps only the newest entries past the cap', () => {
    const recent = createRecentFolders({ filePath: file, max: 3 });
    const dirs = ['1', '2', '3', '4'].map(folder);
    for (const d of dirs) recent.add(d);
    expect(recent.list()).toEqual([dirs[3], dirs[2], dirs[1]]);
  });

  it('prunes folders that are gone from disk, also from the saved file', async () => {
    const [a, b] = [folder('a'), folder('b')];
    writeFileSync(file, JSON.stringify({ folders: [a, path.join(tmp, 'gone'), b] }));
    const recent = createRecentFolders({ filePath: file });
    expect(recent.list()).toEqual([a, b]);
    await recent.flush();
    expect(JSON.parse(readFileSync(file, 'utf8')).folders).toEqual([a, b]);
    rmSync(a, { recursive: true });
    expect(recent.list()).toEqual([b]);
    await recent.flush();
  });

  it('refuses relative paths, files and missing folders', () => {
    const recent = createRecentFolders({ filePath: file });
    writeFileSync(path.join(tmp, 'f.txt'), 'x');
    expect(recent.add('relative/dir')).toBe(false);
    expect(recent.add(path.join(tmp, 'f.txt'))).toBe(false);
    expect(recent.add(path.join(tmp, 'missing'))).toBe(false);
    expect(recent.add(42)).toBe(false);
    expect(recent.list()).toEqual([]);
  });

  it('clears the list and removes a single folder', async () => {
    const recent = createRecentFolders({ filePath: file });
    const [a, b] = [folder('a'), folder('b')];
    recent.add(a);
    recent.add(b);
    recent.remove(a);
    expect(recent.list()).toEqual([b]);
    await recent.clear();
    expect(recent.list()).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ folders: [] });
  });

  it('starts empty on a missing or corrupt file', () => {
    expect(createRecentFolders({ filePath: file }).list()).toEqual([]);
    writeFileSync(file, '{not json');
    expect(createRecentFolders({ filePath: file }).list()).toEqual([]);
  });

  it('normalizes stored paths', () => {
    expect(normalizeRecentFolder('/a/b/../c/')).toBe(path.resolve('/a/c'));
    expect(normalizeRecentFolder('  ')).toBeNull();
    expect(normalizeRecentFolder('/a\0b')).toBeNull();
  });
});
