/** On a real orgs.db with the real fan-out and inbox; only the disks and the clock are fake. */
import './test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDiskSpaceAlerts, diskLevelBytes } from './disk-space-alerts.js';
import type { DiskSpace, HubDisk } from './disk-space.js';
import { createMembership } from './memberships-store.js';
import { handleBroadcastForNotifications, type FanoutDeps } from './notification-fanout.js';
import {
  countUnreadNotifications,
  listNotifications,
  markNotificationRead,
} from './notifications-store.js';
import { createOrg, getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from './orgs.js';
import type { Role } from './roles.js';

const GB = 1024 ** 3;
const SYSTEM: HubDisk = { key: 'system', name: 'system disk', path: '/tmp' };
const DATA: HubDisk = { key: 'data', name: 'data disk', path: '/data' };
let dir: string;
let clock: number;
let space: Record<string, DiskSpace | null>;
let fanout: FanoutDeps;
const broadcast = vi.fn();
const largestFolders = vi.fn();

function user(id: string, orgId: string, role: Role) {
  getOrgsDb()
    .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
    .run(id, id, 'x');
  createMembership(id, orgId, role);
}

/** A new Hub process each time, so nothing is remembered in memory. */
async function check(freeGb?: number): Promise<void> {
  clock += 60_000;
  if (freeGb !== undefined) space['/tmp'] = { totalBytes: 150 * GB, freeBytes: freeGb * GB };
  await createDiskSpaceAlerts({
    dataDir: '/data',
    disks: async () => [SYSTEM, DATA],
    readSpace: async (p) => space[p] ?? null,
    largestFolders,
    notify: (event) =>
      handleBroadcastForNotifications(event, { broadcast, getAllTokens: () => [], ...fanout }),
    countUnread: countUnreadNotifications,
    broadcast,
    now: () => clock,
    log: (m) => {
      throw new Error(m);
    },
  }).check();
}
const inbox = (id: string) => listNotifications(id).items;
const unread = (id: string) => inbox(id).filter((n) => !n.readAt);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'disk-alerts-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  clock = Date.now();
  fanout = {};
  broadcast.mockReset();
  largestFolders.mockReset().mockResolvedValue([
    { label: 'shared temp files', path: '/tmp', bytes: 111 * GB, complete: false },
    { label: 'uploads', path: '/up', bytes: 2 * GB, complete: true },
  ]);
  space = { '/data': { totalBytes: 1000 * GB, freeBytes: 500 * GB } };
  user('admin', getActiveOrgId(), 'Admin');
  user('member', getActiveOrgId(), 'User');
  user('other-admin', createOrg({ name: 'Second' })!.id, 'Admin');
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('disk space alerts', () => {
  it('uses a share of a small disk and a fixed size on a large one', () => {
    expect(diskLevelBytes('warning', 100 * GB)).toBe(15 * GB);
    expect(diskLevelBytes('warning', 1000 * GB)).toBe(30 * GB);
    expect(diskLevelBytes('critical', 1000 * GB)).toBe(10 * GB);
  });

  it('says nothing and measures nothing while there is space', async () => {
    await check(60);
    expect(inbox('admin')).toHaveLength(0);
    expect(largestFolders).not.toHaveBeenCalled();
  });

  it('warns once, then once more when critical, naming disk, space and folders', async () => {
    await check(20);
    await check(19);
    expect(inbox('admin')).toHaveLength(1);
    expect(inbox('admin')[0]!.title).toBe("The Hub's system disk is filling up: 20.0 GB free");
    expect(inbox('admin')[0]!.body).toContain('shared temp files (/tmp): about 111.0 GB');
    expect(inbox('admin')[0]!.body).toContain('uploads (/up): 2.0 GB');

    await check(1);
    await check(0.03);
    expect(
      inbox('admin')
        .map((n) => n.title)
        .sort(),
    ).toEqual([
      "The Hub's system disk is almost full: 1.0 GB free",
      "The Hub's system disk is filling up: 20.0 GB free",
    ]);
    expect(largestFolders).toHaveBeenCalledTimes(2);
    expect(inbox('other-admin')).toHaveLength(2);
    expect(inbox('member')).toHaveLength(0);
  });

  it('clears after recovery, not on the edge of a level, and warns anew later', async () => {
    await check(22); // level 22.5
    await check(23);
    await check(22);
    expect(unread('admin')).toHaveLength(1);
    expect(inbox('admin')).toHaveLength(1);

    markNotificationRead('other-admin', inbox('other-admin')[0]!.id);
    await check(90);
    expect(unread('admin')).toHaveLength(0);
    expect(inbox('admin')[0]!.title).toBe("The Hub's system disk has space again");
    // An open inbox gets the text too, also of an admin who had read the alert.
    for (const id of ['admin', 'other-admin']) {
      expect(broadcast).toHaveBeenCalledWith({
        type: 'notification_read',
        ownerUserId: id,
        ids: [inbox(id)[0]!.id],
        readAt: inbox(id)[0]!.readAt,
        text: { title: inbox(id)[0]!.title, body: inbox(id)[0]!.body },
        unreadCount: 0,
      });
    }

    await check(20);
    expect(unread('admin')).toHaveLength(1);
    expect(inbox('admin')).toHaveLength(2);
  });

  it('follows a sudden critical with a warning when it recovers part of the way', async () => {
    await check(0.1);
    expect(inbox('admin')).toHaveLength(1);
    await check(15);
    expect(unread('admin').map((n) => n.title)).toEqual([
      "The Hub's system disk is filling up: 15.0 GB free",
    ]);
  });

  it('keeps an alert while the disk cannot be read', async () => {
    await check(20);
    space['/tmp'] = null;
    await check();
    expect(unread('admin')).toHaveLength(1);
  });

  it('tells only the admin who was missed, with the first text', async () => {
    fanout = {
      getPrefs: (id) => {
        if (id === 'admin') throw new Error('busy');
        return { in_app: true, push: false, desktop: false, isDefault: false };
      },
      log: () => {},
    } as FanoutDeps;
    await check(20);
    expect([inbox('admin').length, inbox('other-admin').length]).toEqual([0, 1]);
    fanout = {};
    await check(18);
    expect([inbox('admin').length, inbox('other-admin').length]).toEqual([1, 1]);
    expect(inbox('admin')[0]!.title).toContain('20.0 GB free');
  });
});
