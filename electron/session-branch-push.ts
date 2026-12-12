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
 *
 * A rebase on the machine rewrites commits the move here already put on the
 * branch, so a plain push is rejected. The push is then repeated with a
 * lease on the target's tip, but only when that tip is in the branch's own
 * reflog (the `--force-if-includes` rule, which needs a tracking ref the Hub
 * URL does not have).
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

/**
 * Why a push failed. With `--porcelain`, git writes each ref's status to
 * stdout (`!<TAB>src:dst<TAB>[rejected] (non-fast-forward)`), so that comes
 * first, then the last stderr lines. `hint:` lines are advice that would
 * push the reason itself out.
 */
function gitReason(outcome: { stdout: string; stderr: string }): string {
  const status = refStatus(outcome.stdout);
  const lines = outcome.stderr
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('hint:'));
  return [status, ...lines.slice(-3)].filter(Boolean).join(' ') || 'git push failed';
}

/** The summary of each refused ref in `git push --porcelain` output. */
function refStatus(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith('!'))
    .map((l) => l.split('\t').pop()?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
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
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = (args: string[]) =>
    runGit(deps, args, { cwd: req.cwd, env: { ...deps.env, ...authEnv } }, timeoutMs);
  const ref = `refs/heads/${req.branch}`;
  let outcome = await run(['push', '--porcelain', remote, `${req.headSha}:${ref}`]);
  if (outcome.code !== 0 && REJECTED_RE.test(refStatus(outcome.stdout))) {
    // A rebase in this folder rewrote commits the branch on the target
    // already has (the move here pushed them). Overwrite only a tip this
    // folder's branch once pointed at, as `--force-if-includes` would:
    // commits it never had stay refused.
    const listed = await run(['ls-remote', remote, ref]);
    const remoteTip = listed.code === 0 ? listed.stdout.trim().split(/\s+/)[0] : '';
    if (SHA_RE.test(remoteTip) && (await branchOnceHad(run, ref, remoteTip))) {
      outcome = await run([
        'push',
        '--porcelain',
        `--force-with-lease=${ref}:${remoteTip}`,
        remote,
        `${req.headSha}:${ref}`,
      ]);
    } else if (SHA_RE.test(remoteTip)) {
      const where = req.target === 'hub' ? 'the Hub' : 'origin';
      return {
        ok: false,
        error: `${req.branch} on ${where} has commits this folder never had. Bring them in (git pull --rebase), then start Finalize again.`,
      };
    }
  }
  if (outcome.code === 0) return { ok: true };
  const where = req.target === 'hub' ? 'the Hub' : 'origin';
  const detail = redactSecret(outcome.error ?? gitReason(outcome), secret)
    .split(req.cwd)
    .join(path.basename(req.cwd));
  return { ok: false, error: `Could not push ${req.branch} to ${where}: ${detail}` };
}

const REJECTED_RE = /\(non-fast-forward\)|\(fetch first\)|\[rejected\]/;

/** True when the local branch's reflog holds `sha`: this folder once had that commit as its tip. */
async function branchOnceHad(
  run: (args: string[]) => Promise<GitOutcome>,
  ref: string,
  sha: string,
): Promise<boolean> {
  const log = await run(['reflog', 'show', '--format=%H', ref, '--']);
  if (log.code !== 0) return false;
  return log.stdout.split(/\s+/).includes(sha);
}

interface GitOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runGit(
  deps: SessionBranchPushDeps,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
  timeoutMs: number,
): Promise<GitOutcome> {
  return new Promise<GitOutcome>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (r: Omit<GitOutcome, 'stdout' | 'stderr'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, stdout, stderr });
    };
    let child: ReturnType<SpawnGit>;
    try {
      child = deps.spawnGit(args, opts);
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
      done({ code: null, error: `git ${args[0]} took longer than ${timeoutMs / 1000} s` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 1024 * 1024) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += String(chunk);
    });
    child.on('error', (err) => done({ code: null, error: err.message }));
    child.on('close', (code) => done({ code }));
  });
}
