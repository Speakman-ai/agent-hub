/**
 * What Finalize QA would boot at a commit and what is missing for it, read from
 * the project's config without starting anything. Used by the setup status in
 * settings and by the readiness check.
 */
import { createHash } from 'crypto';
import { resolveDefaultBranchHistory } from '../agent-quality-stats.js';
import type { DbHandle } from '../db.js';
import { withDbHandle } from '../db.js';
import { DeployConfigError } from '../deploy/deploy-config-error.js';
import type { PreviewConfig } from '../deploy/deploy-preview-config.js';
import { loadStoredDeployConfig } from '../deploy/deploy-settings-lazy.js';
import type { PreviewConfigProbe } from '../preview/pr-environment-config.js';
import { readPreviewConfigAtSha } from '../preview/pr-environment-runtime-setup.js';
import { projectSecretsFingerprint } from '../preview/preview-secrets-store.js';
import { findProjectQaAgent } from '../qa-authoring.js';
import { qaAccountsFingerprint } from '../qa-environments.js';
import type { Project } from '../types.js';
import {
  FINALIZE_QA_SKIP_MESSAGES,
  type FinalizeQaSetupWire,
} from '../../shared/utils/finalizeQa.js';
import { checkFinalizeQaSetup } from './qa-gate-policy.js';
import { readQaSetupFiles } from './qa-setup-files.js';

/** A commit and the repository or worktree that holds it. */
export interface QaSetupCommit {
  repoPath: string;
  branch: string | null;
  headSha: string;
}

/** Null when the project has no readable repo. */
export async function defaultBranchCommit(project: Project): Promise<QaSetupCommit | null> {
  const history = await resolveDefaultBranchHistory(project);
  return (
    history && {
      repoPath: history.repoPath,
      branch: history.defaultBranch,
      headSha: history.headSha,
    }
  );
}

export interface FinalizeQaSetupReading {
  setup: FinalizeQaSetupWire;
  /** The `preview:` stack, when the project has one. */
  preview: PreviewConfig | null;
}

export async function readFinalizeQaSetup(
  project: Project,
  commit: QaSetupCommit | null,
  org: DbHandle,
): Promise<FinalizeQaSetupReading> {
  let probe: PreviewConfigProbe;
  let preview: PreviewConfig | null = null;
  let configError: string | null = null;
  try {
    // Saved Deployments settings need no commit, so they count without a repo.
    const found = commit
      ? await readPreviewConfigAtSha(project, commit.headSha, commit.repoPath, org)
      : (await loadStoredDeployConfig(project.id, org))?.preview;
    preview = found ?? null;
    probe = found ? 'present' : found === null ? 'absent' : 'unresolved';
  } catch (err) {
    probe = 'unresolved';
    if (err instanceof DeployConfigError) configError = err.message;
    console.warn(
      `[finalize-qa] project=${project.id}: preview settings unreadable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const { environment, gaps } = checkFinalizeQaSetup({
    project,
    previewConfig: probe,
    qaAgent: findProjectQaAgent(project),
  });
  return {
    setup: {
      branch: commit?.branch ?? null,
      environment,
      gaps: gaps.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
      configError,
    },
    preview,
  };
}

/**
 * Whether the project's QA environment holds data like production's. Only the
 * project can say so: row counts do not show where data came from.
 */
export function hasProductionLikeData(project: Pick<Project, 'finalizeQa'>): boolean {
  return project.finalizeQa?.productionLikeData === true;
}

const FILES_KEPT = 50;
const setupFiles = new Map<string, ReturnType<typeof readQaSetupFiles>>();

/** {@link readQaSetupFiles}, once per commit and config: neither changes, and clients poll. */
function setupFilesOf(
  commit: QaSetupCommit,
  config: Parameters<typeof readQaSetupFiles>[1],
): ReturnType<typeof readQaSetupFiles> {
  const key = JSON.stringify([commit.repoPath, commit.headSha, config]);
  let files = setupFiles.get(key);
  if (!files) {
    files = readQaSetupFiles(commit, config);
    setupFiles.set(key, files);
    // A failure is not an answer.
    files.catch(() => setupFiles.delete(key));
    if (setupFiles.size > FILES_KEPT) setupFiles.delete(setupFiles.keys().next().value!);
  }
  return files;
}

/** Names of the stored project secrets the environment is started with. */
function secretNames(project: Project, { setup, preview }: FinalizeQaSetupReading): string[] {
  if (setup.environment === 'preview') return preview?.secrets ?? [];
  const keys: unknown = project.prEnv?.devServer?.secretKeys;
  return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
}

/**
 * Identifies everything a readiness result depends on besides the app's code:
 * what boots and how, down to the content of its compose files and seed
 * scripts, the stored values it starts with, the test accounts, and the data
 * setting. A commit that only changes the app leaves it the same.
 */
export async function qaSetupFingerprint(
  project: Project,
  reading: FinalizeQaSetupReading,
  commit: QaSetupCommit | null,
  org: DbHandle,
): Promise<string> {
  const { setup, preview } = reading;
  const devServer = project.prEnv?.devServer ?? null;
  const config = setup.environment === 'preview' ? preview : devServer;
  // What cannot be read cannot be shown to be the same.
  const files =
    commit && setup.environment
      ? await setupFilesOf(
          commit,
          setup.environment === 'preview' && preview ? { preview } : { devServer },
        ).catch((err: unknown) => {
          console.warn(`[finalize-qa] project=${project.id}: setup files unreadable:`, err);
          return 'unreadable';
        })
      : [];
  const parts = withDbHandle(org, () => [
    setup.environment,
    config,
    files,
    projectSecretsFingerprint(project.id, secretNames(project, reading)),
    qaAccountsFingerprint(project.id, 'finalize'),
    hasProductionLikeData(project),
  ]);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
