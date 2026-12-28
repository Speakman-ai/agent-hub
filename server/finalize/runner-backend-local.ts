/**
 * The Hub-local DinD backend.
 *
 * Wraps the existing job-container lifecycle (`startJobContainer` /
 * `createJobScopedSpawnStep` / `stopJobContainer`) behind the `RunnerBackend`
 * interface.
 *
 * Each job gets its own clone of the run worktree before the container
 * starts. GitHub Actions does this by default; without it, parallel
 * shards race `python3 -m venv .venv` and `npm ci` on one
 * bind-mount and fail with EACCES.
 */
import { existsSync } from 'fs';
import { rm } from 'fs/promises';
import {
  createJobScopedSpawnStep,
  sanitizeJobContainerName,
  startJobContainer,
  stopJobContainer,
} from './job-container.js';
import { jobWorktreePath, materializeJobWorktree } from './job-worktree.js';
import { FINALIZE_HUB_LABEL, FINALIZE_RUN_ID_LABEL } from './finalize-reaper.js';
import { hubInstanceId } from '../hub-instance-id.js';
import { claimWorkspace, forgetWorkspace, workspaceOwner } from '../workspace-ownership.js';
import { finalizeSourceRoot } from './session-source.js';
import type { JobClaimSpec, RunnerBackend, RunnerLease } from './runner-backend.js';
import { timePhase, type JobStartupTimings } from './job-startup.js';

export interface LocalRunnerBackendOpts {
  /** Override `.finalize-source` root (tests). */
  sourceRoot?: string;
  materialize?: typeof materializeJobWorktree;
  startContainer?: typeof startJobContainer;
  now?: () => number;
  hubId?: () => string;
}

/** Only for a checkout `acquire` accepted. It can have changed hands since. */
async function removeCheckout(dir: string): Promise<void> {
  if (workspaceOwner(dir) === 'other') return;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  forgetWorkspace(dir);
}

export function createLocalRunnerBackend(opts: LocalRunnerBackendOpts = {}): RunnerBackend {
  const sourceRoot = opts.sourceRoot;
  const materialize = opts.materialize ?? materializeJobWorktree;
  const startContainer = opts.startContainer ?? startJobContainer;
  const now = opts.now ?? Date.now;
  const hubId = opts.hubId ?? hubInstanceId;
  return {
    kind: 'local',
    // Native (non-container) jobs run directly on THIS Hub host, so the Hub's
    // platform is the runner's platform. A `runs-on: macos-*` job is therefore
    // satisfiable here only when Agent Hub itself runs on macOS.
    nativeHostPlatforms: [process.platform],
    async acquire(spec: JobClaimSpec): Promise<RunnerLease> {
      const containerName = sanitizeJobContainerName(spec.runId, spec.jobId, spec.matrixKey);
      const jobWt = jobWorktreePath(
        sourceRoot ?? finalizeSourceRoot(),
        spec.runId,
        spec.jobId,
        spec.matrixKey,
      );
      const timings: JobStartupTimings = {};
      const hubLabel = { [FINALIZE_HUB_LABEL]: hubId() };
      // Materializing clears the folder first, so it has to be ours, or not there yet.
      const existed = existsSync(jobWt);
      const owner = existed ? workspaceOwner(jobWt) : claimWorkspace(jobWt);
      if (owner === 'other' || (existed && owner !== 'own')) {
        throw new Error(
          `Not using ${jobWt} for this job: ${owner === 'other' ? 'another Hub made it' : 'nothing says this Hub made it'}`,
        );
      }
      await timePhase(timings, 'worktree', () => materialize(spec.worktreePath, jobWt), now);
      try {
        await timePhase(
          timings,
          'container_start',
          () =>
            startContainer({
              containerName,
              image: spec.image,
              worktreePath: jobWt,
              composeProjectName: spec.composeProjectName,
              env: spec.env,
              labels: { ...spec.labels, ...hubLabel },
              graphVolumeLabels: { ...hubLabel, [FINALIZE_RUN_ID_LABEL]: spec.runId },
              visibility: spec.visibility,
              resourceProfile: spec.resourceProfile,
              baseEnvOnly: spec.minimalEnv,
            }),
          now,
        );
      } catch (err) {
        await removeCheckout(jobWt);
        throw err;
      }
      return {
        startup: Promise.resolve(timings),
        spawnStep: createJobScopedSpawnStep({
          containerName,
          baseEnv: spec.env,
          baseEnvOnly: spec.minimalEnv,
        }),
        release: async () => {
          await stopJobContainer(containerName);
          await removeCheckout(jobWt);
        },
      };
    },
  };
}
