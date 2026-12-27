/**
 * Two Hubs on one docker daemon. The daemon is a fake; the databases are real
 * SQLite with only the tables the sweep reads.
 */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DbHandle } from '../db.js';
import type { OrgDatabase } from '../org-databases.js';
import type { DockerRunFn } from './docker-run.js';
import { createDockerLeftoverSweep } from './docker-leftover-sweep.js';
import {
  SESSION_DOCKER_OWNERS_SCHEMA,
  createSessionDockerOwnership,
} from './session-docker-ownership.js';

const S = '24eef516-1111-2222-3333-444455556666';
const PROJECT = 'session-24eef516';
const VOLUME = `${PROJECT}_preview-postgres-data`;
const HOUR = 3_600_000;

let daemon: Map<string, { kind: 'ps' | 'network' | 'volume'; compose?: string; session?: string }>;
let clock: number;

const run: DockerRunFn = async (argv) => {
  const ok = (lines: string[] = []) => ({ ok: true, stdout: lines.join('\n'), stderr: '' });
  if (argv.includes('rm')) {
    daemon.delete(argv.at(-1)!);
    return ok();
  }
  const filter = argv[argv.indexOf('--filter') + 1];
  const [, label, value] = filter.split('=');
  const field = label === 'agent-hub.session' ? 'session' : 'compose';
  const hits = [...daemon].filter(
    ([, r]) => r.kind === argv[1] && r[field] && (!value || r[field] === value),
  );
  return ok(
    hits.map(([id, r]) =>
      argv.includes('--format') ? JSON.stringify({ id, label: r[field] }) : id,
    ),
  );
};

function orgDb(...sessions: Array<[id: string, deletedAt: string | null]>): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, state TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE worktree_preview_groups (session_id TEXT, status TEXT);
    ${SESSION_DOCKER_OWNERS_SCHEMA}`);
  for (const [id, deletedAt] of sessions) {
    db.prepare('INSERT INTO sessions VALUES (?, NULL, ?, ?)').run(
      id,
      '2026-01-01 00:00:00',
      deletedAt,
    );
  }
  return db;
}

const org = (db: Database.Database, orgId = 'default'): OrgDatabase => ({
  orgId,
  handle: { db } as unknown as DbHandle,
  error: null,
});

function hub(id: string, orgs: () => OrgDatabase[]) {
  const logs: string[] = [];
  const quiet = { log: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
  const ownership = createSessionDockerOwnership({ hubId: () => id, orgs, ...quiet });
  const sweep = createDockerLeftoverSweep({
    run,
    ownership,
    orgs,
    getStartCount: () => 0,
    diskUsedPercent: async () => 99,
    now: () => clock,
    ...quiet,
  });
  return { sweep, ownership, logs };
}

const archive = (db: Database.Database) =>
  db.prepare("UPDATE sessions SET deleted_at = '2026-12-26'").run();
const copyOf = (db: Database.Database) => new Database(db.serialize());

beforeEach(() => {
  clock = Date.UTC(2026, 11, 27);
  daemon = new Map([
    ['pg-test', { kind: 'ps', session: S }],
    [`${PROJECT}_default`, { kind: 'network', compose: PROJECT }],
    [VOLUME, { kind: 'volume', compose: PROJECT }],
    ['scratch', { kind: 'volume', session: '24eef516' }],
  ]);
});

describe('docker leftover sweep', () => {
  it('removes nothing of a session an empty database has never known', async () => {
    const { sweep, logs } = hub('test-hub', () => [org(orgDb())]);
    await sweep();
    await sweep();
    expect(daemon.size).toBe(4);
    expect(logs.filter((l) => l.includes(PROJECT))).toHaveLength(1);
  });

  it('removes what an archived session of this Hub left', async () => {
    const db = orgDb([S, null]);
    const { sweep } = hub('hub', () => [org(db)]);
    await sweep();
    expect(daemon.size).toBe(4);
    archive(db);
    await sweep();
    expect(daemon.size).toBe(0);
  });

  it('still recognizes its own session after the row was purged', async () => {
    const db = orgDb([S, null]);
    const { sweep } = hub('hub', () => [org(db)]);
    await sweep();
    db.exec('DELETE FROM sessions');
    await sweep();
    expect(daemon.size).toBe(0);
  });

  it("leaves the original's resources alone from a copied database", async () => {
    const original = orgDb([S, null]);
    await hub('hub', () => [org(original)]).sweep();
    const copied = copyOf(original);
    const { sweep, ownership } = hub('test-hub', () => [org(copied)]);

    // Open and long idle in the copy: the unused-volume rule would take it.
    daemon.delete('pg-test');
    await sweep();
    clock += 2 * HOUR;
    await sweep();
    archive(copied);
    await sweep();
    expect(daemon.size).toBe(3);
    expect(ownership.owns(S)).toBe(false);
  });

  it('frees the volumes of its own idle session', async () => {
    const db = orgDb([S, null]);
    const { sweep } = hub('hub', () => [org(db)]);
    await sweep();
    clock += 2 * HOUR;
    await sweep();
    expect(daemon.has(VOLUME)).toBe(false);
    expect(daemon.has('pg-test')).toBe(true);
  });

  it('keeps a session that is open in another organization', async () => {
    const orgs = [org(orgDb()), org(orgDb([S, null]), 'second')];
    const { sweep } = hub('hub', () => orgs);
    await sweep();
    expect(daemon.size).toBe(4);
    archive(orgs[1].handle!.db);
    await sweep();
    expect(daemon.size).toBe(0);
  });

  it('removes nothing while a database cannot be read', async () => {
    const db = orgDb([S, null]);
    const broken: OrgDatabase = { orgId: 'second', handle: null, error: 'malformed' };
    archive(db);
    await hub('hub', () => [org(db), broken]).sweep();
    await hub('hub', () => {
      throw new Error('no orgs');
    }).sweep();
    await hub('hub', () => [org(new Database(':memory:'))]).sweep();
    expect(daemon.size).toBe(4);
  });
});

describe('ownership', () => {
  it('claims a session newer than the last sweep when asked about it', () => {
    const db = orgDb([S, null], ['hub-main', null]);
    const { ownership } = hub('hub', () => [org(db)]);
    expect(ownership.owns(S)).toBe(true);
    expect(ownership.owns('24eef516')).toBe(true);
    expect(ownership.owns('hub-main')).toBe(true);
    expect(ownership.owns('24eef516-9999-2222-3333-444455556666')).toBe(false);
    expect(ownership.owns('%')).toBe(false);
  });
});
