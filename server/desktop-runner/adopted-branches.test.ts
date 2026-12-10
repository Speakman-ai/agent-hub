import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdoptedBranchStore } from './adopted-branches.js';

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('adopted branch store', () => {
  it('keeps entries across instances (an app restart) until deleted', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'adopted-'));
    const file = path.join(dir, 'nested', 'runner-adopted-branches.json');
    createAdoptedBranchStore(file).set('s1', 'feat/work');
    const again = createAdoptedBranchStore(file);
    expect(again.get('s1')).toBe('feat/work');
    expect(again.get('s2')).toBeNull();
    again.delete('s1');
    expect(createAdoptedBranchStore(file).get('s1')).toBeNull();
  });

  it('reads a corrupt or foreign file as empty', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'adopted-'));
    const file = path.join(dir, 'f.json');
    writeFileSync(file, '{not json');
    expect(createAdoptedBranchStore(file).get('s1')).toBeNull();
    writeFileSync(file, JSON.stringify({ s1: 7, s2: 'ok' }));
    expect(createAdoptedBranchStore(file).get('s1')).toBeNull();
    expect(createAdoptedBranchStore(file).get('s2')).toBe('ok');
  });
});
