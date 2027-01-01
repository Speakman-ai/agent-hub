/**
 * `.agent-hub/first-jobs.yaml`: short ci.yaml jobs that Finalize starts as soon
 * as the branch is rebased, next to the review.
 *
 *   version: 1
 *   jobs: [consistency]
 *
 * A failure reaches the session in the same fix turn as the review's findings,
 * and the other jobs are not started in that round. A pass is kept for the
 * checks round. They only run first, not more often: the other jobs wait for
 * them, so name jobs that take about as long as a review. Without the file every
 * job starts after the approval.
 *
 * A sidecar for the reason base-drift.yaml is one: a Hub without support for a
 * new ci.yaml key could not run the repo's Finalize.
 */
import { readFile } from 'fs/promises';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { CiConfig } from './ci-config-jobs.js';
import type { CancelSignal } from './fix-dispatch.js';
import { jobInstanceKey } from './job-instance-key.js';
import type { InstanceProgress } from './job-runner.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';
import type { FlakeRecoveredInstance, StepRunResult } from './step-runner.js';
import type { FinalizeRunJobRow, Stmts } from '../types.js';

export const FIRST_JOBS_PATH = '.agent-hub/first-jobs.yaml';

const schema = z
  .object({ version: z.literal(1), jobs: z.array(z.string().trim().min(1)).min(1) })
  .strict();

export function parseFirstJobs(
  text: string,
): { ok: true; jobs: string[] } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, jobs: [...new Set(parsed.data.jobs)] };
  const issue = parsed.error.issues[0]!;
  return { ok: false, error: `${issue.path.join('.') || '(root)'}: ${issue.message}` };
}

/** The jobs of `config` the worktree wants first. Empty without a usable file. */
export async function loadFirstJobs(
  worktreePath: string,
  config: CiConfig,
  onWarn: (message: string) => void,
): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(path.join(worktreePath, FIRST_JOBS_PATH), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      onWarn(`could not read ${FIRST_JOBS_PATH}: ${String(err)}`);
    }
    return new Set();
  }
  const parsed = parseFirstJobs(text);
  if (!parsed.ok) {
    onWarn(`${FIRST_JOBS_PATH} is invalid, ignoring it: ${parsed.error}`);
    return new Set();
  }
  const unknown = parsed.jobs.filter((id) => !Object.hasOwn(config.jobs, id));
  if (unknown.length > 0) {
    onWarn(`${FIRST_JOBS_PATH} names jobs the CI config does not have: ${unknown.join(', ')}`);
  }
  return new Set(parsed.jobs.filter((id) => !unknown.includes(id)));
}

/**
 * How long a first job may have waited for a runner once the review is over.
 * Then the run goes on without it, and the job takes its turn in the checks round.
 */
export const FIRST_JOB_RUNNER_WAIT_MS = 3 * 60_000;

export interface FirstJobsOutcome {
  /**
   * What the jobs came to, or null when they say nothing about the code: no
   * runner, a lost one, or stopped.
   */
  result: StepRunResult | null;
  /**
   * Instances that passed only on a retry. Told apart from `result`, since their
   * pass is kept also when another job got no runner.
   */
  recovered: FlakeRecoveredInstance[];
}

export interface FirstJobsStage {
  /** Call when the review is over. */
  settle(): Promise<FirstJobsOutcome>;
  /** End them, for a run that ends. */
  stop(): Promise<void>;
}

export function startFirstJobs(args: {
  run: (hooks: {
    signal: CancelSignal;
    onInstanceProgress: (key: string, progress: InstanceProgress) => void;
  }) => Promise<StepRunResult>;
  /** Called as soon as they fail, which can be while the review still runs. */
  onFailed: () => void;
  signal?: CancelSignal;
  log: (message: string) => void;
  runnerWaitMs?: number;
  pollMs?: number;
}): FirstJobsStage {
  const { signal, abort } = createFinalizeRunSignal();
  const unsubscribe = args.signal?.onAbort(abort);
  const runnerWaitMs = args.runnerWaitMs ?? FIRST_JOB_RUNNER_WAIT_MS;
  const waitingSince = new Map<string, number>();
  const running = new Set<string>();
  let over = false;
  /** Set when `noRunner` ended them. */
  let gaveUp = false;

  const run = async (): Promise<FirstJobsOutcome> => {
    let recovered: FlakeRecoveredInstance[] = [];
    try {
      const result = await args.run({
        signal,
        onInstanceProgress: (key, progress) => {
          waitingSince.delete(key);
          running.delete(key);
          if (progress === 'waiting') waitingSince.set(key, Date.now());
          if (progress === 'running') running.add(key);
        },
      });
      recovered = result.flakeRecoveredInstances ?? [];
      // A stopped job reads as a pass or a failure, and is neither. Nothing was
      // executing when it was given up, so a failure by then is a real one.
      if (signal.aborted && !(gaveUp && result.status !== 'success')) {
        return { result: null, recovered };
      }
      if (result.status === 'infra_error') {
        args.log(`first jobs did not run to the end: ${result.infraErrorDetail ?? 'no detail'}`);
        return { result: null, recovered };
      }
      if (result.status !== 'success') args.onFailed();
      return { result, recovered };
    } catch (err) {
      args.log(`first jobs threw: ${err instanceof Error ? err.message : String(err)}`);
      return { result: null, recovered };
    } finally {
      over = true;
      unsubscribe?.();
    }
  };
  const done = run();

  /** Nothing of theirs is executing, and one has waited too long for a runner. */
  const noRunner = (): boolean =>
    running.size === 0 &&
    [...waitingSince.values()].some((since) => Date.now() - since >= runnerWaitMs);

  return {
    settle: async () => {
      while (!over) {
        if (noRunner()) {
          args.log('no runner for the first jobs; they go to the checks round');
          gaveUp = true;
          abort();
          break;
        }
        let timer: NodeJS.Timeout | undefined;
        const tick = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, args.pollMs ?? 1_000);
        });
        await Promise.race([done, tick]);
        clearTimeout(timer);
      }
      return done;
    },
    stop: async () => {
      if (!over) abort();
      await done;
    },
  };
}

/** Which of `instances` passed, when the whole stage did not. */
export function passedAmong(
  stmts: Pick<Stmts, 'listFinalizeRunJobsForRun'>,
  runId: string,
  instances: ReadonlySet<string>,
): Set<string> {
  try {
    const rows = stmts.listFinalizeRunJobsForRun.all(runId) as FinalizeRunJobRow[];
    return new Set(
      rows
        .filter((r) => r.state === 'passed')
        .map((r) => jobInstanceKey(r.job_id, r.matrix_key))
        .filter((key) => instances.has(key)),
    );
  } catch {
    return new Set();
  }
}
