/**
 * Link a local work-in-place project to a project on a remote Hub.
 *
 * The link lives on the local project record (`remoteLink`). Linking requires
 * the folder to be a git repo with a remote pointing at the remote project's
 * hosted repo, `<hub base>/git/<projectId>.git`. A missing remote can be added
 * (or an existing name repointed) with the plain URL only: the personal key
 * never goes into a remote URL or `.git/config`; pushes supply it per command.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isLocalBundledServer } from './local-mode.js';
import { projectWorksInPlace } from './project-mode.js';
import {
  getRemoteHubBridge,
  remoteHubFetch,
  RemoteHubBridgeError,
  type RemoteHub,
} from './remote-hubs.js';
import type { Project, ProjectRemoteLink } from './types.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_LINK_REMOTE_NAME = 'agenthub';
const REMOTE_TIMEOUT_MS = 15_000;

export class ProjectLinkError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// ── URL normalisation ──────────────────────────────────────────────────────

/**
 * Comparison key for an http(s) git remote URL, or null for anything else
 * (ssh, file paths, garbage). Scheme is dropped so http and https on the same
 * host and path compare equal; host is lowercased; userinfo, default ports,
 * trailing slashes and a trailing `.git` are stripped. Query strings and
 * fragments make it a different URL.
 */
export function gitRemoteKey(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.search || url.hash) return null;
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : '';
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
  return `${url.hostname.toLowerCase()}${port}${pathname}`;
}

export function gitRemotesMatch(a: string, b: string): boolean {
  const ka = gitRemoteKey(a);
  return ka !== null && ka === gitRemoteKey(b);
}

/** The URL with any `user:password@` removed, for display and for writing. */
export function stripUserinfo(raw: string): string {
  try {
    const url = new URL(raw.trim());
    if (!url.username && !url.password) return raw.trim();
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return raw.trim();
  }
}

/** The hosted repo URL a Hub serves for a project. */
export function hubProjectGitUrl(hubUrl: string, projectId: string): string {
  return `${stripUserinfo(hubUrl).replace(/\/+$/, '')}/git/${encodeURIComponent(projectId)}.git`;
}

// ── git ────────────────────────────────────────────────────────────────────

export interface GitRemote {
  name: string;
  url: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 10_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return String(stdout);
}

/** The folder's fetch remotes, or null when it is not inside a git work tree. */
export async function readGitRemotes(cwd: string): Promise<GitRemote[] | null> {
  try {
    const inside = (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside !== 'true') return null;
  } catch {
    return null;
  }
  const out = await git(cwd, ['remote', '-v']).catch(() => '');
  const remotes: GitRemote[] = [];
  for (const line of out.split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (m && !remotes.some((r) => r.name === m[1])) remotes.push({ name: m[1], url: m[2] });
  }
  return remotes;
}

const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// ── remote Hub ─────────────────────────────────────────────────────────────

export interface RemoteProjectInfo {
  id: string;
  name: string;
  hosted: boolean;
  /** The clone URL the remote Hub advertises, userinfo stripped. */
  cloneUrl: string | null;
}

async function findHub(hubId: string): Promise<RemoteHub> {
  const bridge = getRemoteHubBridge();
  if (!bridge.available()) {
    throw new ProjectLinkError('unavailable', 503, 'Remote Hubs need the Agent Hub desktop app.');
  }
  const hubs = await bridge.request<RemoteHub[]>('list');
  const hub = hubs.find((h) => h.id === hubId);
  if (!hub) throw new ProjectLinkError('unknown_hub', 404, 'No remote Hub with that id.');
  return hub;
}

async function remoteJson(hub: RemoteHub, path: string): Promise<unknown> {
  let res: Response;
  try {
    res = await remoteHubFetch(hub.url, path, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof RemoteHubBridgeError) {
      throw new ProjectLinkError(err.code, err.code === 'signed_out' ? 422 : 502, err.message);
    }
    throw new ProjectLinkError(
      'unreachable',
      502,
      (err as Error)?.message || 'Could not reach the Hub.',
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new ProjectLinkError(
      'signed_out',
      422,
      `The Hub rejected the saved key (HTTP ${res.status}). Sign in again in Remote Hubs settings.`,
    );
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new ProjectLinkError('unreachable', 502, `The Hub answered HTTP ${res.status}.`);
  }
  return res.json().catch(() => null);
}

/** Name and hosted-repo state of a project on a remote Hub. */
export async function fetchRemoteProjectInfo(
  hub: RemoteHub,
  remoteProjectId: string,
): Promise<RemoteProjectInfo> {
  const list = await remoteJson(hub, '/api/projects');
  const entry = (Array.isArray(list) ? list : []).find(
    (p): p is { id: string; name?: unknown } =>
      !!p && (p as { id?: unknown }).id === remoteProjectId,
  );
  if (!entry) {
    throw new ProjectLinkError(
      'unknown_remote_project',
      404,
      `No project "${remoteProjectId}" on ${hub.url} that you can see.`,
    );
  }
  const status = (await remoteJson(
    hub,
    `/api/projects/${encodeURIComponent(remoteProjectId)}/git-host`,
  )) as { enabled?: unknown; repoExists?: unknown; cloneUrl?: unknown } | null;
  // Older Hubs do not send repoExists; hosting enabled is then the signal.
  const hosted = !!status && status.enabled === true && status.repoExists !== false;
  return {
    id: remoteProjectId,
    name: typeof entry.name === 'string' && entry.name ? entry.name : remoteProjectId,
    hosted,
    cloneUrl:
      hosted && typeof status?.cloneUrl === 'string' ? stripUserinfo(status.cloneUrl) : null,
  };
}

// ── check / link / unlink ──────────────────────────────────────────────────

export type LinkVerdict = 'matched' | 'missing' | 'not_git_repo' | 'not_hosted';

export interface LinkCheck {
  verdict: LinkVerdict;
  hubId: string;
  hubUrl: string;
  remoteProject: { id: string; name: string };
  /** The plain URL a new remote would point at. */
  expectedUrl: string;
  /** Remote that already points at the hosted repo when matched. */
  matchedRemote: string | null;
  /** Remotes in the folder, userinfo stripped. Empty when not a git repo. */
  remotes: GitRemote[];
  /** Name to offer for a new remote. */
  suggestedRemoteName: string;
  message: string;
}

function localProjectOrThrow(project: Project | null): Project {
  if (!isLocalBundledServer()) {
    throw new ProjectLinkError(
      'project_link_requires_local_mode',
      400,
      'Linking to a remote Hub is only available on the local desktop app.',
    );
  }
  if (!project) throw new ProjectLinkError('unknown_project', 404, 'Project not found');
  if (!projectWorksInPlace(project)) {
    throw new ProjectLinkError(
      'not_work_in_place',
      400,
      'Only a local project that works directly in its folder can be linked to a remote Hub.',
    );
  }
  return project;
}

function suggestName(remotes: GitRemote[]): string {
  const taken = new Set(remotes.map((r) => r.name));
  if (!taken.has(DEFAULT_LINK_REMOTE_NAME)) return DEFAULT_LINK_REMOTE_NAME;
  for (let i = 2; ; i++) {
    const name = `${DEFAULT_LINK_REMOTE_NAME}${i}`;
    if (!taken.has(name)) return name;
  }
}

/** Pure verdict over a folder's remotes; exported for tests. */
export function evaluateRemotes(
  remotes: GitRemote[] | null,
  candidates: string[],
): { verdict: 'matched' | 'missing' | 'not_git_repo'; matchedRemote: string | null } {
  if (remotes === null) return { verdict: 'not_git_repo', matchedRemote: null };
  const hit =
    remotes.find((r) => r.name === 'origin' && candidates.some((c) => gitRemotesMatch(r.url, c))) ??
    remotes.find((r) => candidates.some((c) => gitRemotesMatch(r.url, c)));
  return hit
    ? { verdict: 'matched', matchedRemote: hit.name }
    : { verdict: 'missing', matchedRemote: null };
}

export interface CheckInput {
  project: Project | null;
  hubId: string;
  remoteProjectId: string;
}

/** The git-remote verdict for linking, without saving anything. */
export async function checkLocalProjectLink(input: CheckInput): Promise<LinkCheck> {
  const project = localProjectOrThrow(input.project);
  const hub = await findHub(input.hubId);
  const remotesRaw = await readGitRemotes(project.cwd);
  const remotes = remotesRaw?.map((r) => ({ name: r.name, url: stripUserinfo(r.url) })) ?? [];
  const expectedUrl = hubProjectGitUrl(hub.url, input.remoteProjectId);
  const base = {
    hubId: hub.id,
    hubUrl: hub.url,
    expectedUrl,
    remotes,
    suggestedRemoteName: suggestName(remotes),
  };
  if (remotesRaw === null) {
    return {
      ...base,
      verdict: 'not_git_repo',
      remoteProject: { id: input.remoteProjectId, name: input.remoteProjectId },
      matchedRemote: null,
      message: `${project.cwd} is not a git repository. Run git init or clone the project there first.`,
    };
  }
  const info = await fetchRemoteProjectInfo(hub, input.remoteProjectId);
  const remoteProject = { id: info.id, name: info.name };
  const candidates = [expectedUrl, ...(info.cloneUrl ? [info.cloneUrl] : [])];
  const { verdict, matchedRemote } = evaluateRemotes(remotesRaw, candidates);
  // A remote that already names the URL is no use when the Hub hosts no repo there.
  if (!info.hosted) {
    return {
      ...base,
      verdict: 'not_hosted',
      remoteProject,
      matchedRemote: null,
      message: `${info.name} has no repository hosted on that Hub, so there is nothing to push to.`,
    };
  }
  if (verdict === 'matched') {
    return {
      ...base,
      verdict,
      remoteProject,
      matchedRemote,
      message: `Remote "${matchedRemote}" points at ${info.name} on the Hub.`,
    };
  }
  return {
    ...base,
    verdict,
    remoteProject,
    matchedRemote: null,
    message: `No remote in this folder points at ${expectedUrl}.`,
  };
}

export interface GitRemoteAction {
  /** `add` creates a new remote; `set-url` repoints an existing one. */
  action: 'add' | 'set-url';
  name: string;
}

export interface LinkInput extends CheckInput {
  /** Add or repoint a remote when the check finds none. */
  gitRemote?: GitRemoteAction;
}

export interface LinkDeps {
  saveProjects: () => void;
  broadcast?: (data: Record<string, unknown>) => void;
  now?: () => Date;
}

/**
 * Link a local project to a remote Hub project. Fails with
 * `git_remote_missing` (and the check in `details`) unless the folder already
 * has the hosted remote or `gitRemote` says how to add it.
 */
export async function linkLocalProject(
  deps: LinkDeps,
  input: LinkInput,
): Promise<{ remoteLink: ProjectRemoteLink; check: LinkCheck }> {
  const project = localProjectOrThrow(input.project);
  let check = await checkLocalProjectLink(input);
  if (check.verdict === 'not_git_repo') {
    throw new ProjectLinkError('not_git_repo', 400, check.message, { check });
  }
  if (check.verdict === 'not_hosted') {
    throw new ProjectLinkError('not_hosted', 409, check.message, { check });
  }
  if (check.verdict === 'missing') {
    const action = input.gitRemote;
    if (!action) {
      throw new ProjectLinkError('git_remote_missing', 409, check.message, { check });
    }
    if (!REMOTE_NAME_RE.test(action.name)) {
      throw new ProjectLinkError(
        'invalid_remote_name',
        400,
        `Invalid remote name "${action.name}".`,
      );
    }
    const exists = check.remotes.some((r) => r.name === action.name);
    if (action.action === 'add' && exists) {
      throw new ProjectLinkError(
        'remote_name_taken',
        409,
        `A remote named "${action.name}" already exists. Pick another name or repoint it.`,
        { check },
      );
    }
    if (action.action === 'set-url' && !exists) {
      throw new ProjectLinkError(
        'unknown_remote',
        400,
        `There is no remote named "${action.name}".`,
        { check },
      );
    }
    try {
      await git(
        project.cwd,
        action.action === 'add'
          ? ['remote', 'add', action.name, check.expectedUrl]
          : ['remote', 'set-url', action.name, check.expectedUrl],
      );
    } catch (err) {
      throw new ProjectLinkError(
        'git_failed',
        500,
        `git remote ${action.action} failed: ${(err as Error)?.message || 'unknown error'}`,
      );
    }
    check = await checkLocalProjectLink(input);
    if (check.verdict !== 'matched') {
      throw new ProjectLinkError('git_remote_missing', 409, check.message, { check });
    }
  }
  const remoteLink: ProjectRemoteLink = {
    hubId: check.hubId,
    hubUrl: check.hubUrl,
    projectId: check.remoteProject.id,
    projectName: check.remoteProject.name,
    gitRemoteName: check.matchedRemote!,
    linkedAt: (deps.now?.() ?? new Date()).toISOString(),
  };
  project.remoteLink = remoteLink;
  deps.saveProjects();
  deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
  return { remoteLink, check };
}

/** Clear the link only. The folder and any git remote are left as they are. */
export function unlinkLocalProject(deps: LinkDeps, project: Project | null): void {
  if (!isLocalBundledServer()) localProjectOrThrow(project);
  if (!project) throw new ProjectLinkError('unknown_project', 404, 'Project not found');
  const p = project;
  if (!p.remoteLink) return;
  delete p.remoteLink;
  deps.saveProjects();
  deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
}
