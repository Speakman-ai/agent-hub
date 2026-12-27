import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { DbHandle } from '../db.js';
import type { OrgDatabase } from '../org-databases.js';
import { reclaimIdleDockerNetworks } from './docker-network-reclaim.js';
import type { DockerRunFn } from './docker-run.js';
import {
  SESSION_DOCKER_OWNERS_SCHEMA,
  createSessionDockerOwnership,
} from './session-docker-ownership.js';

const HUB = 'this-hub';
const S = '24eef516-1111-2222-3333-444455556666';
const PREFIX = '24eef516';
const ids = [
  ['the full id', S],
  ['the 8-character prefix', PREFIX],
];

function orgDb(sessions: string[], owners: Record<string, string> = {}): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY); ${SESSION_DOCKER_OWNERS_SCHEMA}`);
  for (const id of sessions) db.prepare('INSERT INTO sessions VALUES (?)').run(id);
  for (const [id, hub] of Object.entries(owners)) {
    db.prepare('INSERT INTO session_docker_owners VALUES (?, ?)').run(id, hub);
  }
  return db;
}

const readable = (db: Database.Database, orgId = 'default'): OrgDatabase => ({
  orgId,
  handle: { db } as unknown as DbHandle,
  error: null,
});
const unreadable: OrgDatabase = { orgId: 'second', handle: null, error: 'malformed' };

function ownershipOver(orgs: () => OrgDatabase[]) {
  const warn = vi.fn();
  return { warn, ownership: createSessionDockerOwnership({ hubId: () => HUB, orgs, warn }) };
}

describe('owns() while an organization cannot be read', () => {
  it.each(ids)('is false for a session recorded as ours elsewhere, by %s', (_name, id) => {
    let orgs = [readable(orgDb([S], { [S]: HUB }))];
    const { ownership } = ownershipOver(() => orgs);
    expect(ownership.owns(id)).toBe(true);
    orgs = [...orgs, unreadable];
    expect(ownership.owns(id)).toBe(false);
  });

  it.each(ids)('is false when it becomes unreadable during the claim, by %s', (_name, id) => {
    const db = orgDb([S]);
    const claimed = () => db.prepare('SELECT 1 FROM session_docker_owners').get() !== undefined;
    const { ownership } = ownershipOver(() =>
      claimed() ? [readable(db), unreadable] : [readable(db)],
    );
    expect(ownership.owns(id)).toBe(false);
    expect(claimed()).toBe(true);
  });

  it('does not record an owner to answer the question', () => {
    const db = orgDb([S]);
    const { ownership } = ownershipOver(() => [readable(db), unreadable]);
    expect(ownership.owns(S)).toBe(false);
    expect(db.prepare('SELECT * FROM session_docker_owners').all()).toEqual([]);
  });

  it('a claim by the sweep does not outrank an owner that was unreadable then', () => {
    const db = orgDb([S]);
    let second = unreadable;
    const { ownership } = ownershipOver(() => [readable(db), second]);
    ownership.claimSessions();
    expect(ownership.owns(S)).toBe(false);
    second = readable(orgDb([], { [S]: 'other-hub' }), 'second');
    expect(ownership.owns(S)).toBe(false);
    expect(ownership.owns(PREFIX)).toBe(false);
  });

  it('logs the reason once, and again after a recovery', () => {
    const ours = readable(orgDb([S], { [S]: HUB }));
    let orgs = [ours, unreadable];
    const { ownership, warn } = ownershipOver(() => orgs);
    for (const id of [S, PREFIX, 'another-session', S]) ownership.owns(id);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/second.*malformed/);
    orgs = [ours];
    expect(ownership.owns(S)).toBe(true);
    orgs = [ours, unreadable];
    ownership.owns(S);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps an idle network that would otherwise be reclaimed', async () => {
    let orgs = [readable(orgDb([S], { [S]: HUB })), unreadable];
    const { ownership } = ownershipOver(() => orgs);
    const row = {
      id: 'n1',
      name: `session-${PREFIX}_default`,
      createdAt: '2026-01-01 00:00:00 +0000 UTC',
      composeProject: `session-${PREFIX}`,
      session: '',
    };
    const run: DockerRunFn = async (argv) => ({
      ok: true,
      stdout: argv.includes('ls') ? JSON.stringify(row) : '',
      stderr: '',
    });
    const reclaim = async () =>
      (
        await reclaimIdleDockerNetworks({
          run,
          ownsSession: ownership.owns,
          log: () => {},
          warn: () => {},
        })
      ).removed;
    expect(await reclaim()).toEqual([]);
    orgs = orgs.slice(0, 1);
    expect(await reclaim()).toEqual([row.name]);
  });
});

it('owns() is false when the claim fails', () => {
  const db = orgDb([S]);
  db.pragma('query_only = ON');
  const { ownership } = ownershipOver(() => [readable(db)]);
  expect(ownership.owns(S)).toBe(false);
});

it('owns() ignores an organization that has no database yet', () => {
  const unused: OrgDatabase = { orgId: 'unused', handle: null, error: null };
  const { ownership } = ownershipOver(() => [readable(orgDb([S], { [S]: HUB })), unused]);
  expect(ownership.owns(S)).toBe(true);
});
