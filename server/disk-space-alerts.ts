/**
 * Tells admins that a disk of the Hub is running full: once at a warning level and
 * once at a critical one.
 *
 * Checked every minute against `disk_space_alerts`, so a restart repeats nothing. An
 * alert ends only once there is clearly more space than the level it began at;
 * a disk hovering around a level is one notification. When it ends the notification
 * is rewritten and marked read, and the disk filling up again is a new one. A disk
 * that is critical right away gets that notification only; the warning follows if it
 * recovers just part of the way.
 *
 * The disks belong to the whole Hub, so the admins of every organization are told.
 * The text names folders by what they are for, never a project or a session.
 *
 * Nothing here deletes anything. Most of what fills a disk is not the Hub's.
 */
import { DISK_SPACE_EVENT } from './disk-space-event.js';
import {
  hubDisks,
  readDiskSpace,
  sizeText,
  type DiskSpace,
  type HubDisk,
  type ReadDiskSpace,
} from './disk-space.js';
import type { FolderSize } from './disk-usage.js';
import { listMembersForOrg } from './memberships-store.js';
import { listUserIdsBySourceKey, settleNotificationsBySourceKey } from './notifications-store.js';
import { getAllOrgs, getOrgsDb } from './orgs.js';
import { hasAtLeastRole } from './roles.js';
import type { BroadcastFn } from './types.js';

/** Runs every minute. */
export const DISK_SPACE_CRON = '* * * * *';

export type DiskLevel = 'warning' | 'critical';

const GB = 1024 ** 3;
/** The smaller of a share of the disk and a fixed size: 15% of a large disk is plenty. */
const LEVELS: Record<DiskLevel, { share: number; atMost: number }> = {
  warning: { share: 0.15, atMost: 30 * GB },
  critical: { share: 0.05, atMost: 10 * GB },
};
/** How much more than the level has to be free before an alert ends. */
const CLEAR_FACTOR = 1.25;
const FOLDERS_NAMED = 3;

export const diskLevelBytes = (level: DiskLevel, totalBytes: number): number =>
  Math.min(totalBytes * LEVELS[level].share, LEVELS[level].atMost);

export interface DiskSpaceAlertDeps {
  dataDir: string;
  /** Sizes of the folders the Hub knows on the disk of `diskPath`, largest first. */
  largestFolders: (diskPath: string) => Promise<FolderSize[]>;
  /** The notification fan-out. Resolves to the users who need no other try. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  countUnread: (userId: string) => number;
  broadcast: BroadcastFn;
  disks?: () => Promise<HubDisk[]>;
  readSpace?: ReadDiskSpace;
  now?: () => number;
  log?: (msg: string) => void;
}

interface AlertRow {
  disk: string;
  level: DiskLevel;
  source_key: string;
  title: string;
  body: string;
  notified_at: number | null;
  settled_users: string;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function describe(
  disk: HubDisk,
  level: DiskLevel,
  space: DiskSpace,
  folders: readonly FolderSize[],
): { title: string; body: string } {
  const free = sizeText(space.freeBytes);
  const largest = folders
    .filter((f) => f.bytes > 0)
    .slice(0, FOLDERS_NAMED)
    .map((f) => `${f.label} (${f.path}): ${f.complete ? '' : 'about '}${sizeText(f.bytes)}`);
  const known = folders.reduce((sum, f) => sum + f.bytes, 0);
  const elsewhere = known < (space.totalBytes - space.freeBytes) / 2;
  return {
    title:
      level === 'critical'
        ? `The Hub's ${disk.name} is almost full: ${free} free`
        : `The Hub's ${disk.name} is filling up: ${free} free`,
    body: [
      `${free} of ${sizeText(space.totalBytes)} is free on the disk of ${disk.path}.`,
      largest.length ? `Largest folders Agent Hub knows: ${largest.join('; ')}.` : '',
      elsewhere
        ? 'Most of the used space was not found in those folders. It can be Docker images and volumes.'
        : '',
      level === 'critical'
        ? 'When it is full, Finalize waits and saving can fail. Free up space now.'
        : 'Free up space before it runs out.',
      'Agent Hub does not delete files it did not create.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export function createDiskSpaceAlerts(deps: DiskSpaceAlertDeps): { check: () => Promise<void> } {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(`[disk-space] ${m}`));
  const readSpace = deps.readSpace ?? readDiskSpace;
  const disks = deps.disks ?? (() => hubDisks(deps.dataDir));

  async function deliver(alert: AlertRow): Promise<void> {
    const db = getOrgsDb();
    const settled = new Set([
      ...(JSON.parse(alert.settled_users) as string[]),
      // Also who got it before the Hub stopped without noting it here.
      ...listUserIdsBySourceKey(alert.source_key),
    ]);
    const save = () =>
      db
        .prepare('UPDATE disk_space_alerts SET settled_users = ? WHERE source_key = ?')
        .run(JSON.stringify([...settled]), alert.source_key);
    // Throws when the database takes no writes. Sending then would repeat a push on
    // every check, as nothing could remember it.
    save();
    const admins = new Set<string>();
    for (const { id: orgId } of getAllOrgs()) {
      const ids = listMembersForOrg(orgId)
        .filter((m) => hasAtLeastRole(m.role, 'Admin'))
        .map((m) => m.userId);
      for (const id of ids) admins.add(id);
      const adminUserIds = ids.filter((id) => !settled.has(id));
      if (adminUserIds.length === 0) continue;
      const sent = await deps.notify({
        type: DISK_SPACE_EVENT,
        orgId,
        sourceKey: alert.source_key,
        title: alert.title,
        body: alert.body,
        adminUserIds,
      });
      for (const id of sent.settled) settled.add(id);
      save();
    }
    // The next check tries whoever is missing, or an admin once there is one.
    if (!admins.size || ![...admins].every((id) => settled.has(id))) return;
    db.prepare('UPDATE disk_space_alerts SET notified_at = ? WHERE source_key = ?').run(
      now(),
      alert.source_key,
    );
  }

  function resolve(alert: AlertRow, disk: HubDisk | undefined, space: DiskSpace | null): void {
    const at = new Date(now());
    getOrgsDb()
      .prepare('UPDATE disk_space_alerts SET resolved_at = ? WHERE source_key = ?')
      .run(at.getTime(), alert.source_key);
    const text = {
      title: `The Hub's ${disk?.name ?? 'disk'} has space again`,
      body: space
        ? `${sizeText(space.freeBytes)} of ${sizeText(space.totalBytes)} is free now.`
        : 'It is no longer watched on its own.',
    };
    settleNotificationsBySourceKey(deps, alert.source_key, text, at);
  }

  const readOpen = () =>
    getOrgsDb()
      .prepare('SELECT * FROM disk_space_alerts WHERE resolved_at IS NULL')
      .all() as AlertRow[];

  async function checkDisk(disk: HubDisk, space: DiskSpace, open: AlertRow[]): Promise<void> {
    const find = (level: DiskLevel) => open.find((a) => a.disk === disk.key && a.level === level);
    const low = (level: DiskLevel) =>
      space.freeBytes < diskLevelBytes(level, space.totalBytes) * (find(level) ? CLEAR_FACTOR : 1);
    for (const level of ['critical', 'warning'] as const) {
      const alert = find(level);
      if (alert && !low(level)) resolve(alert, disk, space);
    }
    const level = low('critical') ? 'critical' : low('warning') ? 'warning' : null;
    if (!level || find(level)) return;
    const { title, body } = describe(disk, level, space, await deps.largestFolders(disk.path));
    const at = now();
    getOrgsDb()
      .prepare(
        `INSERT OR REPLACE INTO disk_space_alerts (disk, level, source_key, title, body, raised_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(disk.key, level, `disk_space:${disk.key}:${level}:${at}`, title, body, at);
  }

  async function checkOnce(): Promise<void> {
    const watched = await disks();
    const open = readOpen();
    for (const alert of open) {
      if (!watched.some((d) => d.key === alert.disk)) resolve(alert, undefined, null);
    }
    for (const disk of watched) {
      try {
        const space = await readSpace(disk.path);
        // Unreadable says nothing about the space, so its alerts stay as they are.
        if (space) await checkDisk(disk, space, open);
      } catch (err) {
        log(`could not check the ${disk.name}: ${message(err)}`);
      }
    }
    for (const alert of readOpen()) {
      if (alert.notified_at !== null) continue;
      try {
        await deliver(alert);
      } catch (err) {
        log(`could not notify about ${alert.source_key} ("${alert.title}"): ${message(err)}`);
      }
    }
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a check that is still going. Never throws. */
    check() {
      running ??= checkOnce()
        .catch((err: unknown) => log(`check failed: ${message(err)}`))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}
