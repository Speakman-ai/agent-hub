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
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gatherSessionStateSignals } from './session-state.js';
import { getDb, getStmts } from './db.js';
import { agentActivity } from './devtools/agent-activity.js';
import { randomUUID } from 'node:crypto';
import {
  beginRestore,
  clearLinkTransfer,
  discardHubDownload,
  getLinkTransfer,
  restoreDownloadedBundle,
  saveLinkTransfer,
  stageHubDownload,
  startLinkTransfer,
  snapshotLinkTransfer,
  adoptLegacyRunnerSessions,
  runnerSessionIds,
  type LinkTransferState,
  uploadLinkTransfer,
  projectHasPreparingTurn,
  markProjectUnlinking,
  runnerBusySessionIds,
} from './project-link-transfer.js';
import { isLocalBundledServer } from './local-mode.js';
import { forgetHubGatewayProject } from './hub-gateway.js';
import { unlinkedRoster } from './linked-agent-roster.js';
import { linkedRemoteFetch, RemoteBoardError, remoteHost } from './linked-remote.js';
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
  /** Id of the remote project's dev agent, or null when it has none. */
  devAgentId: string | null;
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

export async function findHub(hubId: string): Promise<RemoteHub> {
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
    (
      p,
    ): p is {
      id: string;
      name?: unknown;
      githubRepo?: unknown;
      repoUrl?: unknown;
      agents?: unknown;
    } => !!p && (p as { id?: unknown }).id === remoteProjectId,
  );
  if (!entry) {
    throw new ProjectLinkError(
      'unknown_remote_project',
      404,
      `No project "${remoteProjectId}" on ${hub.url} that you can see.`,
    );
  }
  return remoteProjectInfoFromEntry(hub, entry);
}

/** A remote Hub project list entry, as `GET /api/projects` returns it. */
export interface RemoteProjectEntry {
  id: string;
  name?: unknown;
  githubRepo?: unknown;
  repoUrl?: unknown;
  agents?: unknown;
}

/** Project list of a remote Hub. Throws rather than answer an empty list for a bad reply. */
export async function listRemoteProjectEntries(hub: RemoteHub): Promise<RemoteProjectEntry[]> {
  const list = await remoteJson(hub, '/api/projects');
  if (!Array.isArray(list)) {
    throw new ProjectLinkError('unreachable', 502, 'The Hub did not answer with a project list.');
  }
  return list.filter(
    (p): p is RemoteProjectEntry => !!p && typeof (p as { id?: unknown }).id === 'string',
  );
}

/** Name and repo source of one entry of a remote Hub's project list. */
export async function remoteProjectInfoFromEntry(
  hub: RemoteHub,
  entry: RemoteProjectEntry,
): Promise<RemoteProjectInfo> {
  const remoteProjectId = entry.id;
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
    devAgentId: devAgentIdOf(entry.agents, remoteProjectId),
  };
}

const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The dev agent of a remote project's agent list: `<project>-dev` when it is
 * one, else the first agent with role `dev`. Ids that would not make a safe
 * folder name are skipped.
 */
function devAgentIdOf(agents: unknown, projectId: string): string | null {
  const devs = (Array.isArray(agents) ? agents : [])
    .filter(
      (a): a is { id: string } =>
        !!a &&
        typeof (a as { id?: unknown }).id === 'string' &&
        (a as { role?: unknown }).role === 'dev' &&
        AGENT_ID_RE.test((a as { id: string }).id) &&
        !(a as { id: string }).id.includes('..'),
    )
    .map((a) => a.id);
  return devs.find((id) => id === `${projectId}-dev`) ?? devs[0] ?? null;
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
  return checkFolderLink(hub, project.cwd, input.remoteProjectId, input.transport);
}

/** The git-remote verdict for `folder` against a remote Hub project. */
export async function checkFolderLink(
  hub: RemoteHub,
  folder: string,
  remoteProjectId: string,
  transportPref?: GitTransport,
): Promise<LinkCheck> {
  const remotesRaw = await readGitRemotes(folder);
  const remotes = remotesRaw?.map((r) => ({ name: r.name, url: stripUserinfo(r.url) })) ?? [];
  const hubUrl = hubProjectGitUrl(hub.url, remoteProjectId);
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
      remoteProject: { id: remoteProjectId, name: remoteProjectId },
      matchedRemote: null,
      message: `${folder} is not a git repository. Run git init or clone the project there first.`,
    };
  }
  const info = await fetchRemoteProjectInfo(hub, remoteProjectId);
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
    const transport = transportPref ?? preferredGithubTransport(remotesRaw);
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
  busySessionIds?: (project: Project) => string[];
}

export function localLinkBusySessions(project: Project, db = getDb()): string[] {
  const agents = JSON.stringify((project.agents ?? []).map((a) => a.id));
  const rows = db
    .prepare('SELECT id FROM sessions WHERE agent_id IN (SELECT value FROM json_each(?))')
    .all(agents) as { id: string }[];
  const active = new Set(agentActivity.busySessions());
  const running = db
    .prepare("SELECT session_id FROM active_tasks WHERE status = 'running'")
    .all() as { session_id: string }[];
  for (const row of running) active.add(row.session_id);
  // A runner turn is busy from the moment it is accepted, before handleChat
  // registers any activity. One whose row does not exist yet may be about to
  // create it under this project, so it counts too.
  const own = new Set(rows.map((r) => r.id));
  const exists = db.prepare('SELECT 1 FROM sessions WHERE id = ?');
  const runner = runnerBusySessionIds().filter((id) => own.has(id) || !exists.get(id));
  return [
    ...runner.filter((id) => !own.has(id)),
    ...rows
      .filter((s) => {
        if (active.has(s.id)) return true;
        const signals = gatherSessionStateSignals(getStmts(), s.id);
        return (
          signals.hasRunningBackgroundShell ||
          signals.hasRunningWorkers ||
          runner.includes(s.id) ||
          ['queued', 'running'].includes(signals.finalizeStatus ?? '')
        );
      })
      .map((s) => s.id),
  ];
}

const linking = new Set<string>();

/**
 * Check `folder` and, when no remote points at the project's repo, add or
 * repoint one as `action` says. Resolves with a `matched` check or throws.
 */
async function ensureFolderRemote(
  folder: string,
  action: GitRemoteAction | undefined,
  recheck: () => Promise<LinkCheck>,
): Promise<LinkCheck> {
  let check = await recheck();
  if (check.verdict === 'not_git_repo') {
    throw new ProjectLinkError('not_git_repo', 400, check.message, { check });
  }
  if (check.verdict === 'not_hosted') {
    throw new ProjectLinkError('not_hosted', 409, check.message, { check });
  }
  if (check.verdict === 'matched') return check;
  if (!action) {
    throw new ProjectLinkError('git_remote_missing', 409, check.message, { check });
  }
  if (!REMOTE_NAME_RE.test(action.name)) {
    throw new ProjectLinkError('invalid_remote_name', 400, `Invalid remote name "${action.name}".`);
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
      {
        check,
      },
    );
  }
  try {
    await git(
      folder,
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
  check = await recheck();
  if (check.verdict !== 'matched') {
    throw new ProjectLinkError('git_remote_missing', 409, check.message, { check });
  }
  return check;
}

/**
 * Link a local project to a remote Hub project. Fails with
 * `git_remote_missing` (and the check in `details`) unless the folder already
 * has the hosted remote or `gitRemote` says how to add it.
 */
export async function linkLocalProject(
  deps: LinkDeps,
  input: LinkInput,
): Promise<{ remoteLink: ProjectRemoteLink; check: LinkCheck | null }> {
  const project = localProjectOrThrow(input.project);
  const db = getDb();
  if (linking.has(project.id))
    throw new ProjectLinkError('link_in_progress', 409, 'Link upload is already in progress.');
  linking.add(project.id);
  try {
    let state = getLinkTransfer(project.id, db);
    if (state?.phase === 'restoring')
      throw new ProjectLinkError(
        'unlink_in_progress',
        409,
        'This project is being unlinked. Finish the unlink first.',
      );
    if (
      state &&
      (state.remoteLink.hubId !== input.hubId ||
        state.remoteLink.projectId !== input.remoteProjectId)
    ) {
      throw new ProjectLinkError(
        'transfer_target_locked',
        409,
        'Resume the saved transfer to its original Hub project.',
      );
    }
    if (!state) {
      if (project.remoteLink)
        throw new ProjectLinkError('already_linked', 409, 'This project is already linked.');
      const check = await ensureFolderRemote(project.cwd, input.gitRemote, () =>
        checkLocalProjectLink(input),
      );
      const remoteLink: ProjectRemoteLink = {
        hubId: check.hubId,
        hubUrl: check.hubUrl,
        projectId: check.remoteProject.id,
        projectName: check.remoteProject.name,
        gitRemoteName: check.matchedRemote!,
        source: check.source === 'github' ? 'github' : 'hub',
        ...(check.source === 'github' && check.githubRepo ? { githubRepo: check.githubRepo } : {}),
        linkedAt: (deps.now?.() ?? new Date()).toISOString(),
        gateway: true,
      };
      state = startLinkTransfer(project, remoteLink, check, db);
    }
    await advanceLinkTransfer(deps, project, state, db);
    return { remoteLink: project.remoteLink!, check: state.check };
  } finally {
    linking.delete(project.id);
  }
}

/**
 * Moves a started transfer on as far as it can: snapshot once the project is
 * idle, upload the stored bundle, then save the link with `gateway: true`.
 * The gateway takes over the project only at that last step. Throws
 * `sessions_running` while local work is still running, or the upload error.
 */
async function advanceLinkTransfer(
  deps: LinkDeps,
  project: Project,
  state: LinkTransferState,
  db: ReturnType<typeof getDb>,
): Promise<void> {
  if (state.phase === 'waiting') {
    const busySessionIds = deps.busySessionIds?.(project) ?? localLinkBusySessions(project, db);
    if (busySessionIds.length || projectHasPreparingTurn(project.id)) {
      throw new ProjectLinkError(
        'sessions_running',
        409,
        'Waiting for local sessions to finish before uploading. New local turns are paused.',
        { busySessionIds },
      );
    }
    snapshotLinkTransfer(project, state, db);
  }
  if (state.phase === 'uploading' || state.phase === 'failed') {
    await uploadLinkTransfer(project.id, state, db);
  }
  if (state.phase === 'imported') {
    const previous = project.remoteLink;
    project.remoteLink = { ...state.remoteLink, archiveBundleId: state.bundleId };
    try {
      deps.saveProjects();
    } catch (err) {
      project.remoteLink = previous;
      throw err;
    }
    state.phase = 'archived';
    saveLinkTransfer(project.id, state, db);
    forgetHubGatewayProject(project.id);
    deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
  }
}

// ── migrate links made before uploads existed ─────────────────────────────

/**
 * A link made before linking uploaded the project's data: no `gateway`, and
 * its local board, wiki and sessions still live here. Also true while its
 * migration runs, since `gateway` is set only when the migration finishes.
 */
export function isLegacyLink(project: Project): boolean {
  return !!project.remoteLink && !project.remoteLink.gateway;
}

export type LegacyMigrationResult =
  | { status: 'migrated' }
  /** Retry later: Hub down or signed out, local work running, upload not confirmed. */
  | { status: 'pending'; code: string; message: string }
  /** Retrying will not help until something changes (the Hub project is gone). */
  | { status: 'blocked'; code: string; message: string };

const HUB_SESSION_CHECK_CONCURRENCY = 6;

/** Which of `sessionIds` are sessions on the Hub, so rows the desktop runner made for them. */
async function hubSessionIds(
  link: ProjectRemoteLink,
  sessionIds: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  let next = 0;
  async function worker() {
    while (next < sessionIds.length) {
      const id = sessionIds[next++];
      const res = await linkedRemoteFetch(
        link,
        `/api/sessions/${encodeURIComponent(id)}`,
        { headers: { Accept: 'application/json' } },
        REMOTE_TIMEOUT_MS,
      );
      await res.arrayBuffer().catch(() => null);
      if (res.ok || res.status === 403) found.push(id);
      else if (res.status !== 404)
        throw new ProjectLinkError(
          'unreachable',
          502,
          `The Hub answered HTTP ${res.status} for a session check.`,
        );
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(HUB_SESSION_CHECK_CONCURRENCY, sessionIds.length) }, worker),
  );
  return found;
}

/**
 * Moves a link made before uploads existed onto the current model with the
 * same steps as linking from settings: the project's local board, epics, wiki
 * and sessions are uploaded to the Hub project and kept here as a read-only
 * archive, and the link gets `gateway: true` so the Hub serves the project.
 * The project row, id, folder and group label stay.
 *
 * Rows the desktop runner made for Hub sessions are asked about on the Hub
 * first, marked as runner rows and left out of the upload, so they are not
 * copied and keep running.
 *
 * Safe to repeat: nothing changes until the Hub answers, and once the
 * transfer starts each call resumes its saved state, replaying the same
 * stored bundle, which the Hub imports once.
 */
export async function migrateLegacyLink(
  deps: LinkDeps,
  project: Project,
): Promise<LegacyMigrationResult> {
  const db = getDb();
  const link = project.remoteLink;
  let state = getLinkTransfer(project.id, db);
  const finishing = state?.phase === 'imported' && !!link?.gateway;
  if (!link || (!isLegacyLink(project) && !finishing)) return { status: 'migrated' };
  if (state?.phase === 'restoring' || state?.phase === 'archived')
    return { status: 'blocked', code: 'unexpected_state', message: `Transfer is ${state.phase}.` };
  if (linking.has(project.id))
    return { status: 'pending', code: 'link_in_progress', message: 'A link is running.' };
  linking.add(project.id);
  try {
    if (!state) {
      // Nothing is touched until the Hub project answers, so a Hub that is
      // down or signed out leaves the project working as it was.
      const probe = await linkedRemoteFetch(
        link,
        `/api/projects/${encodeURIComponent(link.projectId)}`,
        { headers: { Accept: 'application/json' } },
        REMOTE_TIMEOUT_MS,
      );
      await probe.arrayBuffer().catch(() => null);
      if (probe.status === 404)
        return {
          status: 'blocked',
          code: 'unknown_remote_project',
          message: `${link.projectId} no longer exists on ${remoteHost(link.hubUrl)}.`,
        };
      if (!probe.ok)
        return {
          status: 'pending',
          code: 'unreachable',
          message: `The Hub answered HTTP ${probe.status}.`,
        };
      const marked = new Set(runnerSessionIds(project.id, db));
      const agents = JSON.stringify((project.agents ?? []).map((a) => a.id));
      const unmarked = (
        db
          .prepare('SELECT id FROM sessions WHERE agent_id IN (SELECT value FROM json_each(?))')
          .all(agents) as { id: string }[]
      )
        .map((r) => r.id)
        .filter((id) => !marked.has(id));
      const runnerIds = await hubSessionIds(link, unmarked);
      // The link may have been removed or changed while the Hub answered.
      if (project.remoteLink !== link || getLinkTransfer(project.id, db))
        return { status: 'pending', code: 'link_changed', message: 'The link changed.' };
      adoptLegacyRunnerSessions(project, runnerIds, db);
      state = startLinkTransfer(project, { ...link, gateway: true }, null, db);
    }
    await advanceLinkTransfer(deps, project, state, db);
    return { status: 'migrated' };
  } catch (err) {
    if (err instanceof RemoteBoardError || err instanceof ProjectLinkError)
      return { status: 'pending', code: err.code, message: err.message };
    return {
      status: 'pending',
      code: 'failed',
      message: (err as Error)?.message || 'Migration failed',
    };
  } finally {
    linking.delete(project.id);
  }
}

/** Clear the link only. The folder and any git remote are left as they are. */
export function unlinkLocalProject(deps: LinkDeps, project: Project | null): void {
  if (!isLocalBundledServer()) localProjectOrThrow(project);
  if (!project) throw new ProjectLinkError('unknown_project', 404, 'Project not found');
  const p = project;
  if (linking.has(p.id))
    throw new ProjectLinkError(
      'link_in_progress',
      409,
      'This link is being moved onto the Hub right now. Try again in a moment.',
    );
  if (getLinkTransfer(p.id))
    throw new ProjectLinkError(
      'download_required',
      409,
      'This project has a transfer archive. Unlink must download current Hub data before restoring local ownership.',
    );
  if (!p.remoteLink) return;
  if (p.remoteLink.gateway)
    throw new ProjectLinkError(
      'download_required',
      409,
      'This project keeps its data on the Hub. Unlink downloads a copy first.',
    );
  delete p.remoteLink;
  p.agents = unlinkedRoster(p.agents ?? []);
  forgetHubGatewayProject(p.id);
  deps.saveProjects();
  deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
}

export interface UnlinkInput {
  project: Project | null;
  /** Stands in for authors on the Hub that are unknown on this computer. */
  importingUserId: string | null;
  userExists: (userId: string) => boolean;
}

/**
 * Unlink a project whose data lives on its Hub: download a copy of the Hub
 * project's board, epics, wiki and sessions, replace this computer's rows of
 * the project with it, then clear the link. The Hub keeps everything.
 *
 * Until the copy is completely in the local database the project stays linked
 * and its data keeps coming from the Hub, so a failure at any step leaves it
 * linked. A retry resumes: before the local rows are replaced it downloads
 * again; after, it finishes applying the saved download.
 *
 * Hub sessions are neither moved nor stopped. One that is mid-turn on this
 * computer through the desktop runner holds the unlink back until the turn
 * ends; afterwards this computer takes no new turns for the Hub project.
 */
export async function unlinkWithDownload(
  deps: LinkDeps,
  input: UnlinkInput,
): Promise<{ ok: true }> {
  const project = localProjectOrThrow(input.project);
  const db = getDb();
  if (linking.has(project.id))
    throw new ProjectLinkError('link_in_progress', 409, 'A link or unlink is already running.');
  linking.add(project.id);
  // Closes runner admission before the idle check, so a runner turn either was
  // accepted already (and counts as busy) or is refused.
  const reopenRunner = markProjectUnlinking(project.id);
  try {
    let state = getLinkTransfer(project.id, db);
    const remoteLink = project.remoteLink ?? state?.remoteLink;
    if (!remoteLink) throw new ProjectLinkError('not_linked', 409, 'This project is not linked.');
    if (state && state.phase !== 'archived' && state.phase !== 'restoring')
      throw new ProjectLinkError(
        'link_in_progress',
        409,
        'Linking has not finished. Finish linking before unlinking.',
      );
    if (!state && !remoteLink.gateway)
      throw new ProjectLinkError(
        'not_gateway',
        409,
        'This project does not keep its data on the Hub, so there is nothing to download.',
      );
    const ctx = {
      db,
      project,
      importingUserId: input.importingUserId,
      userExists: input.userExists,
    };
    const busy = () => {
      const ids = deps.busySessionIds?.(project) ?? localLinkBusySessions(project, db);
      return ids.length || projectHasPreparingTurn(project.id) ? ids : null;
    };
    const refuseBusy = (busySessionIds: string[]) =>
      new ProjectLinkError(
        'sessions_running',
        409,
        'A session of this project is mid-turn on this computer. Unlink when it finishes; it stays on the Hub.',
        { busySessionIds },
      );

    if (state?.phase !== 'restoring') {
      const running = busy();
      if (running) throw refuseBusy(running);
      const bundleId = `unlink-${randomUUID()}`;
      let header;
      try {
        header = await stageHubDownload(ctx, remoteLink, bundleId);
      } catch (err) {
        discardHubDownload(project.id, bundleId, db);
        if (err instanceof RemoteHubBridgeError || err instanceof ProjectLinkError) throw err;
        throw new ProjectLinkError(
          'download_failed',
          502,
          `Could not download the Hub project: ${(err as Error)?.message || 'unknown error'}. The project is still linked.`,
        );
      }
      let stillBusy: string[] | null = null;
      state = beginRestore(ctx, remoteLink, { bundleId, header }, () => {
        stillBusy = busy();
        return !stillBusy;
      });
      if (!state) {
        discardHubDownload(project.id, bundleId, db);
        throw refuseBusy(stillBusy ?? []);
      }
    }

    const restoring = state!;
    if (project.remoteLink) {
      try {
        await restoreDownloadedBundle(ctx, restoring);
      } catch (err) {
        restoring.error = (err as Error)?.message || 'Restore failed';
        saveLinkTransfer(project.id, restoring, db);
        throw new ProjectLinkError(
          'restore_failed',
          500,
          `The download could not be applied: ${restoring.error}. The project is still linked; retry to finish.`,
        );
      }
      const previous = project.remoteLink;
      const previousAgents = project.agents;
      delete project.remoteLink;
      project.agents = unlinkedRoster(project.agents ?? []);
      try {
        deps.saveProjects();
      } catch (err) {
        project.remoteLink = previous;
        project.agents = previousAgents;
        restoring.error = (err as Error)?.message || 'Saving the project failed';
        saveLinkTransfer(project.id, restoring, db);
        throw err;
      }
    }
    clearLinkTransfer(project.id, db);
    forgetHubGatewayProject(project.id);
    deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
    return { ok: true };
  } finally {
    reopenRunner();
    linking.delete(project.id);
  }
}

// ── create a linked project, or attach a folder to one ───────────────────

export interface CreateLinkedInput {
  hubId: string;
  remoteProjectId: string;
  /**
   * An existing checkout of the project's repo. Omitted or empty: the project
   * has no folder yet, and its first Local session asks for one.
   */
  folder?: string | null;
  transport?: GitTransport;
  gitRemote?: GitRemoteAction;
  /** Engine for the local dev agent that runs this computer's Local sessions. */
  engine?: string;
}

export interface NewLinkedProjectRow {
  id: string;
  name: string;
  /** Empty when the project has no folder on this computer. */
  cwd: string;
  engine: string;
  /**
   * Id for the local dev agent: the Hub project's dev agent id, so the Hub
   * agent's row holds it. Omitted when the Hub has none or the id is taken.
   */
  agentId?: string;
}

export interface CreateLinkedDeps extends LinkDeps {
  getProjects: () => Project[];
  /** True when a project or agent id is taken. */
  idTaken: (id: string) => boolean;
  /** Build the row (data dir, dev agent) without adding it to the list. */
  buildProject: (row: NewLinkedProjectRow) => Project;
}

export function sameHub(link: ProjectRemoteLink, hub: Pick<RemoteHub, 'id' | 'url'>): boolean {
  if (link.hubId && link.hubId === hub.id) return true;
  return gitRemoteKey(link.hubUrl) !== null && gitRemoteKey(link.hubUrl) === gitRemoteKey(hub.url);
}

/** The local project already linked to `remoteProjectId` on `hub`, if any. */
export function findLinkedProjectRow(
  projects: Project[],
  hub: RemoteHub,
  remoteProjectId: string,
): Project | null {
  return (
    projects.find(
      (p) =>
        !!p.remoteLink && p.remoteLink.projectId === remoteProjectId && sameHub(p.remoteLink, hub),
    ) ?? null
  );
}

function normalizeFolder(raw: string): string {
  const expanded = raw.trim().replace(/^~(?=$|[\\/])/, process.env.HOME || '~');
  if (!path.isAbsolute(expanded)) {
    throw new ProjectLinkError('invalid_folder', 400, 'The folder must be an absolute path.');
  }
  const resolved = path.resolve(expanded);
  const folder = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  let isDir = false;
  try {
    isDir = statSync(folder).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new ProjectLinkError('invalid_folder', 400, `Not a folder: ${folder}`);
  return folder;
}

function projectIdFor(base: string, taken: (id: string) => boolean): string {
  const slug =
    base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/g, '') || 'project';
  if (!taken(slug)) return slug;
  for (let n = 2; ; n++) {
    if (!taken(`${slug}-${n}`)) return `${slug}-${n}`;
  }
}

/**
 * Add a remote Hub project as a project of this desktop app: one row whose
 * `remoteLink` has `gateway` set, so its data is served from the Hub. With a
 * folder, the folder must be a checkout of the project's repo (the same rule
 * as linking). A project already added without a folder gets the folder
 * attached instead of a second row.
 */
export function createLinkedProject(
  deps: CreateLinkedDeps,
  input: CreateLinkedInput,
): Promise<{ project: Project; created: boolean }> {
  return serializeLinkedProjectWrite(() => createLinkedProjectNow(deps, input));
}

let createQueue: Promise<void> = Promise.resolve();

/**
 * Run `fn` after every earlier linked-project add, sync or folder change. The
 * duplicate and folder checks hold across the awaited Hub and git calls only
 * if no other write mutates the project list meanwhile.
 */
export function serializeLinkedProjectWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = createQueue.then(fn);
  createQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Id for a new local row holding a Hub project, and its dev agent id when the Hub's is free. */
export function newLinkedRowIds(
  info: Pick<RemoteProjectInfo, 'id' | 'devAgentId'>,
  idTaken: (id: string) => boolean,
): { id: string; agentId: string | null } {
  const id = projectIdFor(info.id, idTaken);
  const agentId =
    info.devAgentId && info.devAgentId !== id && !idTaken(info.devAgentId) ? info.devAgentId : null;
  return { id, agentId };
}

async function createLinkedProjectNow(
  deps: CreateLinkedDeps,
  input: CreateLinkedInput,
): Promise<{ project: Project; created: boolean }> {
  if (!isLocalBundledServer()) {
    throw new ProjectLinkError(
      'project_link_requires_local_mode',
      400,
      'Adding a project from a Hub is only available on the local desktop app.',
    );
  }
  const folder = input.folder?.trim() ? normalizeFolder(input.folder) : null;
  const hub = await findHub(input.hubId);
  if (hub.status === 'signed_out') {
    throw new ProjectLinkError(
      'signed_out',
      422,
      `This app is signed out of ${hub.url}. Sign in again first.`,
    );
  }
  // Confirms the project exists and the signed-in user can see it.
  const info = await fetchRemoteProjectInfo(hub, input.remoteProjectId);
  const projects = deps.getProjects();
  const existing = findLinkedProjectRow(projects, hub, info.id);
  if (existing && (existing.cwd || !folder)) {
    throw new ProjectLinkError(
      'already_added',
      409,
      `${info.name} is already in this app as ${existing.name}.`,
      { projectId: existing.id },
    );
  }
  if (folder) {
    const user = projects.find(
      (p) => p !== existing && typeof p.cwd === 'string' && p.cwd && path.resolve(p.cwd) === folder,
    );
    if (user) {
      throw new ProjectLinkError(
        'folder_in_use',
        409,
        `${folder} is already open in this app as ${user.name}. Pick another folder, or link that project from its settings.`,
        { projectId: user.id },
      );
    }
  }
  const check = folder
    ? await ensureFolderRemote(folder, input.gitRemote, () =>
        checkFolderLink(hub, folder, info.id, input.transport),
      )
    : null;
  const source: RemoteRepoSource = check?.source ?? info.source ?? 'hub';
  const githubRepo = check ? check.githubRepo : info.githubRepo;
  const remoteLink: ProjectRemoteLink = {
    hubId: hub.id,
    hubUrl: hub.url,
    projectId: info.id,
    projectName: info.name,
    gitRemoteName: check?.matchedRemote ?? '',
    source,
    ...(source === 'github' && githubRepo ? { githubRepo } : {}),
    linkedAt: (deps.now?.() ?? new Date()).toISOString(),
    gateway: true,
  };

  let project: Project;
  let created: boolean;
  if (existing) {
    existing.cwd = folder!;
    existing.workInPlace = true;
    existing.remoteLink = remoteLink;
    project = existing;
    created = false;
  } else {
    const { id, agentId } = newLinkedRowIds(info, deps.idTaken);
    project = deps.buildProject({
      id,
      name: info.name,
      cwd: folder ?? '',
      engine: input.engine?.trim() || 'claude-code',
      ...(agentId ? { agentId } : {}),
    });
    project.workInPlace = true;
    project.remoteLink = remoteLink;
    projects.push(project);
    created = true;
  }
  forgetHubGatewayProject(project.id);
  deps.saveProjects();
  deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
  return { project, created };
}
