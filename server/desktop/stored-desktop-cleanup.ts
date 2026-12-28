/**
 * Deletes what agent desktops left behind: containers, home volumes and home
 * snapshots. A home holds a browser profile with its logins, so a desktop
 * recorded in `desktop_containers` is not just forgotten.
 *
 * A record is removed only once everything it points at is gone, so a failure
 * (Docker down, bucket unreachable) is retried on the next pass. A desktop job
 * still held by a runner is cancelled; the runner then removes its container
 * and volume because finalize/runner-routes.ts refuses its upload.
 */
import { execFile } from 'child_process';
import { rm } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { getOrgsDb } from '../orgs.js';
import { cancelRunnerJob } from '../finalize/runner-queue.js';
import { isNoSuchContainerError } from '../finalize/runner-agent-environment.js';
import type { DesktopHomeStore } from './desktop-home-store.js';

interface DesktopRow {
  id: string;
  placement: string;
  runner_ref: string | null;
  home_placements: string;
}

export interface StoredDesktopCleanupDeps {
  homeStore: () => Promise<DesktopHomeStore>;
  dataDir: string;
  docker?: (args: string[]) => Promise<unknown>;
  cancelJob?: (jobId: string) => void;
  removeDir?: (dir: string) => Promise<void>;
}

const execFileAsync = promisify(execFile);

function isMissing(err: unknown): boolean {
  return (
    isNoSuchContainerError(err) ||
    /no such volume/i.test(String((err as { stderr?: unknown })?.stderr ?? ''))
  );
}

/** One pass. Returns how many records are left for the next one. */
export async function cleanUpStoredDesktops(deps: StoredDesktopCleanupDeps): Promise<number> {
  const db = getOrgsDb();
  const desktops = db
    .prepare('SELECT id, placement, runner_ref, home_placements FROM desktop_containers')
    .all() as DesktopRow[];
  const objects = db.prepare('SELECT key FROM desktop_home_objects').all() as { key: string }[];

  const docker = deps.docker ?? ((args: string[]) => execFileAsync('docker', args));
  const cancelJob =
    deps.cancelJob ??
    ((jobId: string) =>
      void cancelRunnerJob({ jobId, detail: 'desktop removed', now: Date.now() }));
  const removeIfPresent = async (args: string[]) => {
    try {
      await docker(args);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  };

  let left = 0;
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      left++;
      console.warn(`[desktop] ${what} not deleted yet: ${(err as Error).message}`);
    }
  };

  for (const d of desktops) {
    await attempt(`stored desktop ${d.id}`, async () => {
      const placements = new Set([d.placement, ...d.home_placements.split(',')]);
      if (placements.has('runner-fleet')) {
        if (d.placement === 'runner-fleet' && d.runner_ref) cancelJob(d.runner_ref);
        await (await deps.homeStore()).deletePrefix(`${d.id}/`);
      }
      if (placements.has('hub-docker')) {
        await removeIfPresent(['rm', '-f', `agent-hub-desktop-${d.id}`]);
        await removeIfPresent(['volume', 'rm', '-f', `agent-hub-desktop-home-${d.id}`]);
      }
      db.prepare('DELETE FROM desktop_containers WHERE id = ?').run(d.id);
    });
  }
  for (const { key } of objects) {
    await attempt(`desktop home ${key}`, async () => {
      await (await deps.homeStore()).delete(key);
      db.prepare('DELETE FROM desktop_home_objects WHERE key = ?').run(key);
    });
  }
  // Not tied to any record: a transfer folder can outlive the rows, and its
  // archives hold the same logins, so every pass removes it.
  const removeDir = deps.removeDir ?? ((dir: string) => rm(dir, { recursive: true, force: true }));
  await attempt('desktop home transfer files', () =>
    removeDir(path.join(deps.dataDir, 'desktop-home-spool')),
  );
  return left;
}

/** Run a pass now, then every `everyMs` until nothing is left. */
export function startStoredDesktopCleanup(
  deps: StoredDesktopCleanupDeps,
  everyMs = 15 * 60_000,
): void {
  const pass = () =>
    cleanUpStoredDesktops(deps)
      .catch((err: Error) => {
        console.warn(`[desktop] cleanup failed: ${err.message}`);
        return 1;
      })
      .then((left) => {
        if (left > 0) setTimeout(() => void pass(), everyMs).unref?.();
      });
  void pass();
}
