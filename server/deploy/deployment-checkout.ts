import { existsSync } from 'fs';
import { mkdir, mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Project } from '../types.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import { execGit } from '../git-exec.js';
import { isFullSha } from '../native-pr/git-read.js';
import { createShaMemo } from '../native-pr/sha-memo.js';

export class DeploymentCheckoutError extends Error {
  readonly reason: 'no_workspace' | 'git_error';
  constructor(reason: DeploymentCheckoutError['reason'], message: string) {
    super(message);
    this.name = 'DeploymentCheckoutError';
    this.reason = reason;
  }
}

/** The repository deployments are checked out from. Null when the project has none. */
export function projectWorkspace(project: Project): string | null {
  if (project.gitHost === 'agenthub') {
    const hostedRepo = gitHostRepoPath(project.id);
    if (existsSync(path.join(hostedRepo, 'HEAD'))) return hostedRepo;
  }
  const candidate = project.cwd || project.ahw;
  return typeof candidate === 'string' && candidate.trim() ? candidate : null;
}

async function git(args: string[], cwd?: string, timeout = 60_000): Promise<string> {
  const { stdout } = await execGit(args, {
    cwd,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout.trim();
}

/** Repo-relative path of the deploy manifest read by the config endpoints. */
const DEPLOY_YAML_REL_PATH = '.agent-hub/deploy.yaml';

/**
 * `git show <ref>:<path>` failed because the blob is absent at that ref — the
 * repo has no commits yet, or the file simply isn't tracked at `ref`. All of
 * these mean "no deploy config here", which the caller maps to a not-found /
 * empty config, exactly as a clone-then-ENOENT did before.
 */
function isMissingBlobError(err: unknown): boolean {
  const stderr = String((err as { stderr?: unknown })?.stderr ?? '');
  return (
    /does not exist in/.test(stderr) ||
    /exists on disk, but not in/.test(stderr) ||
    /invalid object name/.test(stderr) ||
    /bad revision/.test(stderr) ||
    /unknown revision/.test(stderr) ||
    /not a valid object name/.test(stderr)
  );
}

/**
 * Read `.agent-hub/deploy.yaml` at `ref` WITHOUT materializing a working
 * checkout. The read-only config endpoints only need the file's contents at a
 * ref, so the full `git clone --no-hardlinks` in {@link prepareDeploymentCheckout}
 * is pure waste — on a large hosted repo (~141 MB) it ran
 * ~11 s and, under load, blew past the 60 s timeout, hanging the Deployments
 * page. A direct `git show <ref>:<path>` reads a single object (sub-100 ms).
 *
 * Returns the raw YAML, or `null` when the file does not exist at that ref.
 * Unlike {@link git}, the content is returned untrimmed so the parser sees the
 * file byte-for-byte. Throws {@link DeploymentCheckoutError} for a missing
 * workspace or an unexpected git failure.
 */
export async function readDeployYamlAtRef(args: {
  project: Project;
  ref: string;
}): Promise<string | null> {
  const source = projectWorkspace(args.project);
  if (!source) {
    throw new DeploymentCheckoutError('no_workspace', 'Project has no workspace configured.');
  }
  const spec = `${args.ref}:${DEPLOY_YAML_REL_PATH}`;
  try {
    // `-C <source>` works for both a bare hosted repo (source IS the git dir)
    // and a normal working checkout (git discovers `.git`).
    const { stdout } = await execGit(['-C', source, 'show', spec], {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    if (isMissingBlobError(err)) return null;
    const detail = err instanceof Error ? err.message : String(err);
    throw new DeploymentCheckoutError('git_error', `Could not read ${spec}: ${detail}`);
  }
}

export type DeployYamlAtCommit = { kind: 'present'; raw: string } | { kind: 'absent' };

/**
 * Read `.agent-hub/deploy.yaml` at one commit, telling a missing file apart
 * from a git read that failed. `absent` is returned only when git completed a
 * listing of that commit's tree without the file; a commit this workspace does
 * not have (after one fetch), or any other git failure, throws
 * {@link DeploymentCheckoutError}. Callers that treat `absent` as final rely
 * on that split: {@link readDeployYamlAtRef} maps an unknown revision to
 * "no config", which is only safe for read-only display.
 *
 * `sourcePath` reads from that worktree instead of the project workspace (an
 * unpushed session commit exists only there). It is never fetched into.
 */
export async function readDeployYamlAtCommit(args: {
  project: Project;
  sha: string;
  sourcePath?: string;
}): Promise<DeployYamlAtCommit> {
  const source = args.sourcePath ?? projectWorkspace(args.project);
  if (!source) {
    throw new DeploymentCheckoutError('no_workspace', 'Project has no workspace configured.');
  }
  const read = () => readDeployYamlFrom(source, args);
  return isFullSha(args.sha) ? deployYamlMemo.get([source, args.sha], read) : read();
}

/** Both answers are final for a commit; anything uncertain throws and is not kept. */
const deployYamlMemo = createShaMemo<DeployYamlAtCommit>({
  sizeOf: (at) => (at.kind === 'present' ? at.raw.length : 0),
  maxSize: 8 * 1024 * 1024,
});

async function readDeployYamlFrom(
  source: string,
  args: { sha: string; sourcePath?: string },
): Promise<DeployYamlAtCommit> {
  const commit = `${args.sha}^{commit}`;
  const hasCommit = async (): Promise<boolean> => {
    try {
      await git(['-C', source, 'cat-file', '-e', commit]);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await hasCommit())) {
    if (!args.sourcePath) {
      try {
        await git(['-C', source, 'fetch', '--quiet', 'origin']);
      } catch {
        /* a failed fetch leaves the commit unknown; reported below */
      }
    }
    if (!(await hasCommit())) {
      throw new DeploymentCheckoutError(
        'git_error',
        `Commit ${args.sha} is not in the ${args.sourcePath ? 'session worktree' : 'project workspace yet'}.`,
      );
    }
  }
  let listing: string;
  try {
    listing = await git([
      '-C',
      source,
      'ls-tree',
      '--name-only',
      args.sha,
      '--',
      DEPLOY_YAML_REL_PATH,
    ]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DeploymentCheckoutError('git_error', `Could not list ${args.sha}: ${detail}`);
  }
  if (!listing.split('\n').includes(DEPLOY_YAML_REL_PATH)) return { kind: 'absent' };
  try {
    const { stdout } = await execGit(
      ['-C', source, 'show', `${args.sha}:${DEPLOY_YAML_REL_PATH}`],
      { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
    );
    return { kind: 'present', raw: stdout };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DeploymentCheckoutError(
      'git_error',
      `Could not read ${args.sha}:${DEPLOY_YAML_REL_PATH}: ${detail}`,
    );
  }
}

/**
 * Materialize `ref` into an isolated detached checkout without mutating the
 * project's primary workspace. The caller owns the returned directory: gated
 * deployments retain it only while awaiting approval, and the orchestrator
 * removes REST-owned checkouts once the deployment is terminal or cancelled.
 */
export async function prepareDeploymentCheckout(args: {
  project: Project;
  ref: string;
  /** Clone here instead of a fresh temp dir. Must not exist yet. */
  destDir?: string;
  /**
   * Clone this worktree instead of the project workspace. Only committed
   * content comes along, so its uncommitted edits never reach the checkout.
   */
  sourcePath?: string;
}): Promise<{ worktreePath: string; resolvedRef: string }> {
  const source = args.sourcePath ?? projectWorkspace(args.project);
  if (!source) {
    throw new DeploymentCheckoutError('no_workspace', 'Project has no workspace configured.');
  }
  const timeout = args.sourcePath ? 180_000 : undefined;

  let dest: string;
  if (args.destDir) {
    await mkdir(path.dirname(args.destDir), { recursive: true });
    dest = args.destDir;
  } else {
    dest = await mkdtemp(path.join(os.tmpdir(), `agent-hub-deploy-${args.project.id}-`));
  }
  try {
    await git(['clone', '--quiet', '--no-hardlinks', source, dest], undefined, timeout);
    await git(['checkout', '--quiet', '--detach', args.ref], dest, timeout);
    const resolvedRef = await git(['rev-parse', 'HEAD'], dest);
    if (!resolvedRef) throw new Error('empty rev-parse output');
    return { worktreePath: dest, resolvedRef };
  } catch (err) {
    await rm(dest, { recursive: true, force: true });
    const detail = err instanceof Error ? err.message : String(err);
    throw new DeploymentCheckoutError(
      'git_error',
      `Could not materialize deployment ref "${args.ref}": ${detail}`,
    );
  }
}
