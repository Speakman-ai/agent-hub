/** Every docker call is faked; nothing here touches a daemon. */

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DockerRunResult } from './docker-run.js';
import {
  createUnusedVolumeReaper,
  makePreviewSessionUsageLookup,
  PRESSURE_STOPPED_GRACE_MS,
  SESSION_IDLE_MS,
  STOPPED_GRACE_MS,
  type PreviewSessionUsage,
} from './unused-volume-reaper.js';

const ok = (stdout = ''): DockerRunResult => ({ ok: true, stdout, stderr: '' });
const A = 'aaaaaaaa';
const B = 'bbbbbbbb';
const C = 'cccccccc';
const vol = (prefix: string) => `session-${prefix}_db`;

let clock: number;
let disk: number | null;
/** Volume name to compose project. */
let volumes: Map<string, string>;
let containers: Set<string>;
let sessions: Map<string, PreviewSessionUsage>;
let startCounts: Map<string, number>;
let calls: string[][];
let beforeRecheck: (() => void) | null;
let failList: boolean;

async function run(argv: string[]): Promise<DockerRunResult> {
  calls.push(argv);
  const row = (id: string, label: string) => JSON.stringify({ id, label }) + '\n';
  if (argv[1] === 'volume' && argv[2] === 'ls') {
    return ok([...volumes].map(([name, project]) => row(name, project)).join(''));
  }
  if (argv[1] === 'ps' && argv[2] === '-a') {
    if (failList) return { ok: false, stdout: '', stderr: 'daemon down' };
    return ok([...containers].map((project) => row('c', project)).join(''));
  }
  if (argv[1] === 'ps' && argv[2] === '-aq') {
    beforeRecheck?.();
    return ok([...containers].some((project) => argv[4].endsWith(`=${project}`)) ? 'c\n' : '');
  }
  if (argv[1] === 'volume' && argv[2] === 'rm') {
    volumes.delete(argv[3]);
    if (disk !== null) disk -= 6;
    return ok();
  }
  throw new Error(`unexpected docker call: ${argv.join(' ')}`);
}

const makeSweep = () =>
  createUnusedVolumeReaper({
    run,
    getUsage: (prefix) => sessions.get(prefix) ?? null,
    getStartCount: (project) => startCounts.get(project) ?? 0,
    diskUsedPercent: async () => disk,
    now: () => clock,
    log: () => {},
    warn: () => {},
  });

function addStack(prefix: string, usage: Partial<PreviewSessionUsage> = {}) {
  volumes.set(vol(prefix), `session-${prefix}`);
  sessions.set(prefix, { previewActive: false, merged: false, lastActiveMs: clock, ...usage });
}

beforeEach(() => {
  clock = 1_800_000_000_000;
  disk = 50;
  volumes = new Map();
  containers = new Set();
  sessions = new Map();
  startCounts = new Map();
  calls = [];
  beforeRecheck = null;
  failList = false;
});

describe('createUnusedVolumeReaper', () => {
  it('removes a merged session volume only after the preview has been stopped for the grace', async () => {
    addStack(A, { merged: true });
    const sweep = makeSweep();
    expect(await sweep()).toEqual([]);
    clock += STOPPED_GRACE_MS - 1;
    expect(await sweep()).toEqual([]);
    clock += 1;
    expect(await sweep()).toEqual([vol(A)]);
  });

  it('removes an idle session volume and keeps an active one', async () => {
    addStack(A, { lastActiveMs: clock - SESSION_IDLE_MS });
    addStack(B);
    const sweep = makeSweep();
    await sweep();
    clock += STOPPED_GRACE_MS;
    expect(await sweep()).toEqual([vol(A)]);
    expect(volumes.has(vol(B))).toBe(true);
  });

  it('restarts the wait when the preview ran in between', async () => {
    addStack(A, { merged: true });
    const sweep = makeSweep();
    await sweep();
    containers.add(`session-${A}`);
    clock += STOPPED_GRACE_MS;
    await sweep();
    containers.clear();
    expect(await sweep()).toEqual([]);
    clock += STOPPED_GRACE_MS;
    expect(await sweep()).toEqual([vol(A)]);
  });

  it('restarts the wait when the preview started and stopped between two sweeps', async () => {
    disk = 99;
    addStack(A);
    const sweep = makeSweep();
    await sweep();
    clock += PRESSURE_STOPPED_GRACE_MS;
    startCounts.set(`session-${A}`, 1);
    expect(await sweep()).toEqual([]);
    clock += PRESSURE_STOPPED_GRACE_MS - 1;
    expect(await sweep()).toEqual([]);
    clock += 1;
    expect(await sweep()).toEqual([vol(A)]);
  });

  it('never touches running or starting previews, or stacks without an open Hub session', async () => {
    disk = 99;
    addStack(A, { merged: true });
    containers.add(`session-${A}`);
    addStack(B, { merged: true, previewActive: true });
    volumes.set('backend_db', 'backend');
    volumes.set(vol(C), `session-${C}`);
    const sweep = makeSweep();
    await sweep();
    clock += SESSION_IDLE_MS;
    expect(await sweep()).toEqual([]);
    expect(volumes.size).toBe(4);
  });

  it('frees the least recently used sessions first and stops at the target', async () => {
    disk = 86;
    addStack(A, { lastActiveMs: clock - 1_000 });
    addStack(B, { lastActiveMs: clock - 3_000 });
    addStack(C, { lastActiveMs: clock - 2_000 });
    const sweep = makeSweep();
    expect(await sweep()).toEqual([]);
    clock += PRESSURE_STOPPED_GRACE_MS;
    expect(await sweep()).toEqual([vol(B), vol(C)]);
    expect(volumes.has(vol(A))).toBe(true);
  });

  it.each([84, null])('keeps open sessions volumes when disk usage is %s', async (used) => {
    disk = used;
    addStack(A);
    const sweep = makeSweep();
    await sweep();
    clock += STOPPED_GRACE_MS;
    expect(await sweep()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['a container appears', () => containers.add(`session-${A}`)],
    [
      'a preview starts',
      () => sessions.set(A, { previewActive: true, merged: true, lastActiveMs: clock }),
    ],
    ['a preview starts and stops', () => startCounts.set(`session-${A}`, 1)],
  ])('keeps the volume when %s between the listing and the removal', async (_name, change) => {
    addStack(A, { merged: true });
    const sweep = makeSweep();
    await sweep();
    clock += STOPPED_GRACE_MS;
    beforeRecheck = change;
    expect(await sweep()).toEqual([]);
    expect(calls.some((argv) => argv[2] === 'rm')).toBe(false);
  });

  it('removes nothing when containers cannot be listed', async () => {
    addStack(A, { merged: true });
    const sweep = makeSweep();
    await sweep();
    clock += STOPPED_GRACE_MS;
    failList = true;
    expect(await sweep()).toEqual([]);
  });
});

describe('makePreviewSessionUsageLookup', () => {
  function setup() {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE sessions (id TEXT, state TEXT, updated_at TEXT, deleted_at TEXT);
      CREATE TABLE worktree_preview_groups (session_id TEXT, status TEXT);`);
    const add = (
      id: string,
      state: string | null,
      updated: string,
      deleted: string | null = null,
    ) => db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(id, state, updated, deleted);
    return { db, add, lookup: makePreviewSessionUsageLookup(db) };
  }
  const lastActiveMs = Date.UTC(2026, 11, 24, 10);

  it('reads merge state, activity as UTC, and live preview rows', () => {
    const { db, add, lookup } = setup();
    add(`${A}-1`, 'merged', '2026-12-24 10:00:00');
    expect(lookup(A)).toEqual({ previewActive: false, merged: true, lastActiveMs });
    const addGroup = db.prepare('INSERT INTO worktree_preview_groups VALUES (?, ?)');
    addGroup.run(`${A}-1`, 'failed');
    expect(lookup(A)?.previewActive).toBe(false);
    addGroup.run(`${A}-1`, 'starting');
    expect(lookup(A)?.previewActive).toBe(true);
  });

  it('returns null for archived or missing sessions', () => {
    const { add, lookup } = setup();
    add(`${A}-1`, 'merged', '2026-12-24 10:00:00', '2026-12-24 11:00:00');
    expect(lookup(A)).toBeNull();
    expect(lookup(B)).toBeNull();
  });

  it('counts a shared prefix as merged only when every open session is', () => {
    const { add, lookup } = setup();
    add(`${A}-1`, 'merged', '2026-12-20 10:00:00');
    add(`${A}-2`, null, '2026-12-24 10:00:00');
    expect(lookup(A)).toEqual({ previewActive: false, merged: false, lastActiveMs });
  });
});
