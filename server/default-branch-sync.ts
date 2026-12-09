/**
 * Keeps a desktop project's local default branch current with its remote
 * (`Project.syncDefaultBranch`). Every tick asks the remote for its default
 * branch head and, when it moved, fetches it and fast-forwards the local
 * branch. It never discards work: a branch with commits the remote lacks, a
 * checked-out tree with uncommitted changes, or a merge or rebase in progress
 * is left alone and reported.
 *
 * GitHub (or any other) remotes use the person's own git setup. A remote that
 * is the Hub repo of the project's link gets the saved Remote Hub key for the
 * one command, never in the remote URL or `.git/config`.
 *
 * Runs only on the local desktop server; a hosted Hub never writes to a
 * project folder this way.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isLocalBundledServer } from './local-mode.js';
import { parseSymrefHead } from './git-host/origin-mirror.js';
import { getRemoteHubCredential } from './remote-hubs.js';
import { gitRemoteKey, hubProjectGitUrl } from './remote-project-link.js';
import type { BroadcastFn, Project } from './types.js';

const execFileP = promisify(execFile);

export const DEFAULT_BRANCH_SYNC_INTERVAL_MS = 2 * 60_000;
const NETWORK_TIMEOUT_MS = 2 * 60_000;
const LOCAL_TIMEOUT_MS = 30_000;

export type DefaultBranchSyncStatus =
  | 'updated'
  | 'up_to_date'
  | 'skipped'
  | 'diverged'
  | 'dirty'
  | 'busy'
  | 'error';

export interface DefaultBranchSyncResult {
  status: DefaultBranchSyncStatus;
  /** Plain-language reason shown under the settings toggle. */
  message: string;
  remote?: string;
  branch?: string;
  beforeSha?: string | null;
  afterSha?: string;
  checkedAt: string;
}

export type GitRunner = (
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<string>;

export interface DefaultBranchSyncDeps {
  runGit?: GitRunner;
  /** Test seam for the saved Remote Hub key. */
  hubKey?: (hubUrl: string) => Promise<string>;
  now?: () => Date;
}

const defaultRunGit: GitRunner = async (args, opts) => {
  const { stdout } = await execFileP('git', args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
};

/** Whether this server keeps the project's default branch current. */
export function syncsDefaultBranch(project: Project | null | undefined): boolean {
  return isLocalBundledServer() && project?.syncDefaultBranch === true && !!project.cwd?.trim();
}

function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join('***') : text;
}

function errorText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown };
  const raw = (typeof e?.stderr === 'string' && e.stderr.trim()) || String(e?.message ?? err);
  return raw.split('\n').slice(0, 3).join(' ').trim();
}

/**
 * Git env for the remote: the person's own setup, never prompting, plus the
 * Remote Hub key when the remote is the linked Hub repo.
 */
async function remoteEnv(
  project: Project,
  remoteUrl: string,
  deps: DefaultBranchSyncDeps,
): Promise<{ env: NodeJS.ProcessEnv; secret: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const link = project.remoteLink;
  if (!link?.hubUrl || !link.projectId || link.source === 'github') return { env, secret: '' };
  const hubRepo = hubProjectGitUrl(link.hubUrl, link.projectId);
  if (gitRemoteKey(remoteUrl) !== gitRemoteKey(hubRepo)) return { env, secret: '' };
  const key = await (deps.hubKey ?? (async (url) => (await getRemoteHubCredential(url)).key))(
    link.hubUrl,
  );
  // Append after any GIT_CONFIG_* entries already in the environment.
  const index = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  return {
    env: {
      ...env,
      GIT_CONFIG_COUNT: String(index + 1),
      [`GIT_CONFIG_KEY_${index}`]: `http.${remoteUrl}.extraHeader`,
      [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Bearer ${key}`,
    },
    secret: key,
  };
}

/** The worktree path that has `refs/heads/<branch>` checked out, if any. */
function worktreeWithBranch(porcelain: string, branch: string): string | null {
  let current: string | null = null;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && current) return current;
  }
  return null;
}

function worktreePaths(porcelain: string): string[] {
  return porcelain
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

/**
 * A worktree whose rebase will write `branch`. During a rebase HEAD is
 * detached, so the worktree list does not name the branch; git keeps it in
 * `head-name` (and branches moved by `--update-refs` in `update-refs`) and
 * expects each to still sit at its old tip when the rebase finishes.
 */
async function worktreeRebasingBranch(
  run: GitRunner,
  paths: string[],
  branch: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  for (const wt of paths) {
    if (!existsSync(wt)) continue;
    const gitDir = await run(['rev-parse', '--absolute-git-dir'], {
      cwd: wt,
      env,
      timeoutMs: LOCAL_TIMEOUT_MS,
    });
    const ref = `refs/heads/${branch}`;
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const headName = path.join(gitDir, dir, 'head-name');
      if (existsSync(headName) && readFileSync(headName, 'utf8').trim() === ref) return wt;
      const updateRefs = path.join(gitDir, dir, 'update-refs');
      if (existsSync(updateRefs) && readFileSync(updateRefs, 'utf8').split('\n').includes(ref)) {
        return wt;
      }
    }
  }
  return null;
}

async function operationInProgress(run: GitRunner, cwd: string, env: NodeJS.ProcessEnv) {
  const gitDir = await run(['rev-parse', '--absolute-git-dir'], {
    cwd,
    env,
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  return ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply'].some(
    (name) => existsSync(path.join(gitDir, name)),
  );
}

/** One sync of the project's local default branch. Never throws. */
export async function syncProjectDefaultBranch(
  project: Project,
  deps: DefaultBranchSyncDeps = {},
): Promise<DefaultBranchSyncResult> {
  const run = deps.runGit ?? defaultRunGit;
  const checkedAt = (deps.now?.() ?? new Date()).toISOString();
  const cwd = project.cwd?.trim();
  const result = (r: Omit<DefaultBranchSyncResult, 'checkedAt'>): DefaultBranchSyncResult => ({
    ...r,
    checkedAt,
  });
  if (!cwd || !existsSync(cwd)) {
    return result({ status: 'skipped', message: 'The project folder does not exist.' });
  }
  const remote = project.remoteLink?.gitRemoteName?.trim() || 'origin';
  const localEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const local = (args: string[], at = cwd) =>
    run(args, { cwd: at, env: localEnv, timeoutMs: LOCAL_TIMEOUT_MS });

  let remoteUrl: string;
  try {
    remoteUrl = await local(['remote', 'get-url', remote]);
  } catch {
    return result({
      status: 'skipped',
      remote,
      message: `The project folder is not a git checkout with a "${remote}" remote.`,
    });
  }

  let secret = '';
  try {
    const auth = await remoteEnv(project, remoteUrl, deps);
    secret = auth.secret;
    const net = (args: string[]) =>
      run(args, { cwd, env: auth.env, timeoutMs: NETWORK_TIMEOUT_MS });

    const head = parseSymrefHead(await net(['ls-remote', '--symref', remote, 'HEAD']));
    if (!head) {
      return result({
        status: 'skipped',
        remote,
        message: `${remote} did not report a default branch.`,
      });
    }
    const { branch, sha } = head;
    const localRef = `refs/heads/${branch}`;
    const beforeSha = await local(['rev-parse', '--verify', '--quiet', localRef]).catch(() => null);
    if (!beforeSha) {
      return result({
        status: 'skipped',
        remote,
        branch,
        message: `There is no local ${branch} branch to update.`,
      });
    }
    if (beforeSha === sha) {
      return result({
        status: 'up_to_date',
        remote,
        branch,
        beforeSha,
        afterSha: sha,
        message: `${branch} matches ${remote}.`,
      });
    }

    await net(['fetch', '--quiet', remote, `+${localRef}:refs/remotes/${remote}/${branch}`]);
    const target = await local(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}`]);
    if (target === beforeSha) {
      return result({
        status: 'up_to_date',
        remote,
        branch,
        beforeSha,
        afterSha: target,
        message: `${branch} matches ${remote}.`,
      });
    }
    const fastForward = await local(['merge-base', '--is-ancestor', beforeSha, target])
      .then(() => true)
      .catch(() => false);
    if (!fastForward) {
      return result({
        status: 'diverged',
        remote,
        branch,
        beforeSha,
        message: `Local ${branch} has commits that are not on ${remote}, so it was left alone.`,
      });
    }

    const porcelain = await local(['worktree', 'list', '--porcelain']);
    if (await worktreeRebasingBranch(run, worktreePaths(porcelain), branch, localEnv)) {
      return result({
        status: 'busy',
        remote,
        branch,
        beforeSha,
        message: `${branch} is being rebased, so it was not updated.`,
      });
    }
    const checkedOutAt = worktreeWithBranch(porcelain, branch);
    if (!checkedOutAt) {
      await local([
        'update-ref',
        '-m',
        'agent-hub: sync default branch',
        localRef,
        target,
        beforeSha,
      ]);
    } else {
      if (await operationInProgress(run, checkedOutAt, localEnv)) {
        return result({
          status: 'busy',
          remote,
          branch,
          beforeSha,
          message: `A merge or rebase is in progress where ${branch} is checked out.`,
        });
      }
      const changes = await local(['status', '--porcelain', '--untracked-files=all'], checkedOutAt);
      if (changes) {
        return result({
          status: 'dirty',
          remote,
          branch,
          beforeSha,
          message: `${branch} is checked out with uncommitted changes, so it was not updated.`,
        });
      }
      // Ignored files are not in status, and merge overwrites them by default.
      await local(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', target], checkedOutAt);
    }
    return result({
      status: 'updated',
      remote,
      branch,
      beforeSha,
      afterSha: target,
      message: `Fast-forwarded ${branch} to ${remote} (${target.slice(0, 8)}).`,
    });
  } catch (err) {
    return result({
      status: 'error',
      remote,
      message: redact(errorText(err), secret) || 'git failed',
    });
  }
}

export interface DefaultBranchSyncer {
  /** Sync one project now; joins a sync already running for it. */
  sync: (project: Project) => Promise<DefaultBranchSyncResult>;
  /** Sync every project that has the setting on, one at a time. */
  tick: () => Promise<void>;
  last: (projectId: string) => DefaultBranchSyncResult | null;
}

export function createDefaultBranchSyncer(
  opts: {
    getProjects: () => Project[];
    broadcast?: BroadcastFn;
  } & DefaultBranchSyncDeps,
): DefaultBranchSyncer {
  const lastResults = new Map<string, DefaultBranchSyncResult>();
  const running = new Map<string, Promise<DefaultBranchSyncResult>>();

  const sync = (project: Project): Promise<DefaultBranchSyncResult> => {
    const inFlight = running.get(project.id);
    if (inFlight) return inFlight;
    const p = syncProjectDefaultBranch(project, opts)
      .then((r) => {
        lastResults.set(project.id, r);
        if (r.status === 'updated') console.log(`[DefaultBranchSync] ${project.id}: ${r.message}`);
        else if (r.status === 'error')
          console.warn(`[DefaultBranchSync] ${project.id}: ${r.message}`);
        opts.broadcast?.({ type: 'default_branch_sync', projectId: project.id, result: r });
        return r;
      })
      .finally(() => running.delete(project.id));
    running.set(project.id, p);
    return p;
  };

  return {
    sync,
    tick: async () => {
      for (const project of opts.getProjects().filter(syncsDefaultBranch)) await sync(project);
    },
    last: (projectId) => lastResults.get(projectId) ?? null,
  };
}

let active: DefaultBranchSyncer | null = null;

/** The running syncer, or null when this server does not sync (hosted Hub, tests). */
export function getDefaultBranchSyncer(): DefaultBranchSyncer | null {
  return active;
}

export function startDefaultBranchSyncer(opts: {
  getProjects: () => Project[];
  broadcast?: BroadcastFn;
  intervalMs?: number;
}): DefaultBranchSyncer {
  if (active) return active;
  const syncer = createDefaultBranchSyncer(opts);
  const timer = setInterval(
    () => void syncer.tick(),
    opts.intervalMs ?? DEFAULT_BRANCH_SYNC_INTERVAL_MS,
  );
  timer.unref?.();
  void syncer.tick();
  active = syncer;
  return syncer;
}
