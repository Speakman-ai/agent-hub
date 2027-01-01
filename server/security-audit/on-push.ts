/**
 * Run the security scan when a Hub-hosted repo's DEFAULT BRANCH moves
 * (smart-HTTP push or native PR merge).
 *
 * Opt-in via `Project.securityScan.onPush`. Scans every enabled category
 * except `cloud` (a push does not change AWS) through run-all. Mirrors
 * push-ci's shape: gate on the flag + hosted repo, serialize per project so
 * two rapid pushes don't race, and only fire when the *default branch* is
 * among the updated refs (the findings model is default-branch-only).
 *
 * A scan already running for the project (manual or scheduled) is waited
 * for, then this push's scan runs, so the pushed commit is always scanned.
 * Cards open only for new/reopened findings. Best-effort and fire-and-forget:
 * a scan failure is logged and swallowed so a bad scan never breaks the push
 * notify path.
 */

import config from '../config.js';
import type { BroadcastFn, Project, Stmts } from '../types.js';
import { hostedRepoDefaultBranch, hostedRepoExists } from '../git-host/repo-store.js';
import type { AdvisorySource } from './types.js';
import {
  enabledSecurityCategories,
  runAllSecurityScans,
  SecurityScanBusyError,
  whenSecurityScanIdle,
} from './run-all.js';
import {
  maybeAutofixAfterUnattendedScan,
  maybeDispatchAutofixAfterScan,
  type SecurityAutofixDeps,
} from './autofix.js';
import { autofixScannerTabsAfterScan } from './category-autofix.js';

export interface PushSecurityScanDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  dataDir?: string;
  /** Advisory source. Defaults to OSV over the network. */
  advisorySource?: AdvisorySource;
  /** Test seam — defaults to {@link runAllSecurityScans}. */
  runAll?: typeof runAllSecurityScans;
  /**
   * Collaborators for dispatching a fix session when the project opted into
   * `securityAutoPr.enabled`. Omitted (e.g. in tests that only assert on the
   * scan) means the push scan reports findings but never auto-fixes.
   */
  autofix?: SecurityAutofixDeps;
  /** Test seam — defaults to {@link maybeDispatchAutofixAfterScan}. */
  dispatchAutofix?: typeof maybeDispatchAutofixAfterScan;
  /** Override for tests to silence console noise. */
  log?: (msg: string) => void;
}

/** True when on-push scanning is opted in for a Hub-hosted project. */
export function securityScanOnPushEnabled(project: Project): boolean {
  return project.gitHost === 'agenthub' && project.securityScan?.onPush === true;
}

/** Per-project serialization so two rapid pushes don't race a scan. */
const queues = new Map<string, Promise<void>>();

function enqueue(projectId: string, work: () => Promise<void>): Promise<void> {
  const prior = queues.get(projectId) ?? Promise.resolve();
  const next = prior.then(work).catch((err: unknown) => {
    console.error(
      `[security-on-push] unexpected failure for ${projectId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
  queues.set(projectId, next);
  // Drop the entry once settled if nothing newer queued behind us.
  void next.finally(() => {
    if (queues.get(projectId) === next) queues.delete(projectId);
  });
  return next;
}

/**
 * Most times a push scan waits for another scan and tries again. Each wait
 * lasts until the competing scan ends, so this only runs out when other
 * triggers keep winning the lock in between.
 */
export const PUSH_SCAN_ATTEMPTS = 10;

/**
 * Wait for the project's running scan, then start this one. Another trigger
 * can take the lock between the wait and the start, and its scan may cover
 * fewer categories (a manual dependency-only or cloud-only scan), so a busy
 * start waits again instead of counting the other scan as this push's.
 */
async function runWhenIdle<T>(projectId: string, start: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    await whenSecurityScanIdle(projectId);
    try {
      return await start();
    } catch (err) {
      if (!(err instanceof SecurityScanBusyError) || attempt >= PUSH_SCAN_ATTEMPTS) throw err;
    }
  }
}

/**
 * Default-branch security scan trigger. Called from the smart-HTTP post-receive
 * notify path and the native-PR merge hook. Fire-and-forget safe; returns the
 * chain tail so tests can await it.
 */
export function maybeRunPushSecurityScan(
  project: Project,
  updatedRefs: string[],
  deps: PushSecurityScanDeps,
): Promise<void> {
  if (!securityScanOnPushEnabled(project)) return Promise.resolve();
  const dataDir = deps.dataDir ?? config.dataDir;
  if (!hostedRepoExists(project.id, dataDir)) return Promise.resolve();

  return enqueue(project.id, async () => {
    const log = deps.log ?? ((msg: string) => console.log(msg));
    // A self-running project has one session per finding, started by `security-fixes.ts`.
    const autofix = project.autonomy?.enabled ? undefined : deps.autofix;
    const defaultBranch = (await hostedRepoDefaultBranch(project.id, dataDir)) ?? 'main';
    if (!updatedRefs.includes(`refs/heads/${defaultBranch}`)) return;
    const categories = enabledSecurityCategories(project, 'push');
    if (categories.length === 0) return;
    const runAll = deps.runAll ?? runAllSecurityScans;
    try {
      const all = await runWhenIdle(project.id, () =>
        runAll(
          {
            stmts: deps.stmts,
            broadcast: deps.broadcast,
            advisorySource: deps.advisorySource,
            dataDir,
            log,
          },
          { project, categories, trigger: 'push', generateCard: true, createdBy: null },
        ),
      );
      const result = all.dependency;
      if (
        result &&
        !result.dryRun &&
        result.summary.newFindings.length + result.summary.reopenedFindings.length > 0
      ) {
        log(
          `[security-on-push] ${project.id} ${defaultBranch}: ${result.summary.newFindings.length} new, ` +
            `${result.summary.reopenedFindings.length} reopened${all.cardId ? ` → card ${all.cardId}` : ''}`,
        );
      }
      if (result) {
        maybeAutofixAfterUnattendedScan({
          project,
          result,
          autofix,
          dispatchAutofix: deps.dispatchAutofix,
          log,
          tag: 'security-on-push',
        });
      }
      if (autofix) {
        autofixScannerTabsAfterScan(autofix, {
          project,
          scan: all,
          ownerUserId: null,
          unattended: true,
          log,
          tag: 'security-on-push',
        });
      }
    } catch (err: unknown) {
      if (err instanceof SecurityScanBusyError) {
        log(
          `[security-on-push] ${project.id}: other scans kept the lock for ${PUSH_SCAN_ATTEMPTS} attempts, skipped`,
        );
        return;
      }
      log(
        `[security-on-push] scan failed for ${project.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  });
}

/** Test seam: drop queued chains between tests. */
export function __clearPushSecurityScanQueues(): void {
  queues.clear();
}
