/**
 * The periodic sweep of Docker resources that sessions leave behind: compose
 * stacks, resources labelled with a session, and volumes of stopped previews.
 *
 * Only sessions this Hub owns are swept (`session-docker-ownership.ts`), across
 * all organizations. Whatever else looks like a session's is left alone and
 * logged once.
 */
import type { OrgDatabase } from '../org-databases.js';
import {
  sweepOrphanedComposeStacks,
  sweepSessionLabelledResources,
} from './compose-stack-reaper.js';
import type { DockerRunFn } from './docker-run.js';
import type { SessionDockerOwnership } from './session-docker-ownership.js';
import {
  createUnusedVolumeReaper,
  makePreviewSessionUsageLookup,
  type PreviewSessionUsage,
} from './unused-volume-reaper.js';

export interface DockerLeftoverSweepDeps {
  run: DockerRunFn;
  ownership: SessionDockerOwnership;
  orgs: () => OrgDatabase[];
  getStartCount: (composeProject: string) => number;
  diskUsedPercent: () => Promise<number | null>;
  now?: () => number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

/** Usage of the open sessions with this prefix, wherever they are; the most active one counts. */
function usageAcrossOrgs(orgs: OrgDatabase[], prefix: string): PreviewSessionUsage | null {
  let usage: PreviewSessionUsage | null = null;
  for (const { handle } of orgs) {
    const found = handle && makePreviewSessionUsageLookup(handle.db)(prefix);
    if (!found) continue;
    usage = usage
      ? {
          previewActive: usage.previewActive || found.previewActive,
          merged: usage.merged && found.merged,
          lastActiveMs: Math.max(usage.lastActiveMs, found.lastActiveMs),
        }
      : found;
  }
  return usage;
}

/** Returns the sweep. A call made while one is still running does nothing. */
export function createDockerLeftoverSweep(deps: DockerLeftoverSweepDeps): () => Promise<void> {
  const { run, ownership, orgs, getStartCount, diskUsedPercent, now } = deps;
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const reportedKept = new Set<string>();

  const reapUnusedVolumes = createUnusedVolumeReaper({
    run,
    getUsage: (prefix) =>
      ownership.stateOf(prefix) === 'live' && ownership.owns(prefix)
        ? usageAcrossOrgs(orgs(), prefix)
        : null,
    getStartCount,
    diskUsedPercent,
    now,
    log,
    warn,
  });

  const reportKept = (names: string[]) => {
    for (const name of names) {
      if (reportedKept.has(name)) continue;
      reportedKept.add(name);
      log(
        `[docker-sweep] keeping ${name}: this Hub has no record of owning its session. ` +
          'Remove it by hand if no Hub on this host uses it.',
      );
    }
  };

  let running = false;
  return async () => {
    // A first sweep over a large backlog can outlast the interval.
    if (running) return;
    running = true;
    try {
      ownership.claimSessions();
      const opts = { run, sessionState: ownership.stateOf, log, warn };
      reportKept((await sweepOrphanedComposeStacks(opts)).keptForeign);
      reportKept((await sweepSessionLabelledResources(opts)).keptForeign);
      await reapUnusedVolumes();
    } catch (err) {
      warn(`[docker-sweep] failed: ${(err as Error).message}`);
    } finally {
      running = false;
    }
  };
}
