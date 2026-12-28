/** Two Hubs on one workspaces folder. Each deletes only what it made. */
import './test/setup.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./workspaces-root.js', async () => {
  const fs = await import('fs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspaces-root-'));
  return { WORKSPACES_ROOT: root, resolveWorkspacesRoot: () => root };
});

import { WORKSPACES_ROOT } from './workspaces-root.js';
import {
  claimWorkspace,
  configureWorkspaceOwnership,
  workspaceOwner,
} from './workspace-ownership.js';
import { cleanupStaleWorkspaces, removeWorkspace, removeWorkspaceAsync } from './worktree.js';
import {
  reapFinalizeSourceCheckouts,
  retainedFinalizeSourceIdsOfAllOrgs,
} from './finalize/session-source.js';
import { createLocalRunnerBackend } from './finalize/runner-backend-local.js';

const DAY = 24 * 60 * 60 * 1000;
let projects: string;

/** Act as one of the Hubs. `sessions`: the ones its database says it made. */
function as(hub: string, sessions: string[] = [], runs: string[] = []): void {
  configureWorkspaceOwnership({
    hubId: () => hub,
    ownsSession: (id) => sessions.includes(id),
    ownsRun: (id) => runs.includes(id),
  });
}

function folder(...parts: string[]): string {
  const dir = path.join(WORKSPACES_ROOT, ...parts);
  mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 3 * DAY);
  utimesSync(dir, old, old);
  return dir;
}

function made(hub: string, ...parts: string[]): string {
  as(hub);
  claimWorkspace(path.join(WORKSPACES_ROOT, ...parts));
  return folder(...parts);
}

beforeEach(() => {
  projects = mkdtempSync(path.join(os.tmpdir(), 'projects-'));
});
afterEach(() => {
  configureWorkspaceOwnership(null);
  rmSync(projects, { recursive: true, force: true });
  for (const entry of readdirSync(WORKSPACES_ROOT)) {
    rmSync(path.join(WORKSPACES_ROOT, entry), { recursive: true, force: true });
  }
});

describe('session clones', () => {
  it('a Hub with an empty database deletes none of the live Hub’s, whatever asks for it', async () => {
    const live = made('live', 'app', 'session-0badcafe');
    const process = made('live', 'app', 'bg-custom-x');
    const unmarked = folder('app', 'session-0badf00d');
    as('second');
    await cleanupStaleWorkspaces(path.join(projects, 'app'), DAY, {
      isSessionRecoverable: () => false,
    });
    expect(removeWorkspace(live)).toBe(false);
    expect(await removeWorkspaceAsync(live)).toBe(false);
    for (const dir of [live, process, unmarked]) expect(existsSync(dir), dir).toBe(true);
  });

  it('nor does one on a copied database that lists them as its own expired sessions', async () => {
    const live = made('live', 'app', 'session-0badcafe');
    as('copy', ['0badcafe']);
    await cleanupStaleWorkspaces(path.join(projects, 'app'), DAY, {
      isSessionRecoverable: () => false,
    });
    expect(await removeWorkspaceAsync(live)).toBe(false);
    // And it cannot take the folder over by using it.
    claimWorkspace(live);
    expect(workspaceOwner(live)).toBe('other');
  });

  it('the live Hub still clears its own leftovers, marked or known from its database', async () => {
    const marked = made('live', 'app', 'session-0badcafe');
    const process = made('live', 'app', 'bg-custom-x');
    const fromBefore = folder('app', 'session-0badf00d');
    const inUse = folder('app', 'session-0badbeef');
    as('live', ['0badf00d', '0badbeef']);
    await cleanupStaleWorkspaces(path.join(projects, 'app'), DAY, {
      isSessionRecoverable: (id) => id === '0badbeef',
    });
    for (const dir of [marked, process, fromBefore]) expect(existsSync(dir), dir).toBe(false);
    expect(existsSync(inUse)).toBe(true);
    // The open one is marked now, so that no copy of the database can claim it.
    as('copy', ['0badbeef']);
    expect(workspaceOwner(inUse)).toBe('other');
  });

  it('claiming a folder that is already there needs the database to say it is ours', () => {
    const unmarked = folder('app', 'session-0badcafe');
    as('second');
    expect(claimWorkspace(unmarked)).toBe('unknown');
    as('live', ['0badcafe']);
    expect(claimWorkspace(unmarked)).toBe('own');
    as('second');
    expect(claimWorkspace(unmarked)).toBe('other');
  });

  it('says what it kept, once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    folder('app', 'cron-old');
    as('live');
    for (let i = 0; i < 2; i++) await cleanupStaleWorkspaces(path.join(projects, 'app'), DAY);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('cron-old'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('nothing is deleted before the Hub knows who it is', async () => {
    const dir = made('live', 'app', 'session-0badcafe');
    configureWorkspaceOwnership(null);
    expect(await removeWorkspaceAsync(dir)).toBe(false);
    configureWorkspaceOwnership({
      hubId: () => {
        throw new Error('orgs.db not initialized');
      },
      ownsSession: () => true,
    });
    expect(await removeWorkspaceAsync(dir)).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });
});

describe('projects whose folder is called workspace', () => {
  it('no longer share one folder, and the shared one is still cleaned', async () => {
    const theirs = made('live', 'site-workspace', 'session-0badcafe');
    const mine = made('live', '__hub__-workspace', 'session-0badf00d');
    const shared = made('live', 'workspace', 'session-0badbeef');
    await cleanupStaleWorkspaces(path.join(projects, '__hub__', 'workspace'), DAY, {
      isSessionRecoverable: () => false,
    });
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(shared)).toBe(false);
  });
});

describe('Finalize checkouts', () => {
  const root = () => path.join(WORKSPACES_ROOT, '.finalize-source');
  const reap = () => reapFinalizeSourceCheckouts({ root: root(), retainRunIds: () => new Set() });

  it('are deleted only by the Hub that made them', async () => {
    const dir = made('live', '.finalize-source', 'run-1.job.test');
    as('second');
    expect(await reap()).toEqual([]);
    as('copy', [], ['run-1']);
    expect(await reap()).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    as('live');
    expect(await reap()).toEqual(['run-1.job.test']);
  });

  it('from before owners were recorded go once the live Hub knows the run', async () => {
    folder('.finalize-source', 'run-1.job.test');
    folder('.finalize-source', 'run-2.job.test');
    as('live', [], ['run-1']);
    expect(await reap()).toEqual(['run-1.job.test']);
  });

  it('are marked before the checkout exists', async () => {
    as('live');
    let ownerDuringCheckout: string | null = null;
    const backend = createLocalRunnerBackend({
      sourceRoot: root(),
      hubId: () => 'live',
      materialize: async (_src, dest) => {
        ownerDuringCheckout = workspaceOwner(dest);
        mkdirSync(dest, { recursive: true });
      },
      startContainer: vi.fn(async () => {}) as never,
    });
    await backend.acquire({
      runId: 'run-1',
      jobId: 'test',
      matrixKey: '',
      worktreePath: '/x',
    } as never);
    expect(ownerDuringCheckout).toBe('own');
    as('second');
    expect(workspaceOwner(path.join(root(), 'run-1.job.test-default'))).toBe('other');
  });

  it('are never cleared for a job when another Hub made them, or nobody knows who did', async () => {
    const materialize = vi.fn(async (_src: string, dest: string) => {
      mkdirSync(dest, { recursive: true });
    });
    const acquire = (runId: string) =>
      createLocalRunnerBackend({
        sourceRoot: root(),
        hubId: () => 'second',
        materialize,
        startContainer: vi.fn(async () => {}) as never,
      }).acquire({ runId, jobId: 'test', matrixKey: '', worktreePath: '/x' } as never);

    const theirs = made('live', '.finalize-source', 'run-1.job.test-default');
    const unmarked = folder('.finalize-source', 'run-2.job.test-default');
    // The live Hub has claimed this one and is about to make it.
    as('live');
    claimWorkspace(path.join(root(), 'run-3.job.test-default'));
    as('second');
    await expect(acquire('run-1')).rejects.toThrow(/another Hub made it/);
    await expect(acquire('run-2')).rejects.toThrow(/nothing says/);
    await expect(acquire('run-3')).rejects.toThrow(/another Hub made it/);
    expect(materialize).not.toHaveBeenCalled();
    for (const dir of [theirs, unmarked]) expect(existsSync(dir), dir).toBe(true);

    // Its own from an earlier attempt is replaced as before.
    made('second', '.finalize-source', 'run-4.job.test-default');
    await acquire('run-4');
    expect(materialize).toHaveBeenCalledTimes(1);
  });

  it('are left alone after a failed start once they are another Hub’s', async () => {
    as('second');
    const dir = path.join(root(), 'run-5.job.test-default');
    const backend = createLocalRunnerBackend({
      sourceRoot: root(),
      hubId: () => 'second',
      materialize: async (_src, dest) => void mkdirSync(dest, { recursive: true }),
      startContainer: vi.fn(async () => {
        as('live');
        throw new Error('no container');
      }) as never,
    });
    await expect(
      backend.acquire({
        runId: 'run-5',
        jobId: 'test',
        matrixKey: '',
        worktreePath: '/x',
      } as never),
    ).rejects.toThrow('no container');
    expect(existsSync(dir)).toBe(true);
  });

  it('are all kept while an organization cannot be read', () => {
    expect(() =>
      retainedFinalizeSourceIdsOfAllOrgs([{ orgId: 'x', handle: null, error: 'locked' }]),
    ).toThrow(/org x/);
  });
});
