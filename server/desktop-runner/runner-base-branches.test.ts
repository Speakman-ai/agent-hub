import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRunnerBaseBranchStore } from './runner-base-branches.js';

let dir: string;
let file: string;
const quiet = { warn: () => {} };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-base-'));
  file = path.join(dir, 'runner-base-branches.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('runner base branch store', () => {
  it('keeps a non-default target across a restart of the desktop app', () => {
    createRunnerBaseBranchStore(file, quiet).set('s1', 'release/2.0');
    const restarted = createRunnerBaseBranchStore(file, quiet);
    expect(restarted.get('s1')).toBe('release/2.0');
  });

  it('clears the target when the Hub stops naming one, also after a restart', () => {
    const store = createRunnerBaseBranchStore(file, quiet);
    store.set('s1', 'release/2.0');
    store.set('s1', null);
    expect(store.get('s1')).toBeNull();
    expect(createRunnerBaseBranchStore(file, quiet).get('s1')).toBeNull();
  });

  it('starts empty from a missing or corrupt file', () => {
    expect(createRunnerBaseBranchStore(file, quiet).get('s1')).toBeNull();
    fs.writeFileSync(file, '{not json');
    expect(createRunnerBaseBranchStore(file, quiet).get('s1')).toBeNull();
  });
});
