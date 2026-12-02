/**
 * Start a session on the bundled local server from a remote Hub page.
 *
 * The remote Hub UI, loaded in Electron, asks main to open a local session
 * for one of its projects. Main finds the local folder linked to that remote
 * project (linking one on the spot when there is none), starts a session on
 * the local server and shows it in a window of its own, one per folder.
 *
 * Trust stays one way: the remote page can only ask for this, and only from
 * a Hub the user configured. Nothing here runs code the Hub sends.
 */
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { urlOrigin } from './remote-auth-scope.js';
import { noRepoMessage, type RepoSource } from './hub-repo-clone.js';

export const START_LOCAL_SESSION_CHANNEL = 'local-session:start';
/** Sync query the preload makes to decide whether to expose the bridge. */
export const LOCAL_SESSION_ALLOWED_CHANNEL = 'local-session:allowed';
/** Whether a remote project already has a linked folder on this machine. */
export const LOCAL_SESSION_STATUS_CHANNEL = 'local-session:status';
/** Main to page: `{ projectId, message }` while a local session starts (clone output). */
export const LOCAL_SESSION_PROGRESS_CHANNEL = 'local-session:progress';

export interface StartLocalSessionRequest {
  hubUrl: string;
  projectId: string;
  agentId: string | null;
  /** Display name of the remote project, for the folder picker title. */
  projectName: string | null;
}

export type StartLocalSessionResult =
  | { ok: true; sessionId: string; windowReused: boolean }
  | { ok: false; error: string; cancelled?: boolean };

// ── input and origin checks ────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseStartLocalSessionRequest(
  raw: unknown,
): { ok: true; value: StartLocalSessionRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Missing request.' };
  const r = raw as Record<string, unknown>;
  const hubUrl = normalizeRemoteBase(r.hubUrl);
  if (!hubUrl) return { ok: false, error: 'hubUrl must be an http(s) Hub URL.' };
  const projectId = typeof r.projectId === 'string' ? r.projectId.trim() : '';
  if (!ID_RE.test(projectId)) return { ok: false, error: 'projectId is not a valid project id.' };
  let agentId: string | null = null;
  if (r.agentId !== undefined && r.agentId !== null && r.agentId !== '') {
    agentId = typeof r.agentId === 'string' ? r.agentId.trim() : '';
    if (!ID_RE.test(agentId)) return { ok: false, error: 'agentId is not a valid agent id.' };
  }
  const projectName =
    typeof r.projectName === 'string' && r.projectName.trim()
      ? r.projectName.trim().slice(0, 200)
      : null;
  return { ok: true, value: { hubUrl, projectId, agentId, projectName } };
}

/**
 * Whether a page at `senderOrigin` may call the bridge: it must be one of
 * the configured remote Hubs and never the local UI, which would let the
 * local app link folders to arbitrary Hubs through it.
 */
export function isAllowedBridgeOrigin(
  senderOrigin: string | null | undefined,
  opts: { remoteBases: Array<string | null | undefined>; localOrigins: string[] },
): boolean {
  const origin = urlOrigin(senderOrigin ?? null);
  if (!origin) return false;
  if (opts.localOrigins.some((o) => urlOrigin(o) === origin)) return false;
  return opts.remoteBases.some((b) => {
    const base = normalizeRemoteBase(b);
    return !!base && urlOrigin(base) === origin;
  });
}

/**
 * Whether a session window may navigate to `url`: its exact origin must be
 * one of the local UI origins. A prefix test would let
 * `http://localhost:3051@evil.example/` or `http://localhost:30510/` through.
 */
export function isLocalUiUrl(url: string, localOrigins: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const origin = urlOrigin(parsed.href);
  return !!origin && localOrigins.some((o) => urlOrigin(o) === origin);
}

/**
 * Gate and parse one bridge call. The sender must be a configured remote Hub
 * and may only ask about its own projects (`hubUrl` on the sender's origin).
 */
export function authorizeStartLocalSession(
  senderOrigin: string | null | undefined,
  raw: unknown,
  opts: { remoteBases: Array<string | null | undefined>; localOrigins: string[] },
): { ok: true; value: StartLocalSessionRequest } | { ok: false; error: string } {
  if (!isAllowedBridgeOrigin(senderOrigin, opts)) {
    return { ok: false, error: 'Only a configured remote Hub can start a local session.' };
  }
  const parsed = parseStartLocalSessionRequest(raw);
  if (!parsed.ok) return parsed;
  if (urlOrigin(parsed.value.hubUrl) !== urlOrigin(senderOrigin ?? null)) {
    return { ok: false, error: 'A Hub can only start local sessions for its own projects.' };
  }
  return parsed;
}

export interface LocalSessionStatusRequest {
  hubUrl: string;
  projectId: string;
}

export interface LocalSessionStatus {
  linked: boolean;
  folderName?: string;
}

/** Same gate as starting a session: a configured remote Hub, asking about its own projects. */
export function authorizeLocalSessionStatus(
  senderOrigin: string | null | undefined,
  raw: unknown,
  opts: { remoteBases: Array<string | null | undefined>; localOrigins: string[] },
): { ok: true; value: LocalSessionStatusRequest } | { ok: false; error: string } {
  const parsed = authorizeStartLocalSession(senderOrigin, raw, opts);
  if (!parsed.ok) return parsed;
  return { ok: true, value: { hubUrl: parsed.value.hubUrl, projectId: parsed.value.projectId } };
}

// ── the flow ───────────────────────────────────────────────────────────────

export interface LocalAgent {
  id: string;
  role?: string | null;
}

export interface LocalProject {
  id: string;
  name?: string;
  cwd: string;
  agents: LocalAgent[];
  remoteLink?: { hubId?: string; hubUrl?: string; projectId?: string } | null;
}

export interface LinkCheckResult {
  verdict: 'matched' | 'missing' | 'not_git_repo' | 'not_hosted';
  expectedUrl: string;
  suggestedRemoteName: string;
  remoteProject: { id: string; name: string };
  message: string;
}

/** Where a remote project's repo can be cloned from (local server's repo-source route). */
export type RemoteRepoSourceInfo = RepoSource & { remoteProject: { id: string; name: string } };

export class LocalApiError extends Error {}

/** The bundled local server's REST API, as main calls it. */
export interface LocalServerApi {
  listProjects(): Promise<LocalProject[]>;
  openFolder(path: string): Promise<{ project: LocalProject; created: boolean }>;
  deleteProject(projectId: string): Promise<void>;
  checkLink(projectId: string, hubId: string, remoteProjectId: string): Promise<LinkCheckResult>;
  /** Where the remote project's repo lives, before any local project exists for it. */
  repoSource(hubId: string, remoteProjectId: string): Promise<RemoteRepoSourceInfo>;
  link(
    projectId: string,
    body: {
      hubId: string;
      remoteProjectId: string;
      gitRemote?: { action: 'add'; name: string };
    },
  ): Promise<void>;
  createSession(agentId: string): Promise<{ id: string }>;
  /**
   * Finish the local server's first run so its setup screen never opens in
   * a session window: create the local Owner when there is none, else mark
   * onboarding complete.
   */
  ensureSetup(username: string): Promise<void>;
}

export interface HubRecordLike {
  id: string;
  url: string;
  status: string;
}

export interface BridgeHubs {
  list(): HubRecordLike[];
  candidates(): Array<{ url: string }>;
  addReuse(args: { url: string }): Promise<{ hub: HubRecordLike }>;
}

export type FolderSource = 'pick' | 'clone';

export interface BridgeDialogs {
  /** Pick an existing checkout or clone the repo; null when cancelled. */
  chooseFolderSource(args: { projectName: string }): Promise<FolderSource | null>;
  pickFolder(title: string): Promise<string | null>;
  confirmAddRemote(args: {
    projectName: string;
    remoteName: string;
    url: string;
    folder: string;
  }): Promise<boolean>;
}

export interface BridgeDeps {
  api: LocalServerApi;
  hubs: BridgeHubs;
  dialogs: BridgeDialogs;
  /**
   * Clone the project's repo into `<parent>/<project id>` from where `repo`
   * says it lives: the Hub with the stored key for `hubUrl`, or GitHub with
   * the user's own git auth. Never throws; a failure has removed what it wrote.
   */
  cloneRepo(args: {
    hubUrl: string;
    projectId: string;
    projectName: string;
    repo: RepoSource;
    parent: string;
    onProgress: (line: string) => void;
  }): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
  /** Progress for the page that asked, e.g. clone output. */
  progress?(message: string): void;
  /** Name for the local Owner when the local server has none yet. */
  localUsername: string;
  openWindow(args: {
    folder: string;
    sessionId: string;
    agentId: string;
  }): Promise<{ reused: boolean }>;
}

function errorMessage(err: unknown, fallback: string): string {
  const msg = (err as Error)?.message;
  return typeof msg === 'string' && msg.trim() ? msg : fallback;
}

/** Same hub as the request: the stored id when present, else the URL. */
function linkMatches(project: LocalProject, req: LocalSessionStatusRequest, hubIds: Set<string>) {
  const link = project.remoteLink;
  if (!link || link.projectId !== req.projectId) return false;
  if (link.hubId && hubIds.has(link.hubId)) return true;
  return normalizeRemoteBase(link.hubUrl) === req.hubUrl;
}

/** A username the local server accepts for its Owner, from the OS account name. */
export function localOwnerName(raw: string | null | undefined): string {
  const name = (raw ?? '').replace(/[^A-Za-z0-9._@-]+/g, '').slice(0, 64);
  return name || 'owner';
}

/** The requested agent when the project has it (by id or role), else its dev agent. */
export function chooseLocalAgent(project: LocalProject, requested: string | null): string | null {
  const agents = Array.isArray(project.agents) ? project.agents : [];
  if (requested) {
    const hit = agents.find((a) => a.id === requested) ?? agents.find((a) => a.role === requested);
    if (hit) return hit.id;
  }
  const dev =
    agents.find((a) => a.id === `${project.id}-dev`) ??
    agents.find((a) => a.role === 'dev') ??
    agents[0];
  return dev?.id ?? null;
}

/** The local project linked to `req.projectId` on `req.hubUrl`, if any. */
async function findLinkedProject(
  deps: { api: Pick<LocalServerApi, 'listProjects'>; hubs: Pick<BridgeHubs, 'list'> },
  req: LocalSessionStatusRequest,
): Promise<LocalProject | null> {
  // Only ids of the requested Hub: another Hub may have a project with the same id.
  const hubIds = new Set(
    deps.hubs
      .list()
      .filter((h) => normalizeRemoteBase(h.url) === req.hubUrl)
      .map((h) => h.id),
  );
  const projects = await deps.api.listProjects();
  return projects.find((p) => linkMatches(p, req, hubIds)) ?? null;
}

function folderBasename(folder: string): string {
  const parts = folder.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

/**
 * Whether the remote project has a linked folder here. A local server that
 * does not answer reads as not linked: the button still works, it just asks
 * for a folder.
 */
export async function localSessionStatus(
  deps: { api: Pick<LocalServerApi, 'listProjects'>; hubs: Pick<BridgeHubs, 'list'> },
  req: LocalSessionStatusRequest,
): Promise<LocalSessionStatus> {
  try {
    const linked = await findLinkedProject(deps, req);
    return linked ? { linked: true, folderName: folderBasename(linked.cwd) } : { linked: false };
  } catch {
    return { linked: false };
  }
}

async function ensureHub(deps: BridgeDeps, hubUrl: string): Promise<HubRecordLike | string> {
  const stored = deps.hubs.list().find((h) => h.url === hubUrl);
  if (stored && stored.status !== 'signed_out') return stored;
  if (deps.hubs.candidates().some((c) => c.url === hubUrl)) {
    try {
      return (await deps.hubs.addReuse({ url: hubUrl })).hub;
    } catch (err) {
      return `Could not sign this app in to ${hubUrl}: ${errorMessage(err, 'unknown error')}`;
    }
  }
  return stored
    ? `This app is signed out of ${hubUrl}. Sign in again under Settings, Remote Hubs, then try again.`
    : `This app is not signed in to ${hubUrl}. Add it under Settings, Remote Hubs, then try again.`;
}

/**
 * Find or create the linked local project. Returns the project or a result
 * to hand back. A project this call created is deleted again when linking
 * fails, so an abort never leaves a stray or half-linked project.
 */
async function resolveLinkedProject(
  deps: BridgeDeps,
  req: StartLocalSessionRequest,
): Promise<LocalProject | StartLocalSessionResult> {
  const linked = await findLinkedProject(deps, req);
  if (linked) return linked;

  const hub = await ensureHub(deps, req.hubUrl);
  if (typeof hub === 'string') return { ok: false, error: hub };

  const label = req.projectName || req.projectId;
  const source = await deps.dialogs.chooseFolderSource({ projectName: label });
  if (!source) return { ok: false, cancelled: true, error: 'No folder was chosen.' };
  let folder: string | null;
  if (source === 'clone') {
    // Before the folder picker, so a project with nothing to clone fails fast.
    let repo: RemoteRepoSourceInfo;
    try {
      repo = await deps.api.repoSource(hub.id, req.projectId);
    } catch (err) {
      return {
        ok: false,
        error: `Could not find where ${label}'s repository lives: ${errorMessage(err, 'unknown error')}`,
      };
    }
    const name = req.projectName || repo.remoteProject?.name || req.projectId;
    if (repo.source !== 'hub' && repo.source !== 'github') {
      return { ok: false, error: noRepoMessage(name, hub.url) };
    }
    const parent = await deps.dialogs.pickFolder(`Choose where to clone ${label}`);
    if (!parent) return { ok: false, cancelled: true, error: 'No folder was chosen.' };
    deps.progress?.(
      repo.source === 'github'
        ? `Cloning ${label} from GitHub (${repo.githubRepo})...`
        : `Cloning ${label}...`,
    );
    const cloned = await deps.cloneRepo({
      hubUrl: hub.url,
      projectId: req.projectId,
      projectName: name,
      repo:
        repo.source === 'github'
          ? { source: 'github', githubRepo: repo.githubRepo, githubUrls: repo.githubUrls }
          : { source: 'hub' },
      parent,
      onProgress: (line) => deps.progress?.(line),
    });
    if (!cloned.ok) return { ok: false, error: cloned.error };
    deps.progress?.('Linking the clone...');
    folder = cloned.path;
  } else {
    folder = await deps.dialogs.pickFolder(`Choose the local folder for ${label}`);
    if (!folder) return { ok: false, cancelled: true, error: 'No folder was chosen.' };
  }

  const { project, created } = await deps.api.openFolder(folder);
  const abort = async (error: string, cancelled = false): Promise<StartLocalSessionResult> => {
    if (created) {
      await deps.api.deleteProject(project.id).catch(() => {});
    }
    return cancelled ? { ok: false, cancelled: true, error } : { ok: false, error };
  };

  const other = project.remoteLink;
  if (other?.projectId) {
    return abort(
      `${folder} is already linked to ${other.projectId} on ${other.hubUrl ?? 'another Hub'}. Unlink it in the project's settings first.`,
    );
  }

  try {
    const check = await deps.api.checkLink(project.id, hub.id, req.projectId);
    if (check.verdict === 'not_git_repo' || check.verdict === 'not_hosted') {
      return abort(check.message);
    }
    if (check.verdict === 'missing') {
      const ok = await deps.dialogs.confirmAddRemote({
        projectName: check.remoteProject.name,
        remoteName: check.suggestedRemoteName,
        url: check.expectedUrl,
        folder,
      });
      if (!ok) return abort('The folder was not linked.', true);
      await deps.api.link(project.id, {
        hubId: hub.id,
        remoteProjectId: req.projectId,
        gitRemote: { action: 'add', name: check.suggestedRemoteName },
      });
    } else {
      await deps.api.link(project.id, { hubId: hub.id, remoteProjectId: req.projectId });
    }
  } catch (err) {
    return abort(errorMessage(err, 'Could not link the folder.'));
  }
  return project;
}

export async function startLocalSession(
  deps: BridgeDeps,
  req: StartLocalSessionRequest,
): Promise<StartLocalSessionResult> {
  try {
    const resolved = await resolveLinkedProject(deps, req);
    if ('ok' in resolved) return resolved;
    const project = resolved;
    const agentId = chooseLocalAgent(project, req.agentId);
    if (!agentId)
      return { ok: false, error: `${project.cwd} has no agent to start a session with.` };
    // The window must never land on the local setup screen, so no setup, no window.
    try {
      await deps.api.ensureSetup(deps.localUsername);
    } catch (err) {
      return {
        ok: false,
        error: `Could not finish the local app's first-run setup: ${errorMessage(err, 'unknown error')}. Open the desktop app's own window to finish setup, then try again.`,
      };
    }
    const session = await deps.api.createSession(agentId);
    const { reused } = await deps.openWindow({
      folder: project.cwd,
      sessionId: session.id,
      agentId,
    });
    return { ok: true, sessionId: session.id, windowReused: reused };
  } catch (err) {
    return { ok: false, error: errorMessage(err, 'Could not start the local session.') };
  }
}

// ── windows, one per folder ────────────────────────────────────────────────

export interface WindowLike {
  isDestroyed(): boolean;
  loadURL(url: string): Promise<unknown>;
  focus(): void;
  show?(): void;
  isMinimized?(): boolean;
  restore?(): void;
  once(event: 'closed', listener: () => void): unknown;
  webContents: { id: number };
}

export interface LocalSessionWindowDeps<W extends WindowLike> {
  /** Real path of a folder, so two spellings of one folder share a window. */
  realpath(folder: string): string;
  createWindow(title: string): W;
  /** The local UI URL that opens straight on the session. */
  sessionUrl(sessionId: string, agentId: string): string;
  basename(folder: string): string;
}

/** The local UI hash that opens a session, read by the client's navigation. */
export function sessionDeepLinkHash(sessionId: string, agentId: string): string {
  const params = new URLSearchParams({ session: sessionId, agent: agentId });
  return `#/chat?${params.toString()}`;
}

export function createLocalSessionWindows<W extends WindowLike>(deps: LocalSessionWindowDeps<W>) {
  const byFolder = new Map<string, W>();

  function keyFor(folder: string): string {
    try {
      return deps.realpath(folder);
    } catch {
      return folder;
    }
  }

  // A failed load shows Chromium's error page in the window; the session
  // exists either way, so it is not a reason to report failure.
  async function load(win: W, url: string): Promise<void> {
    try {
      await win.loadURL(url);
    } catch (err) {
      console.warn('[local-session] window load failed:', (err as Error)?.message || err);
    }
  }

  async function open(args: {
    folder: string;
    sessionId: string;
    agentId: string;
  }): Promise<{ reused: boolean; window: W }> {
    const key = keyFor(args.folder);
    const url = deps.sessionUrl(args.sessionId, args.agentId);
    const existing = byFolder.get(key);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized?.()) existing.restore?.();
      existing.focus();
      await load(existing, url);
      return { reused: true, window: existing };
    }
    if (existing) byFolder.delete(key);

    const win = deps.createWindow(deps.basename(key) || key);
    byFolder.set(key, win);
    win.once('closed', () => {
      if (byFolder.get(key) === win) byFolder.delete(key);
    });
    await load(win, url);
    return { reused: false, window: win };
  }

  /** True for the web contents of a local session window. */
  function ownsWebContents(id: number): boolean {
    for (const win of byFolder.values()) {
      if (!win.isDestroyed() && win.webContents.id === id) return true;
    }
    return false;
  }

  return { open, ownsWebContents, size: () => byFolder.size };
}

// ── local server REST client ───────────────────────────────────────────────

/**
 * `LocalServerApi` over HTTP. The bundled server runs in local mode, which
 * trusts loopback callers, so no credentials are sent.
 */
export function createLocalServerApi(
  apiBase: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000,
): LocalServerApi {
  const base = apiBase.replace(/\/+$/, '');

  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new LocalApiError(
        `The local Agent Hub server did not answer: ${errorMessage(err, 'network error')}`,
      );
    }
    const data =
      res.status === 204
        ? null
        : ((await res.json().catch(() => null)) as { error?: unknown } | null);
    if (!res.ok) {
      const msg = typeof data?.error === 'string' && data.error ? data.error : `HTTP ${res.status}`;
      throw new LocalApiError(msg);
    }
    return { status: res.status, data: data as T };
  }

  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> =>
    (await request<T>(method, path, body)).data;

  const enc = encodeURIComponent;
  return {
    listProjects: () => call<LocalProject[]>('GET', '/projects'),
    openFolder: async (path) => {
      // 201 means a new project, 200 the one that already uses the folder.
      const { status, data } = await request<LocalProject>('POST', '/projects/open-folder', {
        path,
      });
      return { project: data, created: status === 201 };
    },
    deleteProject: (id) => call<void>('DELETE', `/projects/${enc(id)}`),
    checkLink: (id, hubId, remoteProjectId) =>
      call<LinkCheckResult>(
        'GET',
        `/local/projects/${enc(id)}/remote-link/check?${new URLSearchParams({ hubId, remoteProjectId })}`,
      ),
    repoSource: (hubId, remoteProjectId) =>
      call<RemoteRepoSourceInfo>(
        'GET',
        `/local/remote-hubs/${enc(hubId)}/projects/${enc(remoteProjectId)}/repo-source`,
      ),
    link: (id, body) => call<void>('PUT', `/local/projects/${enc(id)}/remote-link`, body),
    createSession: (agentId) =>
      call<{ id: string }>('POST', `/agents/${enc(agentId)}/sessions`, {}),
    ensureSetup: async (username) => {
      const status = await call<{
        authConfigured?: boolean;
        onboardingComplete?: boolean;
      } | null>('GET', '/setup/status');
      if (status?.authConfigured === false) {
        try {
          await call<unknown>('POST', '/auth/local-setup', { username });
          return;
        } catch (err) {
          // Another window created the Owner first; finish onboarding below.
          if (!/already configured/i.test(errorMessage(err, ''))) throw err;
        }
      } else if (status?.onboardingComplete !== false) {
        return;
      }
      await call<unknown>('POST', '/setup/complete', {});
    },
  };
}
