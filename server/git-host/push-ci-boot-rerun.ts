/**
 * Re-run push CI (`git_push`) and PR CI (`pr_push`) that a Hub restart
 * interrupted.
 *
 * The boot sweep (`failStuckFinalizeRunsOnBoot`) marks every in-flight
 * `finalize_runs` row infra_error, push CI included, and boot-retrigger only
 * re-runs Finalize runs that have a session worktree and a card. Push CI runs
 * carry the sentinel card id, so before this a head whose checks were pending
 * at the restart never got a checks-passed event: an Auto Merge PR waiting on
 * them sat open until a person re-ran its checks.
 *
 * For the default branch (when CI on push is on) and the head branch of every
 * open native PR into it, this looks at the newest push/PR CI run on the
 * branch. When the boot sweep ended it and the branch still points at that
 * commit, it starts a fresh run for the same commit. When the default branch
 * has moved on, it runs CI on push for the new head instead. The run's success fires
 * the normal checks-passed hook, so any merge still goes through
 * `maybeAutoMergeAfterChecks` and all of its gates; nothing merges from here.
 *
 * The fresh run's idempotency key is derived from the swept run, so a second
 * call (two boots before the run is recorded, or two calls in one boot) starts
 * nothing. A run on a remote fleet runner is not resumed; a fresh run is the
 * same result. The crash-loop cap is shared with boot-retrigger.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import config from '../config.js';
import type { FinalizeRunRow, Project, PullRequestRow } from '../types.js';
import { resolveBootRetriggerMaxGenerations } from '../finalize/boot-retrigger.js';
import { gitHostRepoPath, hostedRepoDefaultBranch, hostedRepoExists } from './repo-store.js';
import {
  ciOnPushEnabled,
  isShaFinalizeValidated,
  maybeRunPushCi,
  rerunCiRun,
  type PushCiDeps,
} from './push-ci.js';

const execFileP = promisify(execFile);

/** `failure_reason` the boot sweep writes (and its annotated variants). */
const BOOT_SWEEP_REASON = 'Finalize run interrupted (server restart or crash)';
const OPEN_PR_PAGE = 200;

export interface BootCiRerunResult {
  projectId: string;
  branch: string;
  headSha: string;
  sweptRunId: string;
  /** `new_head`: the default branch moved past the swept run, so CI on push ran its new head instead. */
  outcome: 'rerun' | 'new_head' | 'skipped';
  reason?: string;
}

async function liveHead(bare: string, branch: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP('git', ['-C', bare, 'rev-parse', `refs/heads/${branch}`], {
      timeout: 30_000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function openPrsIntoBase(deps: PushCiDeps, projectId: string, base: string): PullRequestRow[] {
  const out: PullRequestRow[] = [];
  for (let offset = 0; ; offset += OPEN_PR_PAGE) {
    const page = deps.stmts.listPullRequestsForProject.all(
      projectId,
      'open',
      'open',
      'open',
      OPEN_PR_PAGE,
      offset,
    ) as PullRequestRow[];
    out.push(...page.filter((pr) => pr.base_branch === base));
    if (page.length < OPEN_PR_PAGE) return out;
  }
}

function sweptByRestart(run: FinalizeRunRow): boolean {
  return run.status === 'infra_error' && (run.failure_reason ?? '').startsWith(BOOT_SWEEP_REASON);
}

/**
 * Returns once every candidate was judged and its run queued; `done` settles
 * when those runs finish. Every failure is logged and skipped so a bad row
 * never blocks boot.
 */
export async function rerunInterruptedCiOnBoot(
  projects: Project[],
  deps: PushCiDeps & { maxGenerations?: number },
): Promise<{ results: BootCiRerunResult[]; done: Promise<void> }> {
  const dataDir = deps.dataDir ?? config.dataDir;
  const maxGenerations = deps.maxGenerations ?? resolveBootRetriggerMaxGenerations();
  const results: BootCiRerunResult[] = [];
  const runs: Promise<void>[] = [];

  for (const project of projects) {
    if (project.gitHost !== 'agenthub') continue;
    try {
      if (!hostedRepoExists(project.id, dataDir)) continue;
      const bare = gitHostRepoPath(project.id, dataDir);
      const defaultBranch = (await hostedRepoDefaultBranch(project.id, dataDir)) ?? 'main';
      const branches = new Set<string>();
      if (ciOnPushEnabled(project)) branches.add(defaultBranch);
      for (const pr of openPrsIntoBase(deps, project.id, defaultBranch)) {
        branches.add(pr.head_branch);
      }

      for (const branch of branches) {
        const latest = deps.stmts.getLatestCiRunForBranch.get(project.id, branch) as
          | FinalizeRunRow
          | undefined;
        if (!latest || !sweptByRestart(latest)) continue;

        const result: BootCiRerunResult = {
          projectId: project.id,
          branch,
          headSha: latest.head_sha,
          sweptRunId: latest.id,
          outcome: 'skipped',
        };
        results.push(result);
        const skip = (reason: string): void => {
          result.reason = reason;
          console.warn(
            `[push-ci] boot re-run ${project.id} ${branch}@${latest.head_sha.slice(0, 8)} ` +
              `run=${latest.id}: skipped, ${reason}`,
          );
        };

        const head = await liveHead(bare, branch);
        if (head && head !== latest.head_sha && branch === defaultBranch) {
          // The commit that moved it may have landed while the Hub was down
          // or without a push notification (a mirror pull of a release
          // bump), so nothing has run on it. Without a run the default
          // branch stays on the interrupted one. maybeRunPushCi skips a head
          // that already has a run.
          result.outcome = 'new_head';
          result.reason = `head moved to ${head.slice(0, 8)}`;
          runs.push(maybeRunPushCi(project, [`refs/heads/${branch}`], deps));
          console.log(
            `[push-ci] boot ${project.id} ${branch}: interrupted run=${latest.id} is behind ` +
              `the head, running CI on ${head.slice(0, 8)}`,
          );
          continue;
        }
        if (head !== latest.head_sha) {
          skip(head ? `head moved to ${head.slice(0, 8)}` : 'branch is gone');
          continue;
        }
        if (
          branch !== defaultBranch &&
          isShaFinalizeValidated(deps.stmts, project.id, latest.head_sha)
        ) {
          skip('head was validated by Finalize');
          continue;
        }
        const key = `boot-rerun|${latest.id}`;
        if (deps.stmts.getFinalizeRunByIdempotencyKey.get(key)) {
          skip('already re-run');
          continue;
        }
        // Counts the swept run itself, as boot-retrigger does.
        const generations = Number(
          (
            deps.stmts.countInterruptedCiRunsForHead.get(project.id, latest.head_sha) as
              | { n: number }
              | undefined
          )?.n ?? 0,
        );
        if (generations >= maxGenerations) {
          const why = `crash_loop_cap (interrupted ${generations} times >= ${maxGenerations})`;
          skip(why);
          deps.stmts.markCiRunNotRerunAfterRestart.run(why, latest.id);
          continue;
        }

        result.outcome = 'rerun';
        runs.push(rerunCiRun(project, latest, deps, { idempotencyKey: key }));
        try {
          deps.stmts.markFinalizeRunSupersededByBootRetrigger.run(latest.id);
        } catch (e) {
          console.error(
            `[push-ci] supersede mark failed run=${latest.id}: ${(e as Error).message}`,
          );
        }
        console.log(
          `[push-ci] boot re-run ${project.id} ${branch}@${latest.head_sha.slice(0, 8)}: ` +
            `queued (interrupted run=${latest.id})`,
        );
      }
    } catch (e) {
      console.error(`[push-ci] boot re-run ${project.id}: ${(e as Error).message}`);
    }
  }

  return { results, done: Promise.all(runs).then(() => undefined) };
}
