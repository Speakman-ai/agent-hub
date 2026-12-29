import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync } from 'fs';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import type { DbHandle } from '../db.js';
import type { OrgDatabase } from '../org-databases.js';
import {
  lookupFinalizeRunState,
  runFinalizeReaper,
  type FinalizeContainerInfo,
  type FinalizeReaperDocker,
  type FinalizeRunState,
  type FinalizeVolumeInfo,
} from './finalize-reaper.js';
import { HUB_DATABASE_FILE_SCHEMA } from '../hub-data-owner.js';
import { configureWorkspaceOwnership } from '../workspace-ownership.js';
import { finalizeSourceRoot, reapFinalizeSourceCheckouts } from './session-source.js';

const NOW = 1_700_000_000_000;
const OLD = NOW - 5 * 60_000;

function reap(
  over: Partial<FinalizeReaperDocker>,
  states: Record<string, FinalizeRunState>,
  removed: string[] = [],
) {
  const docker: FinalizeReaperDocker = {
    listFinalizeContainers: async () => [],
    listFinalizeGraphVolumes: async () => [],
    removeContainer: vi.fn(async (name) => void removed.push(name)),
    removeVolume: vi.fn(async (name) => void removed.push(name)),
    ...over,
  };
  return runFinalizeReaper({
    hubId: () => 'mine',
    runState: (id) => states[id] ?? 'unknown',
    docker,
    now: () => NOW,
    logger: { log: () => {}, warn: () => {} },
  });
}

const container = (
  name: string,
  runId: string,
  hub: string | null = 'mine',
  createdAtMs = OLD,
): FinalizeContainerInfo => ({ name, runId, hub, createdAtMs });

describe('finalize-reaper', () => {
  it('reaps its own containers once the run ended or its record was deleted', async () => {
    const res = await reap(
      {
        listFinalizeContainers: async () => [
          container('ended', 'a'),
          container('deleted', 'gone'),
          container('active', 'b'),
          container('unreadable', 'c'),
          container('young', 'a', 'mine', NOW - 10_000),
        ],
      },
      { a: 'ended', b: 'active', c: 'unreadable' },
    );
    expect(res.containersReaped).toEqual(['ended', 'deleted']);
    expect(res.skipped).toBe(3);
  });

  it("never touches another Hub's jobs, whatever this database says", async () => {
    const list = [container('stamped', 'gone', 'other'), container('copied', 'a', 'other')];
    const removed: string[] = [];
    await reap(
      { listFinalizeContainers: async () => list, listFinalizeGraphVolumes: async () => list },
      { a: 'ended' },
      removed,
    );
    expect(removed).toEqual([]);
  });

  it('reaps unstamped resources only when their run is on record as ended', async () => {
    const volume = (name: string, runId: string | null): FinalizeVolumeInfo => ({
      name,
      runId,
      hub: null,
    });
    const res = await reap(
      {
        listFinalizeContainers: async () => [
          container('known', 'a', null),
          container('foreign', 'gone', null),
        ],
        listFinalizeGraphVolumes: async () => [
          volume('known-graph', 'a'),
          volume('foreign-graph', 'gone'),
          volume('nameless-graph', null),
        ],
      },
      { a: 'ended' },
    );
    expect(res.containersReaped).toEqual(['known']);
    expect(res.volumesReaped).toEqual(['known-graph']);
  });

  it('continues past a failed removal', async () => {
    const res = await reap(
      {
        listFinalizeContainers: async () => [container('x', 'a'), container('y', 'a')],
        removeContainer: async (name) => {
          if (name === 'x') throw new Error('boom');
        },
      },
      { a: 'ended' },
    );
    expect(res.containersReaped).toEqual(['y']);
  });
});

describe('lookupFinalizeRunState', () => {
  const org = (orgId: string, sql = ''): OrgDatabase => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE finalize_runs (id TEXT, ended_at TEXT);
      CREATE TABLE deployments (id TEXT, status TEXT); ${HUB_DATABASE_FILE_SCHEMA} ${sql}`);
    return { orgId, handle: { db } as unknown as DbHandle, error: null };
  };

  it('looks in every organization, at runs and local deployments', () => {
    const orgs = [
      org('a', "INSERT INTO finalize_runs VALUES ('done', '2026-01-01')"),
      org(
        'b',
        `INSERT INTO finalize_runs VALUES ('busy', NULL);
         INSERT INTO deployments VALUES ('dep', 'running'), ('dep-done', 'success')`,
      ),
    ];
    const states = ['done', 'busy', 'dep', 'dep-done', 'nope'].map((id) =>
      lookupFinalizeRunState(id, orgs),
    );
    expect(states).toEqual(['ended', 'active', 'active', 'ended', 'unknown']);
  });

  it('does not take an ended run in a copied organization for this Hub’s', async () => {
    const copied = org(
      'copied',
      `INSERT INTO hub_database_file (key, file, copied) VALUES ('file', 'x', 1);
       INSERT INTO finalize_runs VALUES ('theirs', '2026-01-01'), ('busy', NULL);
       INSERT INTO deployments VALUES ('dep', 'cancelled')`,
    );
    // The active organization is this Hub's own.
    const orgs = [org('own', "INSERT INTO finalize_runs VALUES ('ours', '2026-01-01')"), copied];
    const state = (id: string) => lookupFinalizeRunState(id, orgs);
    expect(['ours', 'theirs', 'dep', 'busy'].map(state)).toEqual([
      'ended',
      'unknown',
      'unknown',
      'active',
    ]);

    // Checkouts nobody marked, as both Hubs left them before owners were recorded.
    configureWorkspaceOwnership({
      hubId: () => 'this-hub',
      ownsSession: () => false,
      ownsRun: (id) => state(id) === 'ended',
    });
    const dirs = ['ours.job.t', 'theirs.job.t'].map((n) => path.join(finalizeSourceRoot(), n));
    try {
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true });
        utimesSync(dir, 0, 0);
      }
      await reapFinalizeSourceCheckouts({
        retainRunIds: () =>
          new Set(
            readdirSync(finalizeSourceRoot()).filter((n) => !dirs.some((d) => d.endsWith(n))),
          ),
        logger: { warn: () => {} },
      });
      expect(dirs.map((d) => existsSync(d))).toEqual([false, true]);
    } finally {
      configureWorkspaceOwnership(null);
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }

    // The same evidence decides about containers without a Hub label.
    const res = await reap(
      {
        listFinalizeContainers: async () => [
          container('c-ours', 'ours', null),
          container('c-theirs', 'theirs', null),
        ],
      },
      { ours: state('ours'), theirs: state('theirs') },
    );
    expect(res.containersReaped).toEqual(['c-ours']);
  });

  it('says so when a database cannot be read', () => {
    const broken: OrgDatabase = { orgId: 'b', handle: null, error: 'malformed' };
    expect(lookupFinalizeRunState('x', [org('a'), broken])).toBe('unreadable');
    const noFile: OrgDatabase = { orgId: 'c', handle: null, error: null };
    expect(lookupFinalizeRunState('x', [org('a'), noFile])).toBe('unknown');
  });
});
