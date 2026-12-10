/**
 * Fetch the branch of a session moving from the Hub to this machine.
 *
 * The Hub pushed the session's branch and names its commit. Main fetches it
 * into the linked repo as a local branch of the same name, so the session's
 * first turn here opens its worktree on it:
 *
 * - `hub`: the Hub's own git host, with the stored `ahub_` key passed for
 *   this one command through GIT_CONFIG_COUNT env (see `gitAuthEnv`). It never
 *   lands in `.git/config`, argv, or the error text sent to the Hub.
 * - `origin`: the folder's `origin` remote with the user's own git setup.
 *
 * The fetch is not forced: a local branch of that name that has commits the
 * Hub's branch lacks is left alone and the move fails, instead of losing them.
 */
import path from 'path';
import { gitAuthEnv, hubProjectCloneUrl, redactSecret, type SpawnGit } from './hub-repo-clone.js';
import type { PushTarget } from '../shared/utils/desktopRunnerProtocol.js';

export interface SessionBranchFetchRequest {
  hubUrl: string;
  projectId: string;
  target: PushTarget;
  /** The linked repo (local path; stays on this machine). */
  cwd: string;
  branch: string;
  headSha: string;
}

export interface SessionBranchFetchDeps {
  spawnGit: SpawnGit;
  /** The stored personal key for a Hub. Throws when there is none. */
  getKey(hubUrl: string): string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export type SessionBranchFetchResult = { ok: true } | { ok: false; error: string };

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// A leading '-' would read as an option; ':' or whitespace would change the refspec.
const BRANCH_RE = /^(?!-)[^\s:~^?*[\\]+$/;

function gitReason(stderr: string, fallback: string): string {
  const lines = stderr
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-3).join(' ') || fallback;
}

function run(
  deps: SessionBranchFetchDeps,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (r: { code: number | null; stdout: string; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<SpawnGit>;
    try {
      child = deps.spawnGit(args, { cwd, env });
    } catch (err) {
      resolve({
        code: null,
        stdout: '',
        stderr: '',
        error: (err as Error)?.message || 'git did not start',
      });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done({ code: null, stdout, stderr, error: `git took longer than ${timeoutMs / 1000} s` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += String(chunk);
    });
    child.on('error', (err) => done({ code: null, stdout, stderr, error: err.message }));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

export async function fetchSessionBranch(
  deps: SessionBranchFetchDeps,
  req: SessionBranchFetchRequest,
): Promise<SessionBranchFetchResult> {
  if (!SHA_RE.test(req.headSha) || !BRANCH_RE.test(req.branch)) {
    return { ok: false, error: 'The branch or commit to fetch is not valid.' };
  }
  let remote: string;
  let authEnv: Record<string, string>;
  let secret = '';
  if (req.target === 'hub') {
    const url = hubProjectCloneUrl(req.hubUrl, req.projectId);
    if (!url)
      return { ok: false, error: `${req.hubUrl} is not a Hub URL this app can fetch from.` };
    try {
      secret = deps.getKey(req.hubUrl);
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'No key is stored for that Hub.' };
    }
    if (!secret) return { ok: false, error: 'No key is stored for that Hub. Sign in again.' };
    remote = url;
    authEnv = gitAuthEnv(url, secret);
  } else {
    remote = 'origin';
    authEnv = { GIT_TERMINAL_PROMPT: '0' };
  }
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = { ...deps.env, ...authEnv };
  const clean = (text: string) =>
    redactSecret(text, secret).split(req.cwd).join(path.basename(req.cwd));
  const where = req.target === 'hub' ? 'the Hub' : 'origin';

  const fetched = await run(
    deps,
    ['fetch', '--no-tags', remote, `refs/heads/${req.branch}:refs/heads/${req.branch}`],
    req.cwd,
    env,
    timeoutMs,
  );
  if (fetched.code !== 0) {
    const detail = clean(fetched.error ?? gitReason(fetched.stderr, 'git fetch failed'));
    return { ok: false, error: `Could not fetch ${req.branch} from ${where}: ${detail}` };
  }
  const head = await run(
    deps,
    ['rev-parse', '--verify', `refs/heads/${req.branch}`],
    req.cwd,
    { ...deps.env, GIT_TERMINAL_PROMPT: '0' },
    30_000,
  );
  const sha = head.code === 0 ? head.stdout.trim() : '';
  if (sha !== req.headSha) {
    return {
      ok: false,
      error: `${req.branch} here is at ${sha.slice(0, 12) || 'no commit'}, not ${req.headSha.slice(0, 12)}. The branch moved on ${where}; try again.`,
    };
  }
  return { ok: true };
}
