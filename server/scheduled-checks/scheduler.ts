/**
 * Runs the checks of `.agent-hub/scheduled-checks.yaml` on the default branch of
 * every repo this Hub hosts that has the file.
 *
 * There is no state of its own: each due time has one run, found by its
 * idempotency key, so a restart neither repeats nor loses a check. A run that
 * never got to its result (a restart, a lost runner) starts again at the next
 * tick, {@link MAX_ATTEMPTS} times in all.
 */
import config from '../config.js';
import { latestDueSlot } from '../deploy/deploy-schedule-slots.js';
import { getStmts } from '../db.js';
import {
  createFinalizeStepLogStore,
  type FinalizeStepLogStore,
} from '../finalize/finalize-log-store.js';
import { execGit } from '../git-exec.js';
import { runScheduledCheckJobs, type PushCiDeps } from '../git-host/push-ci.js';
import {
  gitHostRepoPath,
  hostedRepoDefaultBranch,
  hostedRepoExists,
} from '../git-host/repo-store.js';
import { getActiveOrgId } from '../orgs.js';
import { orgBroadcast, stayInOrg } from '../org-work.js';
import type { FinalizeRunRow, Project } from '../types.js';
import { recordCheckResult } from './card.js';
import { SCHEDULED_CHECKS_PATH, parseScheduledChecks, type ScheduledCheck } from './config.js';

/** How long after its time a check still starts, for a Hub that was down. */
const CATCH_UP_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;

export interface ScheduledCheckDeps extends Omit<PushCiDeps, 'stmts' | 'logStore'> {
  getProjects: () => Project[];
  now?: () => number;
}

interface PassDeps extends ScheduledCheckDeps {
  stmts: PushCiDeps['stmts'];
  logStore: FinalizeStepLogStore;
  dataDir: string;
  orgId: string;
}

/** Checks this process is starting or running, and runs whose result it has recorded. */
const busy = new Set<string>();
const recorded = new Set<string>();

/** The run ended for a reason that says nothing about the code. */
const gaveNoResult = (run: FinalizeRunRow): boolean =>
  run.status === 'infra_error' || run.failure_reason === 'infra_error';

async function checksAtHead(
  bare: string,
  branch: string,
): Promise<{ headSha: string; checks: ScheduledCheck[] } | null> {
  const git = async (args: string[]): Promise<string | null> => {
    try {
      return (await execGit(['-C', bare, ...args], { timeout: 30_000 })).stdout;
    } catch {
      return null;
    }
  };
  const headSha = (await git(['rev-parse', '--verify', `refs/heads/${branch}`]))?.trim();
  const text = headSha ? await git(['show', `${headSha}:${SCHEDULED_CHECKS_PATH}`]) : null;
  return headSha && text !== null ? { headSha, checks: parseScheduledChecks(text) } : null;
}

async function runIfDue(
  deps: PassDeps,
  project: Project,
  check: ScheduledCheck,
  headSha: string,
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const slot = latestDueSlot(check.schedule, 'UTC', now - CATCH_UP_MS, now);
  if (slot === null) return;
  const key = `scheduled|${project.id}|${check.id}|${slot}`;
  // Projects of two organizations can have the same id.
  const claim = `${deps.orgId}|${key}`;
  if (busy.has(claim)) return;
  busy.add(claim);
  try {
    const latest = (): FinalizeRunRow | undefined =>
      deps.stmts.getLatestFinalizeRunByIdempotencyPrefix.get(project.id, key, key) as
        | FinalizeRunRow
        | undefined;
    let run = latest();
    const attempts = run ? Number(run.idempotency_key.slice(key.length + 1)) : 0;
    if (!run || (gaveNoResult(run) && attempts < MAX_ATTEMPTS)) {
      await runScheduledCheckJobs(
        project,
        {
          checkId: check.id,
          headSha,
          config: check.config,
          idempotencyKey: `${key}|${attempts + 1}`,
        },
        deps,
      );
      run = latest();
    }
    if (!run || run.status === 'queued' || run.status === 'running') return;
    if (run.status === 'cancelled' || recorded.has(run.id)) return;
    if (gaveNoResult(run) && !run.idempotency_key.endsWith(`|${MAX_ATTEMPTS}`)) return;
    await recordCheckResult(deps, check, run);
    recorded.add(run.id);
  } finally {
    busy.delete(claim);
  }
}

/**
 * One pass over the projects of the active organization, to its end in that
 * organization: another can become active while a check runs. Settles when the
 * checks it started have ended, so passes overlap.
 */
export const runDueScheduledChecks = (deps: ScheduledCheckDeps): Promise<void> =>
  stayInOrg(() => {
    const dataDir = deps.dataDir ?? config.dataDir;
    return runPass({
      ...deps,
      stmts: getStmts(),
      broadcast: orgBroadcast(deps.broadcast),
      logStore: createFinalizeStepLogStore({ ...config, dataDir }),
      dataDir,
      orgId: getActiveOrgId(),
    });
  });

async function runPass(deps: PassDeps): Promise<void> {
  const { dataDir } = deps;
  await Promise.all(
    deps.getProjects().map(async (project) => {
      try {
        if (project.gitHost !== 'agenthub' || !hostedRepoExists(project.id, dataDir)) return;
        const branch = await hostedRepoDefaultBranch(project.id, dataDir);
        const found = branch
          ? await checksAtHead(gitHostRepoPath(project.id, dataDir), branch)
          : null;
        if (!found) return;
        await Promise.all(found.checks.map((c) => runIfDue(deps, project, c, found.headSha)));
      } catch (err: unknown) {
        console.warn(
          `[scheduled-checks] ${project.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );
}

/** Test seam: as after a restart. */
export function __resetScheduledChecks(): void {
  busy.clear();
  recorded.clear();
}
