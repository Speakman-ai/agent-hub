/**
 * Clone a remote Hub project's repo onto this machine, for the first local
 * session of a project that has no linked folder yet.
 *
 * A Hub-hosted repo is cloned with the user's `ahub_` key, but only for the
 * one git command: it goes in through GIT_CONFIG_COUNT env vars as an
 * `http.<url>.extraHeader`, so it never lands in `.git/config`, the remote
 * URL, argv, or any error text this returns.
 *
 * A repo that lives only on GitHub is cloned with the user's own git setup
 * (credential helper, gh, SSH agent). The Hub key is never sent to GitHub.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs';
import path from 'path';
import { normalizeRemoteBase } from './remote-connection-probe.js';

/** The git URL a Hub serves a project's hosted repo on (mirrors the server). */
export function hubProjectCloneUrl(hubUrl: string, projectId: string): string | null {
  const base = normalizeRemoteBase(hubUrl);
  if (!base) return null;
  return `${base}/git/${encodeURIComponent(projectId)}.git`;
}

/** Folder name for a clone: the project id, safe on every OS. */
export function cloneFolderName(projectId: string): string {
  const name = projectId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '');
  return name || 'project';
}

/**
 * Env that hands git the key for this command only. The header is scoped to
 * the clone URL so a redirect to another host does not receive it.
 */
export function gitAuthEnv(cloneUrl: string, key: string): Record<string, string> {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${cloneUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${key}`,
  };
}

/** Last non-empty line of git's progress output (it rewrites lines with \r). */
export function lastProgressLine(text: string): string | null {
  const lines = text
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

export function redactSecret(text: string, secret: string): string {
  let out = text.replace(/Authorization:\s*\S+(\s+\S+)?/gi, 'Authorization: [redacted]');
  if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

export interface GitChildLike {
  /** Present when the caller piped stdout. */
  stdout?: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type SpawnGit = (
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
) => GitChildLike;

export interface CloneRequest {
  hubUrl: string;
  projectId: string;
  /** Folder the clone goes into, as `<parent>/<project id>`. */
  parent: string;
  key: string;
  onProgress?: (line: string) => void;
}

export type CloneResult = { ok: true; path: string } | { ok: false; error: string };

export interface CloneDeps {
  spawnGit: SpawnGit;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** How long a stopped git gets to exit before SIGKILL, and again after it. */
  killGraceMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_KILL_GRACE_MS = 5_000;

type CloneOutcome = { ok: true } | { ok: false; detail: string; stillRunning?: boolean };

function isEmptyDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function clearDir(dir: string, existedBefore: boolean) {
  try {
    if (!existedBefore) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    for (const entry of readdirSync(dir)) {
      rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  } catch {
    // Best effort: the error the user sees is the clone failure.
  }
}

export async function cloneHubRepo(deps: CloneDeps, req: CloneRequest): Promise<CloneResult> {
  const url = hubProjectCloneUrl(req.hubUrl, req.projectId);
  if (!url) return { ok: false, error: `${req.hubUrl} is not a Hub URL this app can clone from.` };
  if (!req.key) return { ok: false, error: 'No key is stored for that Hub.' };
  const result = await runClone(deps, {
    url,
    parent: req.parent,
    projectId: req.projectId,
    authEnv: gitAuthEnv(url, req.key),
    secret: req.key,
    onProgress: req.onProgress,
  });
  if (result.ok) return result;
  return result.detail === undefined
    ? { ok: false, error: result.error }
    : { ok: false, error: `Could not clone ${url}: ${result.detail}` };
}

export type GitTransport = 'https' | 'ssh';

export interface GithubCloneRequest {
  /** `owner/repo`, for messages. */
  githubRepo: string;
  urls: Record<GitTransport, string>;
  projectId: string;
  parent: string;
  onProgress?: (line: string) => void;
}

export interface GithubCloneDeps extends CloneDeps {
  /**
   * The transport the user's GitHub setup prefers (gh's git_protocol). Any
   * failure means https.
   */
  preferredTransport?: () => Promise<GitTransport | null>;
}

/** `gh config get git_protocol` output as a transport; anything else is null. */
export function parseGhGitProtocol(stdout: string): GitTransport | null {
  const value = stdout.trim().toLowerCase();
  return value === 'ssh' || value === 'https' ? value : null;
}

const GITHUB_AUTH_RE =
  /authentication failed|could not read username|terminal prompts disabled|permission denied \(publickey|host key verification failed|repository not found|could not read from remote repository|returned error: 40[13]/i;

/** What to tell the user when git could not sign in to GitHub. */
export function githubAuthHelp(transport: GitTransport): string {
  return transport === 'ssh'
    ? 'This app clones GitHub repos with your own git setup. Check that your SSH key is added to GitHub and loaded in your SSH agent, then try again.'
    : 'This app clones GitHub repos with your own git setup. Sign in with gh auth login and run gh auth setup-git (or set up another git credential helper), then try again.';
}

/**
 * Clone a repo that lives on GitHub. Only the user's own git config, gh
 * credential helper and SSH agent authenticate it: no Hub key, no extra auth
 * env. Prompts are off so a missing credential fails instead of hanging.
 */
export async function cloneGithubRepo(
  deps: GithubCloneDeps,
  req: GithubCloneRequest,
): Promise<CloneResult> {
  let transport: GitTransport = 'https';
  try {
    if ((await deps.preferredTransport?.()) === 'ssh') transport = 'ssh';
  } catch {
    // https it is.
  }
  const url = req.urls[transport];
  const result = await runClone(deps, {
    url,
    parent: req.parent,
    projectId: req.projectId,
    authEnv: { GIT_TERMINAL_PROMPT: '0' },
    secret: '',
    onProgress: req.onProgress,
  });
  if (result.ok) return result;
  if (result.detail === undefined) return { ok: false, error: result.error };
  const help = GITHUB_AUTH_RE.test(result.detail) ? ` ${githubAuthHelp(transport)}` : '';
  return {
    ok: false,
    error: `Could not clone ${req.githubRepo} from GitHub (${url}): ${result.detail}${help}`,
  };
}

/** Where the remote project's repo lives, as the local server reports it. */
export type RepoSource =
  | { source: 'hub' }
  | { source: 'github'; githubRepo: string; githubUrls: Record<GitTransport, string> }
  | { source: null };

export interface ProjectCloneRequest {
  hubUrl: string;
  projectId: string;
  /** Display name, for messages. */
  projectName: string;
  repo: RepoSource;
  parent: string;
  onProgress?: (line: string) => void;
}

export interface ProjectCloneDeps extends GithubCloneDeps {
  /** The stored key for a Hub; only read for a Hub-hosted repo. */
  getKey(hubUrl: string): string;
}

export function noRepoMessage(projectName: string, hubUrl: string): string {
  return `${projectName} has no repository hosted on ${hubUrl} and no GitHub repository set, so there is nothing to clone. Host its repo on the Hub or set its GitHub repository in the project's settings there, or use Pick existing folder.`;
}

/** Clone from wherever the repo lives: the Hub with its key, or GitHub with the user's own auth. */
export async function cloneProjectRepo(
  deps: ProjectCloneDeps,
  req: ProjectCloneRequest,
): Promise<CloneResult> {
  const { repo } = req;
  if (repo.source === 'github') {
    return cloneGithubRepo(deps, {
      githubRepo: repo.githubRepo,
      urls: repo.githubUrls,
      projectId: req.projectId,
      parent: req.parent,
      onProgress: req.onProgress,
    });
  }
  if (repo.source === 'hub') {
    let key: string;
    try {
      key = deps.getKey(req.hubUrl);
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'No key is stored for that Hub.' };
    }
    return cloneHubRepo(deps, {
      hubUrl: req.hubUrl,
      projectId: req.projectId,
      parent: req.parent,
      key,
      onProgress: req.onProgress,
    });
  }
  return { ok: false, error: noRepoMessage(req.projectName, req.hubUrl) };
}

interface RunCloneRequest {
  url: string;
  parent: string;
  projectId: string;
  authEnv: Record<string, string>;
  /** Redacted from progress and errors; empty when there is none. */
  secret: string;
  onProgress?: (line: string) => void;
}

/** A failure either before git ran (`error` is the whole message) or from git (`detail`). */
type RunCloneResult = { ok: true; path: string } | { ok: false; error: string; detail?: string };

async function runClone(deps: CloneDeps, req: RunCloneRequest): Promise<RunCloneResult> {
  const url = req.url;
  const parent = path.resolve(req.parent);
  if (!isDirectory(parent)) return { ok: false, error: `${parent} is not a folder.` };

  const target = path.join(parent, cloneFolderName(req.projectId));
  const existedBefore = existsSync(target);
  if (existedBefore && !isEmptyDir(target)) {
    return {
      ok: false,
      error: `${target} already exists and is not empty. Pick another folder, or use Pick existing folder if it is already a checkout.`,
    };
  }
  try {
    mkdirSync(target, { recursive: true });
  } catch (err) {
    return { ok: false, error: `Could not create ${target}: ${(err as Error)?.message || err}` };
  }

  req.onProgress?.(`Cloning into ${target}`);
  const env = { ...(deps.env ?? process.env), ...req.authEnv };
  const result = await new Promise<CloneOutcome>((resolve) => {
    let tail = '';
    let settled = false;
    let timedOut = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (r: CloneOutcome) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      resolve(r);
    };
    let child: GitChildLike;
    try {
      child = deps.spawnGit(['clone', '--progress', '--origin', 'origin', url, target], {
        cwd: parent,
        env,
      });
    } catch (err) {
      resolve({ ok: false, detail: (err as Error)?.message || 'git could not start' });
      return;
    }
    const tooLong = 'The clone took too long and was stopped.';
    // Resolve only once git has exited ('close' waits for every process
    // holding its stderr, so transport helpers too); cleanup runs after that.
    const grace = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        timers.push(
          setTimeout(() => {
            child.kill('SIGKILL');
            timers.push(
              setTimeout(
                () =>
                  finish({
                    ok: false,
                    stillRunning: true,
                    detail: `${tooLong} git did not exit, so ${target} was left in place; remove it before trying again.`,
                  }),
                grace,
              ),
            );
          }, grace),
        );
      }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    child.stderr?.on('data', (chunk) => {
      tail = (tail + chunk.toString()).slice(-4000);
      const line = lastProgressLine(chunk.toString());
      if (line) req.onProgress?.(redactSecret(line, req.secret));
    });
    child.on('error', (err) => {
      // After a kill request, wait for 'close' instead.
      if (timedOut) return;
      const code = (err as NodeJS.ErrnoException).code;
      finish({
        ok: false,
        detail: code === 'ENOENT' ? 'git is not installed or not on PATH.' : err.message,
      });
    });
    child.on('close', (code) => {
      if (timedOut) return finish({ ok: false, detail: tooLong });
      if (code === 0) return finish({ ok: true });
      const lines = tail
        .split(/[\r\n]+/)
        .map((l) => l.trim())
        .filter(Boolean);
      const fatal = lines.filter((l) => /^(fatal|error|remote):/i.test(l));
      finish({
        ok: false,
        detail: (fatal.length ? fatal : lines.slice(-1)).join(' ') || `git exited with ${code}`,
      });
    });
  });

  if (!result.ok) {
    if (!result.stillRunning) clearDir(target, existedBefore);
    const detail = redactSecret(result.detail, req.secret);
    return { ok: false, error: detail, detail };
  }
  return { ok: true, path: target };
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
