/**
 * Frees the named volumes of stopped previews whose session is still open.
 *
 * Stopping a preview keeps its volumes so a restart can reuse them, and
 * `compose-stack-reaper.ts` removes them only once the session is archived.
 * Sessions often stay open long after their preview was last used, and each
 * volume can be a full database copy, so on a shared host they fill the disk.
 *
 * A volume goes when its preview has been stopped for a while and either the
 * session is merged, the session is idle, or the Docker disk is nearly full
 * (least recently used session first, until usage is back down). The cost of a
 * wrong guess is one slower preview start: the project's build recreates it.
 */

import { existsSync } from 'fs';
import { statfs } from 'fs/promises';
import type { Database } from 'better-sqlite3';
import type { DockerRunFn } from './docker-run.js';
import {
  COMPOSE_PROJECT_LABEL,
  hubComposeProjectSessionPrefix,
  jsonRowFormat,
  parseLabelRows,
} from './compose-stack-reaper.js';

const MINUTE_MS = 60_000;

/** How long a merged or idle session's preview must have been stopped. */
export const STOPPED_GRACE_MS = 60 * MINUTE_MS;
/** Shorter wait under disk pressure; still outlasts a stop-then-start restart. */
export const PRESSURE_STOPPED_GRACE_MS = 10 * MINUTE_MS;
export const SESSION_IDLE_MS = 3 * 24 * 60 * MINUTE_MS;
export const DISK_HIGH_PERCENT = 85;
export const DISK_TARGET_PERCENT = 75;

export interface PreviewSessionUsage {
  /** A preview is starting or running, possibly with no container yet. */
  previewActive: boolean;
  merged: boolean;
  lastActiveMs: number;
}

export interface UnusedVolumeReaperDeps {
  run: DockerRunFn;
  /** Null when no open session matches: the orphan sweep owns that stack. */
  getUsage: (sessionPrefix: string) => PreviewSessionUsage | null;
  /**
   * Preview starts so far for a compose project. Sweeps are a minute apart, so
   * a preview can start and stop unseen; a changed count restarts the wait.
   */
  getStartCount: (composeProject: string) => number;
  /** Used percent of the disk Docker writes to, or null when unknown. */
  diskUsedPercent: () => Promise<number | null>;
  now?: () => number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

interface StoppedStack {
  project: string;
  prefix: string;
  volumes: string[];
  stoppedMs: number;
  startCount: number;
  usage: PreviewSessionUsage;
}

/**
 * Returns the sweep function. It remembers when each stack was first seen
 * stopped, so a Hub restart restarts the wait rather than cutting it short.
 */
export function createUnusedVolumeReaper(deps: UnusedVolumeReaperDeps): () => Promise<string[]> {
  const { run, getUsage, getStartCount, diskUsedPercent } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const stoppedSince = new Map<string, { at: number; startCount: number }>();

  const removeVolumes = async (stack: StoppedStack, reason: string): Promise<string[]> => {
    const removed: string[] = [];
    for (const name of stack.volumes) {
      const containers = await run([
        'docker',
        'ps',
        '-aq',
        '--filter',
        `label=${COMPOSE_PROJECT_LABEL}=${stack.project}`,
      ]);
      // The preview may have started, or started and stopped, since the listing.
      // Read its state last, with no await before the removal is issued.
      if (!containers.ok || containers.stdout.trim()) break;
      const usage = getUsage(stack.prefix);
      if (!usage || usage.previewActive) break;
      if (getStartCount(stack.project) !== stack.startCount) break;
      // No `-f`: Docker refuses a volume that any container still uses.
      const rm = await run(['docker', 'volume', 'rm', name]);
      if (rm.ok) removed.push(name);
      else warn(`[preview-volume-reaper] rm volume ${name} failed: ${rm.stderr.trim()}`);
    }
    if (removed.length > 0) {
      log(`[preview-volume-reaper] removed ${removed.join(', ')} (${reason})`);
    }
    return removed;
  };

  return async () => {
    const filter = `label=${COMPOSE_PROJECT_LABEL}`;
    const list = (args: string[], idField: '.ID' | '.Name') =>
      run([
        'docker',
        ...args,
        '--filter',
        filter,
        '--format',
        jsonRowFormat(idField, COMPOSE_PROJECT_LABEL),
      ]);
    const volumeList = await list(['volume', 'ls'], '.Name');
    const containerList = await list(['ps', '-a'], '.ID');
    if (!volumeList.ok || !containerList.ok) {
      const failed = volumeList.ok ? containerList : volumeList;
      warn(`[preview-volume-reaper] docker list failed: ${failed.stderr.trim()}`);
      return [];
    }

    const withContainers = new Set(parseLabelRows(containerList.stdout).map((row) => row.label));
    const volumesByProject = new Map<string, string[]>();
    for (const { id, label } of parseLabelRows(volumeList.stdout)) {
      volumesByProject.set(label, [...(volumesByProject.get(label) ?? []), id]);
    }

    const at = now();
    const stopped: StoppedStack[] = [];
    for (const [project, volumes] of volumesByProject) {
      const prefix = hubComposeProjectSessionPrefix(project);
      if (prefix === null || withContainers.has(project)) continue;
      const usage = getUsage(prefix);
      if (!usage || usage.previewActive) continue;
      const startCount = getStartCount(project);
      const seen = stoppedSince.get(project);
      const stoppedMs = seen?.startCount === startCount ? at - seen.at : 0;
      stopped.push({ project, prefix, volumes, stoppedMs, startCount, usage });
    }
    // Rebuilt every sweep, so a preview that ran in between starts over.
    stoppedSince.clear();
    for (const { project, stoppedMs, startCount } of stopped) {
      stoppedSince.set(project, { at: at - stoppedMs, startCount });
    }

    const removed: string[] = [];
    const remaining: StoppedStack[] = [];
    for (const stack of stopped) {
      const idle = at - stack.usage.lastActiveMs >= SESSION_IDLE_MS;
      if (stack.stoppedMs >= STOPPED_GRACE_MS && (stack.usage.merged || idle)) {
        const reason = stack.usage.merged ? 'session merged' : 'session idle';
        removed.push(...(await removeVolumes(stack, reason)));
      } else {
        remaining.push(stack);
      }
    }

    const evictable = remaining
      .filter((stack) => stack.stoppedMs >= PRESSURE_STOPPED_GRACE_MS)
      .sort((a, b) => a.usage.lastActiveMs - b.usage.lastActiveMs);
    if (evictable.length === 0) return removed;
    let used = await diskUsedPercent();
    if (used === null || used < DISK_HIGH_PERCENT) return removed;
    for (const stack of evictable) {
      if (used === null || used <= DISK_TARGET_PERCENT) break;
      removed.push(...(await removeVolumes(stack, 'disk nearly full')));
      used = await diskUsedPercent();
    }
    return removed;
  };
}

/**
 * `getUsage` backed by the database. When several open sessions share the
 * 8-hex prefix, every one of them has to be done with the volumes.
 */
export function makePreviewSessionUsageLookup(
  db: Database,
): (sessionPrefix: string) => PreviewSessionUsage | null {
  const stmt = db.prepare(
    `SELECT COUNT(*) AS sessions,
            MIN(COALESCE(s.state, '') = 'merged') AS merged,
            MAX(CAST(strftime('%s', s.updated_at) AS INTEGER)) AS last_active_s,
            MAX(EXISTS (SELECT 1 FROM worktree_preview_groups g
                         WHERE g.session_id = s.id
                           AND g.status IN ('starting', 'ready'))) AS preview_active
       FROM sessions s
      WHERE s.id LIKE ? AND s.deleted_at IS NULL`,
  );
  return (sessionPrefix) => {
    // Callers pass only 8 hex characters, so no LIKE wildcard can reach this.
    const row = stmt.get(`${sessionPrefix}%`) as {
      sessions: number;
      merged: number | null;
      last_active_s: number | null;
      preview_active: number | null;
    };
    if (row.sessions === 0 || row.last_active_s === null) return null;
    return {
      previewActive: row.preview_active === 1,
      merged: row.merged === 1,
      lastActiveMs: row.last_active_s * 1000,
    };
  };
}

/**
 * Used percent of the disk holding Docker's data, computed the way `df` does.
 * Inside the Hub container Docker's directory is not mounted, but `/` is an
 * overlay on the same disk. Linux only: elsewhere Docker runs in a VM and the
 * host's disk says nothing about it.
 */
export async function readDockerDiskUsedPercent(run: DockerRunFn): Promise<number | null> {
  if (process.platform !== 'linux') return null;
  const info = await run(['docker', 'info', '--format', '{{.DockerRootDir}}']);
  if (!info.ok) return null;
  const root = info.stdout.trim();
  try {
    const stats = await statfs(root && existsSync(root) ? root : '/');
    const used = stats.blocks - stats.bfree;
    const total = used + stats.bavail;
    return total > 0 ? (used / total) * 100 : null;
  } catch {
    return null;
  }
}
