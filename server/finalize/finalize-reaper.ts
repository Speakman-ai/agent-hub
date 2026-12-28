/**
 * Periodic safety-net cleanup for Finalize DinD runners.
 *
 * Per-job teardown (`stopJobContainer`) already `docker rm -f -v`s the runner
 * and removes its named graph volume. But when a run is HARD-killed — OOM,
 * ENOSPC, or the Hub process dies — that teardown never runs, leaking the
 * privileged runner container plus its multi-GB `<container>-graph` volume.
 * On a long-lived host those accumulate until the disk fills (the failure mode
 * that motivated this module).
 *
 * This reaper mirrors `preview-reaper`: a once-a-minute tick that
 *   1. removes finalize runner containers whose run is over and past a short
 *      grace window, and
 *   2. sweeps `finalize-*-graph` volumes of such runs that no container uses.
 *
 * Another Hub may run its own jobs on the same daemon. What a Hub starts is
 * stamped with its identity (`hub-instance-id.ts`), and a different stamp is
 * never touched. Without a stamp, the run has to be on record here as ended.
 *
 * Active runs (those with `ended_at IS NULL`) and their containers/volumes are
 * never touched. Docker ops are injected.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { OrgDatabase } from '../org-databases.js';
import { isCopiedDatabase } from '../hub-data-owner.js';
import { parseDockerCreatedAt } from '../preview/docker-network-reclaim.js';

const execFileAsync = promisify(execFile);

/** Label every finalize runner container carries (set in buildStartJobContainerArgv). */
export const FINALIZE_RUN_ID_LABEL = 'agent-hub.finalize.run_id';

/** Identity of the Hub whose run it is, on containers and graph volumes. */
export const FINALIZE_HUB_LABEL = 'agent-hub.finalize.hub';

/** Runs every minute, same cadence as the preview reaper. */
export const FINALIZE_REAPER_CRON = '* * * * *';

export interface FinalizeReaperConfig {
  /**
   * Skip containers younger than this. Guards against a race where a runner is
   * created a tick before its run row is observable as active.
   */
  graceMs: number;
}

export const DEFAULT_FINALIZE_REAPER_CONFIG: FinalizeReaperConfig = {
  graceMs: 120_000,
};

export interface FinalizeContainerInfo {
  name: string;
  runId: string | null;
  /** The stamp of the Hub that started it, null without one. */
  hub: string | null;
  createdAtMs: number | null;
}

export interface FinalizeVolumeInfo {
  name: string;
  /** From the label, else from the name. */
  runId: string | null;
  hub: string | null;
}

export type FinalizeRunState =
  | 'active'
  | 'ended'
  /** No organization has a record of it. */
  | 'unknown'
  /** A database that might have the record could not be read. */
  | 'unreadable';

/** Docker operations; injectable. */
export interface FinalizeReaperDocker {
  /** `docker ps -a` filtered to finalize runner containers. */
  listFinalizeContainers(): Promise<FinalizeContainerInfo[]>;
  /** All `finalize-*-graph` volumes. */
  listFinalizeGraphVolumes(): Promise<FinalizeVolumeInfo[]>;
  /** `docker rm -f -v <name>` (force-remove the runner container). */
  removeContainer(name: string): Promise<void>;
  /** `docker volume rm <name>` — MUST reject if the volume is still in use. */
  removeVolume(name: string): Promise<void>;
}

export interface FinalizeReaperDeps {
  /** This Hub's identity, as stamped on what it starts. */
  hubId: () => string;
  /** Asked right before each removal. */
  runState: (runId: string) => FinalizeRunState;
  docker?: FinalizeReaperDocker;
  config?: Partial<FinalizeReaperConfig>;
  logger?: { log: (m: string) => void; warn: (m: string) => void };
  now?: () => number;
}

export interface FinalizeReaperTickResult {
  containersReaped: string[];
  volumesReaped: string[];
  /** Containers left alone: active, within grace, or not known to be this Hub's. */
  skipped: number;
}

const FINALIZE_GRAPH_VOLUME_RE = /^finalize-.*-graph$/;
/** Names start with the run's id (`sanitizeJobContainerName`). */
const RUN_ID_IN_NAME_RE =
  /^finalize-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/;

/** Values go through Go's `json`, so a tab or newline in a label cannot forge a row. */
function parseRows(stdout: string): Array<Record<string, string>> {
  return stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, string>)
    .filter((row) => typeof row.name === 'string' && row.name !== '');
}

const LABEL_FIELDS =
  `"runId":{{json (.Label "${FINALIZE_RUN_ID_LABEL}")}},` +
  `"hub":{{json (.Label "${FINALIZE_HUB_LABEL}")}}`;

/**
 * A run's or a local deployment's state, in whichever organization has it.
 *
 * `ended` is taken as proof that this Hub made the run. An organization whose
 * database was copied proves nothing: it lists the original Hub's runs, and
 * `settleDatabaseOrigin` ended them there while they may still be going.
 */
export function lookupFinalizeRunState(runId: string, orgs: OrgDatabase[]): FinalizeRunState {
  let unreadable = false;
  let ended = false;
  for (const org of orgs) {
    if (!org.handle) {
      if (org.error) unreadable = true;
      continue;
    }
    try {
      const { db } = org.handle;
      const row = (db
        .prepare('SELECT ended_at IS NULL AS active FROM finalize_runs WHERE id = ?')
        .get(runId) ??
        db
          .prepare(
            `SELECT status IN ('pending', 'awaiting_approval', 'running') AS active
               FROM deployments WHERE id = ?`,
          )
          .get(runId)) as { active: number } | undefined;
      if (row?.active) return 'active';
      if (row && !isCopiedDatabase(db)) ended = true;
    } catch {
      unreadable = true;
    }
  }
  if (unreadable) return 'unreadable';
  return ended ? 'ended' : 'unknown';
}

export const defaultFinalizeReaperDocker: FinalizeReaperDocker = {
  async listFinalizeContainers(): Promise<FinalizeContainerInfo[]> {
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-a',
      '--filter',
      `label=${FINALIZE_RUN_ID_LABEL}`,
      '--format',
      `{"name":{{json .Names}},${LABEL_FIELDS},"createdAt":{{json .CreatedAt}}}`,
    ]);
    return parseRows(stdout).map((row) => ({
      name: row.name,
      runId: row.runId || null,
      hub: row.hub || null,
      createdAtMs: parseDockerCreatedAt(row.createdAt ?? ''),
    }));
  },
  async listFinalizeGraphVolumes(): Promise<FinalizeVolumeInfo[]> {
    const { stdout } = await execFileAsync('docker', [
      'volume',
      'ls',
      '--filter',
      'name=finalize-',
      '--format',
      `{"name":{{json .Name}},${LABEL_FIELDS}}`,
    ]);
    return parseRows(stdout)
      .filter((row) => FINALIZE_GRAPH_VOLUME_RE.test(row.name))
      .map((row) => ({
        name: row.name,
        runId: row.runId || (RUN_ID_IN_NAME_RE.exec(row.name)?.[1] ?? null),
        hub: row.hub || null,
      }));
  },
  async removeContainer(name: string): Promise<void> {
    await execFileAsync('docker', ['rm', '-f', '-v', name]);
  },
  async removeVolume(name: string): Promise<void> {
    // No `-f`: `docker volume rm` rejects an in-use volume, which is exactly the
    // signal we want (an active run's graph volume must be left alone).
    await execFileAsync('docker', ['volume', 'rm', name]);
  },
};

/**
 * One reaper tick. Best-effort: every docker call is guarded so a single
 * failure (e.g. a volume removed between list and rm) never aborts the sweep.
 */
export async function runFinalizeReaper(
  deps: FinalizeReaperDeps,
): Promise<FinalizeReaperTickResult> {
  const config = { ...DEFAULT_FINALIZE_REAPER_CONFIG, ...(deps.config ?? {}) };
  const logger = deps.logger ?? {
    log: (m: string) => console.log(m),
    warn: (m: string) => console.warn(m),
  };
  const docker = deps.docker ?? defaultFinalizeReaperDocker;
  const now = deps.now ?? (() => Date.now());
  const hub = deps.hubId();
  /** Whether a resource is this Hub's and its run is over. */
  const removable = (r: { runId: string | null; hub: string | null }): boolean => {
    if (r.hub !== null && r.hub !== hub) return false;
    const state = r.runId === null ? 'unknown' : deps.runState(r.runId);
    // The record is written before the job starts, so our own run without one
    // was deleted. Someone else's run has no record here either.
    return state === 'ended' || (state === 'unknown' && r.hub === hub);
  };

  const result: FinalizeReaperTickResult = {
    containersReaped: [],
    volumesReaped: [],
    skipped: 0,
  };

  // Phase 1: orphaned runner containers (run over, past grace window).
  let containers: FinalizeContainerInfo[] = [];
  try {
    containers = await docker.listFinalizeContainers();
  } catch (err) {
    logger.warn(`[finalize-reaper] list containers failed: ${(err as Error).message}`);
  }
  for (const c of containers) {
    const withinGrace = c.createdAtMs != null && now() - c.createdAtMs < config.graceMs;
    if (withinGrace || !removable(c)) {
      result.skipped += 1;
      continue;
    }
    try {
      await docker.removeContainer(c.name);
      result.containersReaped.push(c.name);
    } catch (err) {
      logger.warn(`[finalize-reaper] remove container ${c.name} failed: ${(err as Error).message}`);
    }
  }

  // Phase 2: orphaned graph volumes. Removing the container above frees its
  // named volume; an in-use volume (active run) rejects removal and is skipped.
  let volumes: FinalizeVolumeInfo[] = [];
  try {
    volumes = await docker.listFinalizeGraphVolumes();
  } catch (err) {
    logger.warn(`[finalize-reaper] list volumes failed: ${(err as Error).message}`);
  }
  for (const v of volumes) {
    if (!removable(v)) continue;
    try {
      await docker.removeVolume(v.name);
      result.volumesReaped.push(v.name);
    } catch {
      // In-use (active run) or already gone — leave it.
    }
  }

  if (result.containersReaped.length || result.volumesReaped.length) {
    logger.log(
      `[finalize-reaper] reaped ${result.containersReaped.length} container(s), ` +
        `${result.volumesReaped.length} graph volume(s)`,
    );
  }
  return result;
}
