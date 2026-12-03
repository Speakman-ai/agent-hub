/**
 * Push a desktop-run session's branch for the Finalize hand-off.
 *
 * The local server has already checked the session folder (committed, on a
 * branch) and names the commit. Main pushes exactly that commit to the
 * branch's name on the target, so a commit made after the check is not
 * shipped by accident:
 *
 * - `hub`: the Hub's own git host, with the stored `ahub_` key passed for
 *   this one command through GIT_CONFIG_COUNT env (see `gitAuthEnv`). It never
 *   lands in `.git/config`, argv, or the error text sent to the Hub.
 * - `origin`: the folder's `origin` remote with the user's own git setup, for
 *   a project the Hub does not host. The Hub key is not sent there.
 */
import path from 'path';
import { gitAuthEnv, hubProjectCloneUrl, redactSecret, type SpawnGit } from './hub-repo-clone.js';
import type { PushTarget } from '../shared/utils/desktopRunnerProtocol.js';

export interface SessionBranchPushRequest {
  hubUrl: string;
  projectId: string;
  target: PushTarget;
  /** The session folder (local path; stays on this machine). */
  cwd: string;
  branch: string;
  headSha: string;
  /** The default and base branches; never pushed to. */
  protectedBranches: string[];
}

export interface SessionBranchPushDeps {
  spawnGit: SpawnGit;
  /** The stored personal key for a Hub. Throws when there is none. */
  getKey(hubUrl: string): string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export type SessionBranchPushResult = { ok: true } | { ok: false; error: string };

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// A leading '-' would read as an option; ':' or whitespace would change the refspec.
const BRANCH_RE = /^(?!-)[^\s:~^?*[\\]+$/;

/** The last few non-empty stderr lines, which is where git says why a push failed. */
function gitReason(stderr: string): string {
  const lines = stderr
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-3).join(' ') || 'git push failed';
}

export async function pushSessionBranch(
  deps: SessionBranchPushDeps,
  req: SessionBranchPushRequest,
): Promise<SessionBranchPushResult> {
  if (!SHA_RE.test(req.headSha) || !BRANCH_RE.test(req.branch)) {
    return { ok: false, error: 'The branch or commit to push is not valid.' };
  }
  // The local server checked this too; the push is the step that cannot be undone.
  if (req.protectedBranches.length === 0 || req.protectedBranches.includes(req.branch)) {
    return {
      ok: false,
      error: `Refusing to push to ${req.branch}: Finalize never pushes to the default or base branch.`,
    };
  }
  let remote: string;
  let authEnv: Record<string, string>;
  let secret = '';
  if (req.target === 'hub') {
    const url = hubProjectCloneUrl(req.hubUrl, req.projectId);
    if (!url) return { ok: false, error: `${req.hubUrl} is not a Hub URL this app can push to.` };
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
  const args = ['push', '--porcelain', remote, `${req.headSha}:refs/heads/${req.branch}`];
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outcome = await new Promise<{ code: number | null; stderr: string; error?: string }>(
    (resolve) => {
      let stderr = '';
      let settled = false;
      const done = (r: { code: number | null; stderr: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      let child: ReturnType<SpawnGit>;
      try {
        child = deps.spawnGit(args, { cwd: req.cwd, env: { ...deps.env, ...authEnv } });
      } catch (err) {
        resolve({ code: null, stderr: '', error: (err as Error)?.message || 'git did not start' });
        return;
      }
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        done({ code: null, stderr, error: `git push took longer than ${timeoutMs / 1000} s` });
      }, timeoutMs);
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < 64 * 1024) stderr += String(chunk);
      });
      child.on('error', (err) => done({ code: null, stderr, error: err.message }));
      child.on('close', (code) => done({ code, stderr }));
    },
  );
  if (outcome.code === 0) return { ok: true };
  const where = req.target === 'hub' ? 'the Hub' : 'origin';
  const detail = redactSecret(outcome.error ?? gitReason(outcome.stderr), secret)
    .split(req.cwd)
    .join(path.basename(req.cwd));
  return { ok: false, error: `Could not push ${req.branch} to ${where}: ${detail}` };
}
