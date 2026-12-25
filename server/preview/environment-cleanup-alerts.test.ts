/**
 * Warnings about stuck cleanups, on real databases and the real fan-out and
 * inbox: only the clock and the environments' rows are set by hand.
 */
import '../test/setup.js';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentDbHandle, initDb, openDbHandle, type DbHandle } from '../db.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { cleanupBackoffMs } from '../finalize/qa-environment.js';
import { createMembership } from '../memberships-store.js';
import {
  handleBroadcastForNotifications,
  resetDesktopOnlyDedupeForTests,
  type FanoutDeps,
} from '../notification-fanout.js';
import {
  countUnreadNotifications,
  insertNotification,
  listNotifications,
} from '../notifications-store.js';
import { updateUserNotificationPrefs } from '../notification-prefs-store.js';
import type { DeviceTokenRowWithPrefs } from '../push.js';
import type { OrgDatabase } from '../org-databases.js';
import {
  createOrg,
  getActiveOrgId,
  getOrgsDb,
  initOrgsDb,
  setOrgsDbPathForTests,
} from '../orgs.js';
import type { Role } from '../roles.js';
import { recordEnvironmentCleanup } from './environment-cleanup-log.js';
import { createEnvironmentCleanupAlerts } from './environment-cleanup-alerts.js';
import { CLEANUP_STUCK_MS, isCleanupStuck } from './environment-cleanup-stuck.js';

const MIN = 60_000;
let dir: string;
let org: DbHandle;
let other: DbHandle;
let otherOrgId: string;
let clock: number;
let orgs: OrgDatabase[];
let viewers: string[];
let fanout: FanoutDeps;
const broadcast = vi.fn();

function user(id: string, orgId: string, role: Role) {
  getOrgsDb()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(id, id, 'x');
  createMembership(id, orgId, role);
}

/** A new Hub process each time, so nothing is remembered in memory. */
const check = () =>
  createEnvironmentCleanupAlerts({
    orgs: () => orgs,
    notify: (event) => handleBroadcastForNotifications(event, { broadcast, ...fanout }),
    projectViewers: () => viewers,
    projectName: () => 'Shop',
    countUnread: countUnreadNotifications,
    broadcast,
    now: () => clock,
    log: (m) => {
      throw new Error(m);
    },
  }).check();

/** A QA environment whose teardown was wanted now and fails `attempts` times. */
function stuckQa(handle: DbHandle, id: string, attempts: number, orgId = getActiveOrgId()) {
  const store = createQaEnvironmentStore(handle.db);
  store.insert({
    id,
    runId: `run-${id}`,
    sessionId: null,
    projectId: 'shop',
    orgId,
    headSha: 'a'.repeat(40),
    attempt: 1,
    source: 'preview',
    runnerKind: 'local',
    runnerRef: `qa-${id}`,
    waitingReason: null,
    deadlineAt: clock,
    createdAt: clock,
  });
  store.end({ id, status: 'stopped', detail: null, reason: 'qa_finished', now: clock });
  fail(handle, id, attempts);
  return store;
}
function fail(handle: DbHandle, id: string, times: number) {
  const store = createQaEnvironmentStore(handle.db);
  for (let i = 0; i < times; i++) store.cleanupRetry(id, 'docker is down', clock);
}

const inbox = (userId: string) => listNotifications(userId).items;

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(path.join(tmpdir(), 'ah-cleanup-alerts-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  org = currentDbHandle();
  otherOrgId = createOrg({ name: 'Other Inc' })!.id;
  mkdirSync(path.join(dir, 'other'));
  other = openDbHandle(path.join(dir, 'other'));
  user('owner', getActiveOrgId(), 'Owner');
  user('admin', getActiveOrgId(), 'Admin');
  user('member', getActiveOrgId(), 'User');
  user('other-admin', otherOrgId, 'Admin');
  viewers = ['owner', 'member'];
  fanout = {};
  orgs = [
    { orgId: getActiveOrgId(), handle: org, error: null },
    { orgId: otherOrgId, handle: other, error: null },
  ];
  clock = 1_800_000_000_000;
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('isCleanupStuck', () => {
  it('ignores an outage that ends within 15 minutes', () => {
    expect(isCleanupStuck({ attempts: 20, since: 0 }, CLEANUP_STUCK_MS - 1)).toBe(false);
    expect(isCleanupStuck({ attempts: 3, since: 0 }, CLEANUP_STUCK_MS)).toBe(false);
    expect(isCleanupStuck({ attempts: 4, since: 0 }, CLEANUP_STUCK_MS)).toBe(true);
    // Nobody retries it, or each attempt hangs.
    expect(isCleanupStuck({ attempts: 0, since: 0 }, 60 * MIN)).toBe(true);
  });

  it('is 7 attempts of a QA environment at its own backoff', () => {
    let elapsed = 0;
    let attempts = 1;
    while (!isCleanupStuck({ attempts, since: 0 }, elapsed)) {
      elapsed += cleanupBackoffMs(attempts - 1);
      attempts += 1;
    }
    expect(attempts).toBe(7);
  });
});

describe('the warning', () => {
  it('goes once to each admin, over many attempts and restarts', async () => {
    stuckQa(org, 'e1', 4);
    clock += 14 * MIN;
    await check();
    expect(inbox('owner')).toEqual([]);

    clock += MIN;
    await check();
    fail(org, 'e1', 3);
    clock += 60 * MIN;
    await check();
    await check();

    expect(inbox('owner')).toEqual([
      expect.objectContaining({
        category: 'environment_cleanup',
        title: 'A QA environment could not be cleaned up',
        body: 'Shop, aaaaaaa. Cleanup failed 4 times in 15 minutes: docker is down',
        readAt: null,
      }),
    ]);
    // An admin who cannot see the project is not told which one it is.
    expect(inbox('admin').map((n) => n.body)).toEqual(['Cleanup failed 4 times in 15 minutes.']);
    expect(inbox('member')).toEqual([]);
    expect(inbox('other-admin')).toEqual([]);
  });

  it('is sent later when a restart came between recording and sending it', async () => {
    stuckQa(org, 'e1', 4);
    clock += 15 * MIN;
    getOrgsDb()
      .prepare(
        `INSERT INTO environment_cleanup_alerts (key, source_key, org_id, raised_at)
         VALUES ('qa-e1', 'environment_cleanup:qa-e1:1', ?, 1)`,
      )
      .run(getActiveOrgId());
    await check();
    await check();
    expect(inbox('owner')).toHaveLength(1);
  });

  it('stops claiming a problem once the cleanup is confirmed, and can come back', async () => {
    const store = stuckQa(org, 'e1', 4);
    clock += 15 * MIN;
    await check();
    broadcast.mockClear();
    store.cleanupDone('e1', clock);
    await check();
    const [settled] = inbox('owner');
    expect(settled).toMatchObject({ title: 'Environment cleanup finished' });
    expect(settled!.body).not.toContain('docker is down');
    expect(settled!.readAt).not.toBeNull();
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'notification_read',
        ownerUserId: 'owner',
        ids: [settled!.id],
        unreadCount: 0,
      }),
    );
    // The sweep finds the same environment still there later.
    clock += MIN;
    const sweep = () =>
      recordEnvironmentCleanup(
        {
          kind: 'local',
          ref: 'qa-e1',
          orgId: getActiveOrgId(),
          outcome: 'failed',
          reason: 'it had already ended',
          detail: 'device busy',
        },
        clock,
      );
    for (let i = 0; i < 4; i++) {
      sweep();
      clock += 5 * MIN;
    }
    await check();
    expect(inbox('owner').filter((n) => !n.readAt)).toEqual([
      expect.objectContaining({ title: 'A leftover environment could not be cleaned up' }),
    ]);
  });

  it('is one for an environment its record and the sweep both fail on', async () => {
    stuckQa(org, 'e1', 4);
    recordEnvironmentCleanup(
      {
        kind: 'local',
        ref: 'qa-e1',
        orgId: getActiveOrgId(),
        outcome: 'failed',
        reason: 'r',
        detail: 'd',
      },
      clock,
    );
    clock += 90 * MIN;
    await check();
    expect(inbox('owner')).toHaveLength(1);
  });

  it('covers a PR environment', async () => {
    org.db
      .prepare(
        `INSERT INTO pr_environments (id, project_id, source, pr_number, head_sha, status,
           cleanup_pending, cleanup_target, cleanup_attempts, cleanup_since, cleanup_error,
           created_at, updated_at)
         VALUES ('p1', 'shop', 'native', 12, 'abc', 'stopped', 1, '{"runnerRef":"job-1"}', 15, ?,
           'agent unreachable', 1, 1)`,
      )
      .run(clock - 16 * MIN);
    await check();
    expect(inbox('owner')[0]).toMatchObject({
      title: 'A PR environment could not be cleaned up',
      body: 'Shop, PR #12. Cleanup failed 15 times in 16 minutes: agent unreachable',
    });
  });

  it('tells another organization’s admins, without naming the project', async () => {
    stuckQa(other, 'e2', 4, otherOrgId);
    clock += 15 * MIN;
    await check();
    expect(inbox('owner')).toEqual([]);
    expect(inbox('other-admin').map((n) => n.body)).toEqual([
      'Cleanup failed 4 times in 15 minutes. It belongs to Other Inc.',
    ]);
  });

  it('keeps a warning while its organization cannot be read', async () => {
    stuckQa(org, 'e1', 4);
    clock += 15 * MIN;
    await check();
    orgs = [{ orgId: getActiveOrgId(), handle: null, error: 'locked' }];
    await check();
    expect(inbox('owner')[0]!.readAt).toBeNull();
  });

  it('tells why a leftover stays only to those who can view its project', async () => {
    stuckQa(org, 'e1', 0).cleanupDone('e1', clock);
    const entry = { kind: 'local' as const, orgId: getActiveOrgId(), reason: 'r' };
    recordEnvironmentCleanup(
      { ...entry, ref: 'qa-e1', outcome: 'failed', detail: 'private path' },
      clock,
    );
    clock += 60 * MIN;
    await check();
    expect(inbox('owner')[0]!.body).toMatch(/^Shop, aaaaaaa\. .*private path$/);
    expect(inbox('admin')[0]!.body).not.toMatch(/Shop|private path/);
  });

  it.each(['has no record of it', 'cannot be read'])(
    'withholds why from everyone when its organization %s',
    async (why) => {
      // Viewers of every project there is, so only the unknown project withholds it.
      viewers = ['owner', 'admin'];
      if (why === 'cannot be read') {
        stuckQa(org, 'orphan', 0).cleanupDone('orphan', clock);
        orgs = [{ orgId: getActiveOrgId(), handle: null, error: 'locked' }];
      }
      const entry = { kind: 'local' as const, orgId: getActiveOrgId(), reason: 'r' };
      recordEnvironmentCleanup(
        { ...entry, ref: 'qa-orphan', outcome: 'failed', detail: 'private path' },
        clock,
      );
      clock += 60 * MIN;
      await check();
      for (const id of ['owner', 'admin']) {
        expect(inbox(id)).toHaveLength(1);
        expect(inbox(id)[0]!.body).not.toMatch(/private path|Shop/);
      }
    },
  );

  it('gives no details of a leftover nobody can be named for', async () => {
    const entry = { kind: 'local' as const, ref: 'x', orgId: null, reason: 'r' };
    recordEnvironmentCleanup({ ...entry, outcome: 'failed', detail: 'private path' }, clock);
    clock += 60 * MIN;
    await check();
    expect(inbox('owner')).toHaveLength(1);
    expect(inbox('owner')[0]!.body).not.toContain('private path');
  });
});

describe('a delivery that fails', () => {
  let failing: string[];
  let pushedTo: string[];

  const alert = () =>
    getOrgsDb().prepare('SELECT * FROM environment_cleanup_alerts').get() as {
      notified_at: number | null;
    };
  const prefs = (userId: string, channels: { in_app: boolean; desktop: boolean; push: boolean }) =>
    updateUserNotificationPrefs(userId, { environment_cleanup: channels });
  /** Live events of new notifications, by user. */
  const announced = () =>
    broadcast.mock.calls
      .map(([e]) => e as { type: string; ownerUserId: string })
      .filter((e) => e.type === 'notification_created')
      .map((e) => e.ownerUserId);
  const nextCheck = async () => {
    clock += MIN;
    // Kept in memory, so gone after a restart.
    resetDesktopOnlyDedupeForTests();
    await check();
  };

  beforeEach(() => {
    failing = [];
    pushedTo = [];
    fanout = {
      log: () => {},
      insert: (input) => {
        if (failing.includes(input.userId)) throw new Error('disk I/O error');
        return insertNotification(input);
      },
      getAllTokens: () =>
        ['owner', 'admin'].map(
          (id) => ({ token: id, user_id: id, enabled_events: null }) as DeviceTokenRowWithPrefs,
        ),
      fetchFn: (async (_url: string, init?: RequestInit) => {
        const sent = JSON.parse(String(init?.body)) as Array<{ to: string }>;
        pushedTo.push(...sent.map((m) => m.to));
        return new Response(JSON.stringify({ data: sent.map(() => ({ status: 'ok' })) }));
      }) as typeof fetch,
    };
    stuckQa(org, 'e1', 4);
    clock += 15 * MIN;
  });

  it('is tried again when it reached nobody', async () => {
    failing = ['owner', 'admin'];
    await check();
    expect(alert().notified_at).toBeNull();
    expect(announced()).toEqual([]);

    failing = [];
    await nextCheck();
    expect(alert().notified_at).toBe(clock);
    await nextCheck();
    expect(announced()).toEqual(['owner', 'admin']);
  });

  it.each([
    ['owner', 'admin', /^Cleanup failed/],
    ['admin', 'owner', /^Shop, aaaaaaa\. .*docker is down$/],
  ])('is tried again for %s only, across restarts', async (missing, reached, text) => {
    for (const id of ['owner', 'admin']) prefs(id, { in_app: true, desktop: true, push: true });
    failing = [missing];
    await check();
    await nextCheck();
    await nextCheck();
    expect(alert().notified_at).toBeNull();
    expect(announced()).toEqual([reached]);
    expect(pushedTo).toEqual([reached]);
    const before = inbox(reached);
    expect(before.map((n) => n.body)).toEqual([expect.stringMatching(text)]);

    failing = [];
    await nextCheck();
    await nextCheck();
    expect(alert().notified_at).not.toBeNull();
    expect(announced()).toEqual([reached, missing]);
    expect(pushedTo).toEqual([reached, missing]);
    expect(inbox(reached)).toEqual(before);
    expect(inbox(missing)).toHaveLength(1);
    // The retry withholds the project from an admin who cannot see it, too.
    expect(inbox('admin')[0]!.body).not.toMatch(/Shop|docker is down/);
  });

  it('does not wait for an admin who turned it off', async () => {
    prefs('admin', { in_app: false, desktop: false, push: false });
    await check();
    expect(alert().notified_at).toBe(clock);
    expect(inbox('admin')).toEqual([]);
  });

  it('does not repeat it to an admin who gets it without an inbox row', async () => {
    prefs('admin', { in_app: false, desktop: true, push: true });
    failing = ['owner'];
    await check();
    await nextCheck();
    failing = [];
    await nextCheck();
    expect(announced()).toEqual(['admin', 'owner']);
    expect(pushedTo).toEqual(['admin']);
  });

  it('sends nothing while it cannot be remembered who was told', async () => {
    prefs('admin', { in_app: false, desktop: true, push: true });
    failing = ['owner'];
    await check();
    getOrgsDb().exec(
      `UPDATE environment_cleanup_alerts SET settled_users = NULL;
       CREATE TRIGGER full BEFORE UPDATE ON environment_cleanup_alerts
       BEGIN SELECT RAISE(ABORT, 'disk is full'); END`,
    );
    pushedTo = [];
    // `log` throws in these tests; the check reports the failure and goes on.
    await expect(nextCheck()).rejects.toThrow('disk is full');
    expect(pushedTo).toEqual([]);
  });

  it('is not tried again once the cleanup is confirmed', async () => {
    failing = ['admin'];
    await check();
    createQaEnvironmentStore(org.db).cleanupDone('e1', clock);
    failing = [];
    await nextCheck();
    await nextCheck();
    expect(inbox('admin')).toEqual([]);
    expect(inbox('owner')).toEqual([
      expect.objectContaining({ title: 'Environment cleanup finished' }),
    ]);
    expect(inbox('owner')[0]!.readAt).not.toBeNull();
  });

  it('keeps warnings of a database from before deliveries were tracked', async () => {
    await check();
    getOrgsDb().exec('ALTER TABLE environment_cleanup_alerts DROP COLUMN settled_users');
    setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
    initOrgsDb();
    await nextCheck();
    expect(announced()).toEqual(['owner', 'admin']);
    expect(alert()).toHaveProperty('settled_users');
  });
});
