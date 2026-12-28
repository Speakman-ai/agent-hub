/**
 * The tree Finalize validates and ships, plus housekeeping for the
 * `.finalize-source` directory that holds per-job runner checkouts.
 *
 * Session worktrees always live on the Hub's filesystem, so the source is the
 * session's own worktree and acquiring it does no work.
 */
import type { Dirent } from 'fs';
import { readdir, rm, stat } from 'fs/promises';
import path from 'path';
import { WORKSPACES_ROOT } from '../workspaces-root.js';
import { forgetWorkspace, workspaceOwner, type WorkspaceOwner } from '../workspace-ownership.js';
import type { OrgDatabase } from '../org-databases.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import type { SessionWorktreeIo } from '../session-env/worktree-io.js';

export interface FinalizeSource {
  /** Host directory the pipeline runs against: the session's worktree. */
  readonly path: string;
}

/**
 * Root under which per-job runner checkouts live (`<runId>.job.<slug>`).
 *
 * Under the workspaces root rather than the data dir, and not by accident: a
 * Hub in a container hands bind-mount sources to a daemon on the host, so a CI
 * runner can only see a path `translateContainerPathToHost` knows how to
 * rewrite. The workspaces root is bind-mounted for exactly that reason. The
 * data dir is not, and a checkout there would mount as an empty directory and
 * run the whole suite against nothing.
 *
 * The leading dot keeps it out of the per-project layout the stale-workspace
 * sweep walks.
 */
export function finalizeSourceRoot(workspacesRoot: string = WORKSPACES_ROOT): string {
  return path.join(workspacesRoot, '.finalize-source');
}

export interface ReapFinalizeSourcesArgs {
  /**
   * Runs whose checkout must survive. This is NOT the same set the container
   * reaper protects: a run parked at `ready_to_push` has `ended_at` set but
   * is not finished until the push happens.
   */
  retainRunIds: () => Set<string>;
  root?: string;
  /** Who made a checkout. Only this Hub's own are deleted. */
  ownerOf?: (dir: string) => WorkspaceOwner;
  /** Skip checkouts younger than this, so a just-created one is never raced. */
  graceMs?: number;
  now?: () => number;
  logger?: { warn: (m: string) => void };
}

/** What the last sweep reported, so that a tick a minute does not repeat it. */
let lastKeptNames = '';

const DEFAULT_SOURCE_GRACE_MS = 5 * 60_000;

interface RetainQueryDb {
  prepare(sql: string): { all(): unknown[] };
}

/**
 * IDs whose `.finalize-source` checkouts are still in use.
 *
 * Finalize jobs clone under their run id. Local deploys acquire the same
 * runner backend with `runId = deploymentId`, so their job checkout lands at
 * `<deploymentId>.job.<env>` and must be kept until the deployment finishes,
 * otherwise a step that runs past the grace window loses its working tree.
 */
export function selectRetainedFinalizeSourceIds(db: RetainQueryDb): Set<string> {
  const finalizeRows = db
    .prepare(
      `SELECT id FROM finalize_runs
        WHERE ended_at IS NULL
           OR status IN ('ready_to_push', 'pushing')
           OR (status = 'infra_error' AND phase = 'push' AND validated_head_sha IS NOT NULL)`,
    )
    .all() as Array<{ id: string }>;
  const deploymentRows = db
    .prepare(
      `SELECT id FROM deployments WHERE status IN ('pending', 'awaiting_approval', 'running')`,
    )
    .all() as Array<{ id: string }>;
  return new Set([...finalizeRows, ...deploymentRows].map((r) => r.id));
}

/**
 * The same across every organization: they share one root. Throws when one cannot
 * be read, since a run in it could still be using its checkout.
 */
export function retainedFinalizeSourceIdsOfAllOrgs(orgs: OrgDatabase[]): Set<string> {
  const unreadable = orgs.find((org) => org.error !== null);
  if (unreadable) throw new Error(`org ${unreadable.orgId}: ${unreadable.error}`);
  return new Set(
    orgs.flatMap((org) => (org.handle ? [...selectRetainedFinalizeSourceIds(org.handle.db)] : [])),
  );
}

/**
 * A directory named `runId`, or a per-job copy `runId.job.<slug>` used by the
 * local DinD backend, is kept for as long as the run itself.
 */
export function isRetainedFinalizeSourceName(name: string, retainRunIds: Set<string>): boolean {
  if (retainRunIds.has(name)) return true;
  for (const id of retainRunIds) {
    if (id && name.startsWith(`${id}.job.`)) return true;
  }
  return false;
}

/**
 * Delete checkouts whose run no longer needs them.
 *
 * A crashed Hub leaves these behind, and a repo checkout is not small, so the
 * safety net matters more here than the explicit cleanup path does.
 */
export async function reapFinalizeSourceCheckouts(
  args: ReapFinalizeSourcesArgs,
): Promise<string[]> {
  const root = args.root ?? finalizeSourceRoot();
  const graceMs = args.graceMs ?? DEFAULT_SOURCE_GRACE_MS;
  const now = args.now ?? (() => Date.now());
  const logger = args.logger ?? { warn: (m: string) => console.warn(m) };

  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    // No root yet: no job has ever run on this host.
    return [];
  }
  const ownerOf = args.ownerOf ?? ((dir: string) => workspaceOwner(dir));
  const retain = args.retainRunIds();
  const kept: string[] = [];
  const reaped: string[] = [];
  for (const entry of entries) {
    if (
      entry.name.startsWith('.') ||
      !entry.isDirectory() ||
      isRetainedFinalizeSourceName(entry.name, retain)
    )
      continue;
    const dir = path.join(root, entry.name);
    try {
      const info = await stat(dir);
      if (now() - info.mtimeMs < graceMs) continue;
      if (ownerOf(dir) !== 'own') {
        kept.push(entry.name);
        continue;
      }
      await rm(dir, { recursive: true, force: true });
      forgetWorkspace(dir);
      reaped.push(entry.name);
    } catch (err) {
      logger.warn(
        `[finalize-source] could not reap ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const keptNames = kept.sort().join(', ');
  if (keptNames !== lastKeptNames) {
    lastKeptNames = keptNames;
    if (keptNames) {
      logger.warn(
        `[finalize-source] kept ${kept.length} old checkout(s) that this Hub has no record of making: ${keptNames}`,
      );
    }
  }
  return reaped;
}

export interface AcquireFinalizeSourceArgs {
  runId: string;
  sessionId: string;
  /** The session's recorded worktree path. */
  worktreePath: string;
  branch: string;
  /** Injectable for tests; production resolves through the session registry. */
  io?: SessionWorktreeIo;
}

/** Resolve the directory this run should drive: the session's own worktree. */
export async function acquireFinalizeSource(
  args: AcquireFinalizeSourceArgs,
): Promise<FinalizeSource> {
  const io = args.io ?? (await sessionWorktreeIoFor(args.sessionId, args.worktreePath));
  return { path: io.hostPath };
}
