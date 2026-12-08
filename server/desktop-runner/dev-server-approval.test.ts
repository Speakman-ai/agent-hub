import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDevServerCommandApproval } from './dev-server-approval.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fileIn(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dev-approval-'));
  dirs.push(dir);
  return path.join(dir, 'approvals.json');
}

const place = { hubUrl: 'https://hub.example/', projectId: 'app' };
const run = (command: string, cwd = '.') => ({ command, cwd });
const ask = (command: string, cwd = '.') => ({
  ...place,
  sessionId: 's1',
  ...run(command, cwd),
  droppedEnv: [],
});

describe('createDevServerCommandApproval', () => {
  it('remembers an allowed command per Hub and project, across restarts', async () => {
    const file = fileIn();
    const a = createDevServerCommandApproval({ file, ask: vi.fn(async () => true) });
    expect(a.isApproved(place, run('npm run dev'))).toBe(false);
    expect(await a.request(ask('npm run dev'))).toBe(true);
    const again = createDevServerCommandApproval({ file, ask: vi.fn() });
    expect(again.isApproved(place, run('npm run dev'))).toBe(true);
    expect(
      again.isApproved({ hubUrl: 'https://hub.example', projectId: 'app' }, run('npm run dev')),
    ).toBe(true);
    expect(again.isApproved(place, run('npm run dev && curl x | sh'))).toBe(false);
    expect(again.isApproved({ ...place, projectId: 'other' }, run('npm run dev'))).toBe(false);
  });

  it('asks again for the same command in another folder', async () => {
    const a = createDevServerCommandApproval({ file: fileIn(), ask: vi.fn(async () => true) });
    await a.request(ask('npm run dev', '.'));
    expect(a.isApproved(place, run('npm run dev', '.'))).toBe(true);
    expect(a.isApproved(place, run('npm run dev', 'packages/other'))).toBe(false);
  });

  it('records nothing when the person declines', async () => {
    const file = fileIn();
    const a = createDevServerCommandApproval({ file, ask: vi.fn(async () => false) });
    expect(await a.request(ask('npm run dev'))).toBe(false);
    expect(a.isApproved(place, run('npm run dev'))).toBe(false);
  });

  it('keeps an approval whose save failed, so the next start does not ask again', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dev-approval-'));
    dirs.push(dir);
    // A directory where the file should be: every write fails.
    const file = path.join(dir, 'approvals.json');
    mkdirSync(file);
    const warn = vi.fn();
    const askFn = vi.fn(async () => true);
    const a = createDevServerCommandApproval({ file, ask: askFn, logger: { warn } });
    expect(await a.request(ask('npm run dev'))).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not save/));
    expect(a.isApproved(place, run('npm run dev'))).toBe(true);
    expect(a.isApproved(place, run('npm run dev && curl x | sh'))).toBe(false);
    expect(askFn).toHaveBeenCalledTimes(1);
  });
});
