/**
 * What a full disk of the Hub leaves behind: a session whose Finalize run waited for
 * space until its limit, and the notification admins get. Nobody can fill the disk to
 * try it, so the wait and the alerts run here with a made-up disk.
 */
import { getDb, getStmts } from '../db.js';
import { createDiskSpaceAlerts } from '../disk-space-alerts.js';
import type { DiskSpace, HubDisk } from '../disk-space.js';
import { waitForDiskSpace } from '../finalize/disk-wait.js';
import {
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
} from '../finalize/timeline-message.js';
import { handleBroadcastForNotifications } from '../notification-fanout.js';
import { countUnreadNotifications } from '../notifications-store.js';
import { getOrgsDb } from '../orgs.js';
import type { SessionRow } from '../types.js';
import { DISK_FULL_SESSION_NAME, DISK_WAIT_SESSION_NAME } from './fixture.js';
import { fixtureAgentId } from './seed.js';

const HEAD_SHA = 'd4e5'.repeat(10);
const GB = 1024 ** 3;
const SYSTEM_DISK: HubDisk = { key: 'system', name: 'system disk', path: '/tmp' };
const DATA_DISK: HubDisk = { key: 'data', name: 'data disk', path: '/data' };
const disks = async () => [SYSTEM_DISK];
const FULL: DiskSpace = { totalBytes: 150 * GB, freeBytes: 0.035 * GB };
const readSpace = async () => FULL;

/** One check of the alerts, with `space` by path as what the disks have. */
function checkAlerts(watched: HubDisk[], space: Record<string, DiskSpace>): Promise<void> {
  const broadcast = () => {};
  return createDiskSpaceAlerts({
    dataDir: DATA_DISK.path,
    disks: async () => watched,
    readSpace: async (path) => space[path] ?? null,
    largestFolders: async (path) =>
      path === SYSTEM_DISK.path
        ? [{ label: 'shared temp files', path, bytes: 111 * GB, complete: false }]
        : [
            {
              label: 'session worktrees',
              path: '/data/workspaces',
              bytes: 610 * GB,
              complete: false,
            },
          ],
    notify: (event) => handleBroadcastForNotifications(event, { broadcast }),
    countUnread: countUnreadNotifications,
    broadcast,
  }).check();
}

/**
 * The alerts of every admin account, so this runs after those are made: the full
 * system disk for the ones who were not there yet, and for all of them a data disk
 * that was filling up and has space again. A restart adds nothing.
 */
export async function seedFixtureDiskAlerts(): Promise<void> {
  const db = getOrgsDb();
  // Told again are only the admins who do not have it.
  db.prepare("UPDATE disk_space_alerts SET notified_at = NULL WHERE disk = 'system'").run();
  const both = [SYSTEM_DISK, DATA_DISK];
  const known = db.prepare("SELECT 1 FROM disk_space_alerts WHERE disk = 'data'").get();
  if (!known) {
    const low = { totalBytes: 1000 * GB, freeBytes: 21 * GB };
    await checkAlerts(both, { [SYSTEM_DISK.path]: FULL, [DATA_DISK.path]: low });
  }
  const recovered = { totalBytes: 1000 * GB, freeBytes: 420 * GB };
  await checkAlerts(both, { [SYSTEM_DISK.path]: FULL, [DATA_DISK.path]: recovered });
}

/**
 * A run that is waiting for space now. Safe on every boot, and needed on each: the
 * boot sweep ends active runs. The wait is a run's own, and never looks again.
 */
export async function seedFixtureDiskWait(projectId: string): Promise<void> {
  const db = getDb();
  const stmts = getStmts();
  const broadcast = () => {};
  const session = db
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), DISK_WAIT_SESSION_NAME) as SessionRow | undefined;
  if (!session) throw new Error(`Preview fixture: no session "${DISK_WAIT_SESSION_NAME}"`);
  const sessionId = session.id;
  const runId = `preview-fixture-${projectId}-disk-wait`;
  db.prepare('DELETE FROM finalize_runs WHERE id = ?').run(runId);
  db.prepare("DELETE FROM messages WHERE session_id = ? AND role = 'system'").run(sessionId);
  stmts.insertFinalizeRun.run(
    runId,
    // No card, as in landing-runs.ts: the Hub re-runs only runs that have one.
    '',
    sessionId,
    projectId,
    `fixture/${runId}`,
    HEAD_SHA,
    runId,
    // Where a run is when it starts to wait: approved, and its checks not started.
    'reviewing',
    'review',
    'agent_block',
    null,
    session.owner_user_id ?? 'preview-fixture',
    'Agent Hub Dev',
    'dev@agent-hub.invalid',
    null,
    Date.now(),
    'full',
  );
  stmts.updateFinalizeRunLoopRound.run(1, runId);
  stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
  writeFinalizeRunStartedTimeline(
    { stmts, broadcast },
    { sessionId, runId, triggerSource: 'agent_block', headSha: HEAD_SHA },
  );
  await new Promise<void>((held, failed) => {
    waitForDiskSpace(
      {
        ...{ stmts, broadcast, disks, readSpace },
        bundleBytes: async () => 0.3 * GB,
        sleep: () => {
          held();
          return new Promise(() => {});
        },
      },
      { runId, sessionId, worktreePath: '/nonexistent' },
    ).catch(failed);
  });
}

/** Written once. Returns false when it is there already. */
export async function seedFixtureDiskFull(projectId: string): Promise<boolean> {
  const stmts = getStmts();
  const broadcast = () => {};
  // The table remembers who was told, so a restart adds nothing.
  await checkAlerts([SYSTEM_DISK], { [SYSTEM_DISK.path]: FULL });

  const runId = `preview-fixture-${projectId}-disk-full`;
  if (stmts.getFinalizeRun.get(runId)) return false;
  const session = getDb()
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), DISK_FULL_SESSION_NAME) as SessionRow | undefined;
  if (!session) throw new Error(`Preview fixture: no session "${DISK_FULL_SESSION_NAME}"`);
  const sessionId = session.id;
  stmts.insertFinalizeRun.run(
    runId,
    // No card, as in landing-runs.ts: the Hub re-runs only runs that have one.
    '',
    sessionId,
    projectId,
    `fixture/${runId}`,
    HEAD_SHA,
    runId,
    'reviewing',
    'review',
    'agent_block',
    null,
    session.owner_user_id ?? 'preview-fixture',
    'Agent Hub Dev',
    'dev@agent-hub.invalid',
    null,
    Date.now(),
    'full',
  );
  const timeline = { stmts, broadcast };
  writeFinalizeRunStartedTimeline(timeline, {
    sessionId,
    runId,
    triggerSource: 'agent_block',
    headSha: HEAD_SHA,
  });
  let clock = Date.now();
  await waitForDiskSpace(
    {
      stmts,
      broadcast,
      disks,
      readSpace,
      bundleBytes: async () => 0.3 * GB,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    },
    { runId, sessionId, worktreePath: '/nonexistent' },
  );
  stmts.failFinalizeRun.run('infra_error', 'disk_full_timeout', runId);
  writeFinalizeRunTerminalTimeline(timeline, {
    sessionId,
    runId,
    status: 'infra_error',
    failureReason: 'disk_full_timeout',
    round: 1,
  });
  return true;
}
