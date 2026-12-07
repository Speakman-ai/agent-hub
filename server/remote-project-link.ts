/**
 * Link a local work-in-place project to a project on a remote Hub.
 *
 * The link lives on the local project record (`remoteLink`). Linking requires
 * the folder to be a git repo with a remote pointing at the remote project's
 * repo: the one the Hub hosts, `<hub base>/git/<projectId>.git`, or, when the
 * Hub hosts none, the GitHub repo the remote project names. A missing remote
 * can be added (or an existing name repointed) with the plain URL only: the
 * personal key never goes into a remote URL or `.git/config`; pushes supply it
 * per command.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isLocalBundledServer } from './local-mode.js';
import { forgetHubGatewayProject } from './hub-gateway.js';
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

/**
 * Whether two remote URLs name the same repo. A GitHub repo matches in any
 * transport, ignoring owner/repo case; anything else matches by
 * `gitRemoteKey` (http(s) only).
 */
export function gitRemotesMatch(a: string, b: string): boolean {
  const ga = githubRepoKey(a);
  const gb = githubRepoKey(b);
  if (ga !== null || gb !== null) return ga !== null && ga === gb;
  const ka = gitRemoteKey(a);
  return ka !== null && ka === gitRemoteKey(b);
}

export interface GithubRepoRef {
  owner: string;
  repo: string;
}

const GH_SEGMENT = /^[A-Za-z0-9_.-]+$/;

function githubRef(owner: string, rawRepo: string): GithubRepoRef | null {
  const repo = rawRepo.replace(/\.git$/i, '');
  if (!GH_SEGMENT.test(owner) || !GH_SEGMENT.test(repo) || repo === '.' || repo === '..') {
    return null;
  }
  return { owner, repo };
}

function githubPath(pathname: string): GithubRepoRef | null {
  const parts = pathname.replace(/^\/+/, '').replace(/\/+$/, '').split('/');
  return parts.length === 2 ? githubRef(parts[0], parts[1]) : null;
}

/**
 * The GitHub repo a git remote URL points at, or null. Accepts
 * `http(s)://github.com/o/r(.git)`, `ssh://git@github.com[:22]/o/r(.git)` and
 * scp-style `git@github.com:o/r(.git)`. Any other host, including the same
 * path on a different host, is null.
 */
export function parseGithubRepoUrl(raw: string): GithubRepoRef | null {
  const trimmed = raw.trim();
  const scp = /^(?:[A-Za-z0-9._-]+@)?([^/:@\s]+):(?!\/)([^\s]+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    return scp[1].toLowerCase() === 'github.com' ? githubPath(scp[2]) : null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.search || url.hash) return null;
  if (url.hostname.toLowerCase() !== 'github.com') return null;
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (url.port && url.port !== (url.protocol === 'https:' ? '443' : '80')) return null;
    return githubPath(url.pathname);
  }
  if (url.protocol === 'ssh:') {
    if (url.port && url.port !== '22') return null;
    return githubPath(url.pathname);
  }
  return null;
}

/** An `owner/repo` slug or any GitHub URL form, as a repo reference. */
export function parseGithubRepo(raw: string | null | undefined): GithubRepoRef | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  const slug = /^([^/\s:@]+)\/([^/\s:@]+)$/.exec(trimmed);
  if (slug) return githubRef(slug[1], slug[2]);
  return parseGithubRepoUrl(trimmed);
}

/** Comparison key for a GitHub repo: GitHub owner and repo names ignore case. */
export function githubRepoKey(raw: string): string | null {
  const ref = parseGithubRepoUrl(raw);
  return ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null;
}

export type GitTransport = 'https' | 'ssh';

export function githubRemoteUrl(repo: GithubRepoRef, transport: GitTransport): string {
  return transport === 'ssh'
    ? `git@github.com:${repo.owner}/${repo.repo}.git`
    : `https://github.com/${repo.owner}/${repo.repo}.git`;
}

/** How a git URL reaches its host, or null for local paths and garbage. */
export function gitUrlTransport(raw: string): GitTransport | null {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return 'https';
  if (/^ssh:\/\//i.test(trimmed)) return 'ssh';
  if (!trimmed.includes('://') && /^(?:[A-Za-z0-9._-]+@)?[^/:@\s]+:(?!\/)\S+$/.test(trimmed)) {
    return 'ssh';
  }
  return null;
}

/**
 * The transport for a new GitHub remote: whatever the folder's other GitHub
 * remotes use (origin first), else https.
 */
export function preferredGithubTransport(remotes: GitRemote[]): GitTransport {
  const github = remotes.filter((r) => parseGithubRepoUrl(r.url));
  const pick = github.find((r) => r.name === 'origin') ?? github[0];
  return (pick && gitUrlTransport(pick.url)) || 'https';
}

/**
 * The URL with any credentials removed, for display and for writing. http(s)
 * loses the whole `user:password@`; other schemes keep the user (`git@` is
 * how ssh reaches GitHub) and lose only a password.
 */
export function stripUserinfo(raw: string): string {
  try {
    const url = new URL(raw.trim());
    const web = url.protocol === 'http:' || url.protocol === 'https:';
    if (!url.password && (!web || !url.username)) return raw.trim();
    if (web) url.username = '';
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

/** Where the remote project's code lives: hosted on the Hub, or on GitHub. */
export type RemoteRepoSource = 'hub' | 'github';

export interface RemoteProjectInfo {
  id: string;
  name: string;
  /** `hub` when the Hub hosts the repo, else `github` when the project names one, else null. */
  source: RemoteRepoSource | null;
  hosted: boolean;
  /** The clone URL the remote Hub advertises, userinfo stripped. Hub source only. */
  cloneUrl: string | null;
  /** `owner/repo` as the remote project spells it. GitHub source only. */
  githubRepo: string | null;
}

/** A link's repo source; links saved before GitHub links existed are Hub-hosted. */
export function linkSource(link: Pick<ProjectRemoteLink, 'source'>): RemoteRepoSource {
  return link.source === 'github' ? 'github' : 'hub';
}

/** The GitHub repo a remote project names in `githubRepo`, else in a github.com `repoUrl`. */
export function githubRepoOfProject(entry: {
  githubRepo?: unknown;
  repoUrl?: unknown;
}): GithubRepoRef | null {
  const fromSlug = typeof entry.githubRepo === 'string' ? parseGithubRepo(entry.githubRepo) : null;
  if (fromSlug) return fromSlug;
  return typeof entry.repoUrl === 'string' ? parseGithubRepoUrl(entry.repoUrl) : null;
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

/** Name and repo source of a project on a remote Hub. */
export async function fetchRemoteProjectInfo(
  hub: RemoteHub,
  remoteProjectId: string,
): Promise<RemoteProjectInfo> {
  const list = await remoteJson(hub, '/api/projects');
  const entry = (Array.isArray(list) ? list : []).find(
    (p): p is { id: string; name?: unknown; githubRepo?: unknown; repoUrl?: unknown } =>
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
  const hubHosted = !!status && status.enabled === true && status.repoExists !== false;
  const github = hubHosted ? null : githubRepoOfProject(entry);
  const source: RemoteRepoSource | null = hubHosted ? 'hub' : github ? 'github' : null;
  return {
    id: remoteProjectId,
    name: typeof entry.name === 'string' && entry.name ? entry.name : remoteProjectId,
    source,
    hosted: source !== null,
    cloneUrl:
      hubHosted && typeof status?.cloneUrl === 'string' ? stripUserinfo(status.cloneUrl) : null,
    githubRepo: github ? `${github.owner}/${github.repo}` : null,
  };
}

export interface RemoteRepoSourceInfo {
  remoteProject: { id: string; name: string };
  source: RemoteRepoSource | null;
  /** `owner/repo` for a GitHub source. */
  githubRepo: string | null;
  /** GitHub source: the clone URL per transport. */
  githubUrls: Record<GitTransport, string> | null;
}

/**
 * Where a remote Hub project's code can be cloned from, before any local
 * project exists for it (the desktop app's Clone it flow).
 */
export async function remoteProjectRepoSource(
  hubId: string,
  remoteProjectId: string,
): Promise<RemoteRepoSourceInfo> {
  if (!isLocalBundledServer()) {
    throw new ProjectLinkError(
      'project_link_requires_local_mode',
      400,
      'Linking to a remote Hub is only available on the local desktop app.',
    );
  }
  const hub = await findHub(hubId);
  const info = await fetchRemoteProjectInfo(hub, remoteProjectId);
  const ref = info.source === 'github' ? parseGithubRepo(info.githubRepo) : null;
  return {
    remoteProject: { id: info.id, name: info.name },
    source: info.source,
    githubRepo: ref ? info.githubRepo : null,
    githubUrls: ref
      ? { https: githubRemoteUrl(ref, 'https'), ssh: githubRemoteUrl(ref, 'ssh') }
      : null,
  };
}

// ── check / link / unlink ──────────────────────────────────────────────────

export type LinkVerdict = 'matched' | 'missing' | 'not_git_repo' | 'not_hosted';

export interface LinkCheck {
  verdict: LinkVerdict;
  hubId: string;
  hubUrl: string;
  remoteProject: { id: string; name: string };
  /** Where the repo lives; null when not checked yet or neither exists. */
  source: RemoteRepoSource | null;
  /** `owner/repo` for a GitHub source. */
  githubRepo: string | null;
  /** The plain URL a new remote would point at. */
  expectedUrl: string;
  /**
   * GitHub source: the URL per transport, and the one `expectedUrl` uses (the
   * transport of the folder's other GitHub remotes, else https).
   */
  github: { transport: GitTransport; urls: Record<GitTransport, string> } | null;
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
  /** GitHub source: transport for `expectedUrl` instead of the folder's default. */
  transport?: GitTransport;
}

/** The git-remote verdict for linking, without saving anything. */
export async function checkLocalProjectLink(input: CheckInput): Promise<LinkCheck> {
  const project = localProjectOrThrow(input.project);
  const hub = await findHub(input.hubId);
  const remotesRaw = await readGitRemotes(project.cwd);
  const remotes = remotesRaw?.map((r) => ({ name: r.name, url: stripUserinfo(r.url) })) ?? [];
  const hubUrl = hubProjectGitUrl(hub.url, input.remoteProjectId);
  const base = {
    hubId: hub.id,
    hubUrl: hub.url,
    expectedUrl: hubUrl,
    source: null,
    githubRepo: null,
    github: null,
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
  // A remote that already names the URL is no use when there is no repo there.
  if (info.source === null) {
    return {
      ...base,
      verdict: 'not_hosted',
      remoteProject,
      matchedRemote: null,
      message: `${info.name} has no repository hosted on that Hub and no GitHub repository set, so there is nothing to push to. Host its repo on the Hub or set its GitHub repository in the project's settings there.`,
    };
  }
  if (info.source === 'github') {
    const ref = parseGithubRepo(info.githubRepo)!;
    const urls = { https: githubRemoteUrl(ref, 'https'), ssh: githubRemoteUrl(ref, 'ssh') };
    const transport = input.transport ?? preferredGithubTransport(remotesRaw);
    const ghBase = {
      ...base,
      source: 'github' as const,
      githubRepo: info.githubRepo,
      expectedUrl: urls[transport],
      github: { transport, urls },
      remoteProject,
    };
    const { verdict, matchedRemote } = evaluateRemotes(remotesRaw, [urls.https]);
    return verdict === 'matched'
      ? {
          ...ghBase,
          verdict,
          matchedRemote,
          message: `Remote "${matchedRemote}" points at ${info.githubRepo} on GitHub.`,
        }
      : {
          ...ghBase,
          verdict,
          matchedRemote: null,
          message: `${info.name} lives on GitHub (${info.githubRepo}). No remote in this folder points at it.`,
        };
  }
  const candidates = [hubUrl, ...(info.cloneUrl ? [info.cloneUrl] : [])];
  const { verdict, matchedRemote } = evaluateRemotes(remotesRaw, candidates);
  const hubBase = { ...base, source: 'hub' as const, remoteProject };
  if (verdict === 'matched') {
    return {
      ...hubBase,
      verdict,
      matchedRemote,
      message: `Remote "${matchedRemote}" points at ${info.name} on the Hub.`,
    };
  }
  return {
    ...hubBase,
    verdict,
    matchedRemote: null,
    message: `No remote in this folder points at ${hubUrl}.`,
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
  /** Serve the project's data from the Hub through the gateway (`hub-gateway.ts`). */
  gateway?: boolean;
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
    source: check.source === 'github' ? 'github' : 'hub',
    ...(check.source === 'github' && check.githubRepo ? { githubRepo: check.githubRepo } : {}),
    linkedAt: (deps.now?.() ?? new Date()).toISOString(),
    ...(input.gateway ? { gateway: true } : {}),
  };
  project.remoteLink = remoteLink;
  forgetHubGatewayProject(project.id);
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
  forgetHubGatewayProject(p.id);
  deps.saveProjects();
  deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
}
