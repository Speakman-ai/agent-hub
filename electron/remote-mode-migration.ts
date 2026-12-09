/**
 * One-time conversion of the desktop app's remote-mode connection into Hub
 * sign-ins and Hub projects of the bundled local server.
 *
 * Remote mode kept three files in the data dir: `connection.json` (the Hub
 * the window loaded, with an optional API key), `auth-token.json` (the JWT
 * that Hub issued) and `remote-orgs.json` (saved servers, some with an API
 * key), plus `active-org.json`. For each Hub found there, the migration signs
 * in through the remote Hub service (the JWT mints a personal key, a saved
 * personal key is reused) and adds every project the user can see on that
 * Hub as a folderless Hub project through the local server. A Hub it cannot
 * sign in to is listed as signed out, so the person can sign in from the
 * project picker or Settings, Remote Hubs.
 *
 * A Hub that failed for a reason that may pass (offline, keystore locked) is
 * retried on the next launch, a few times. Once every Hub is settled the
 * remote-mode fields and the plaintext JWT and API keys are deleted. Progress
 * lives in `remote-mode-migration.json`, so a rerun adds nothing twice.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { looksLikePairingToken } from '../shared/utils/localNetwork.js';
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { isAuthRecordUnexpired, urlOrigin, type ScopedAuthRecord } from './remote-auth-scope.js';
import type { ReuseSources } from './remote-hub-service.js';

export const CONNECTION_FILE = 'connection.json';
export const AUTH_TOKEN_FILE = 'auth-token.json';
export const SAVED_SERVERS_FILE = 'remote-orgs.json';
export const ACTIVE_SERVER_FILE = 'active-org.json';
export const MIGRATION_FILE = 'remote-mode-migration.json';
/**
 * The one-time start project handoff. Kept apart from the migration record:
 * the page consumes it while the migration may still be writing its
 * progress, and a progress write must never bring a consumed handoff back.
 */
export const STARTUP_PROJECT_FILE = 'remote-mode-startup-project.json';

/** Launches a Hub that failed for a passing reason is retried on before it is given up. */
export const MAX_ATTEMPTS = 3;

/** Errors that say the saved sign-in can never work, so retrying is pointless. */
// `mint_failed` is not here: the Hub service reports any unsuccessful key
// creation with it, including 429 and 5xx answers that pass, so it retries.
const FINAL_CODES = new Set([
  'signed_out',
  'not_personal_key',
  'no_reusable_sign_in',
  'invalid_url',
]);

interface SavedServer {
  id?: unknown;
  name?: unknown;
  mode?: unknown;
  remote_url?: unknown;
  api_key?: unknown;
  [field: string]: unknown;
}

interface ConnectionFile {
  mode?: unknown;
  remoteUrl?: unknown;
  apiKey?: unknown;
}

type HubState = 'done' | 'failed' | 'pending';

interface HubProgress {
  state: HubState;
  attempts: number;
  message?: string;
}

/**
 * Finding the project remote mode had open is a step of its own, with its
 * own outcome, so a failed lookup is retried even after the Hub's projects
 * were added and the files naming that Hub were cleaned up.
 */
interface StartupProgress {
  /** The Hub remote mode showed, recorded before the files that name it are removed. */
  hubUrl: string;
  /** `done`: looked up (a project found or none open); `failed`: given up. */
  state: HubState;
  attempts: number;
  message?: string;
}

interface MigrationRecord {
  hubs: Record<string, HubProgress>;
  startup?: StartupProgress;
  completedAt?: string;
}

export interface MigrationHubRecord {
  id: string;
  url: string;
  status: string;
}

export interface RemoteModeMigrationDeps {
  dataDir: string;
  hubs: {
    list(): MigrationHubRecord[];
    addReuse(args: { url: string; label?: string }): Promise<{ hub: MigrationHubRecord }>;
    addSignedOut(args: { url: string; label?: string; message: string }): unknown;
  };
  local: {
    listHubProjects(
      hubId: string,
    ): Promise<Array<{ id: string; name?: string; agentIds?: string[] }>>;
    /** Add a Hub project with no folder; resolves with the local project id, also when it was already added. */
    addHubProject(hubId: string, remoteProjectId: string): Promise<string>;
  };
  /**
   * The agent remote mode last had open on `hubUrl`, read from that Hub
   * page's storage: null when the page has none. Rejects when the page could
   * not be read (offline, timed out), which is retried on a later launch.
   */
  readActiveAgentId?(hubUrl: string): Promise<string | null>;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface MigrationResult {
  /** True when there was nothing left to convert. */
  skipped: boolean;
  hubs: Array<{ url: string; state: HubState; message?: string; projects: number }>;
  /** The start project still waiting to be taken when this run ended; null once the page took it. */
  startupProjectId: string | null;
}

// ── files ──────────────────────────────────────────────────────────────────

function readJson<T>(file: string): T | null {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', mode ? { mode } : undefined);
  renameSync(tmp, file);
}

function removeFile(file: string): void {
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    // Overwrite when unlink fails (a locked file on Windows), so no secret stays.
    try {
      writeFileSync(file, '');
    } catch {}
  }
}

function readConnection(dataDir: string): ConnectionFile | null {
  return readJson<ConnectionFile>(path.join(dataDir, CONNECTION_FILE));
}

function readAuthRecord(dataDir: string): ScopedAuthRecord | null {
  const parsed = readJson<ScopedAuthRecord>(path.join(dataDir, AUTH_TOKEN_FILE));
  return parsed && typeof parsed.token === 'string' ? parsed : null;
}

function readSavedServers(dataDir: string): SavedServer[] {
  const parsed = readJson<unknown>(path.join(dataDir, SAVED_SERVERS_FILE));
  return Array.isArray(parsed)
    ? (parsed.filter((s) => s && typeof s === 'object') as SavedServer[])
    : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Saved credentials in the shape the remote Hub service reuses. Empty once
 * the migration has cleaned the files.
 */
export function readLegacyReuseSources(dataDir: string): ReuseSources {
  const conn = readConnection(dataDir);
  return {
    connection: conn
      ? {
          mode: str(conn.mode) || 'local',
          remoteUrl: str(conn.remoteUrl),
          apiKey: str(conn.apiKey),
        }
      : null,
    authRecord: readAuthRecord(dataDir),
    savedServers: readSavedServers(dataDir).map((s) => ({ ...s })),
  };
}

// ── which Hubs ─────────────────────────────────────────────────────────────

interface HubSource {
  url: string;
  label?: string;
}

/**
 * Hubs remote mode knew about, by normalized base URL: the connection, the
 * JWT's issuer, and saved servers. Desktop pairing connections (another
 * computer's app, not a Hub) are skipped.
 */
export function legacyHubSources(dataDir: string): HubSource[] {
  const out = new Map<string, HubSource>();
  const add = (rawUrl: unknown, label?: string) => {
    const url = normalizeRemoteBase(rawUrl);
    if (url && !out.has(url)) out.set(url, { url, ...(label ? { label } : {}) });
  };
  const conn = readConnection(dataDir);
  const connUrl = str(conn?.remoteUrl);
  if (connUrl && !looksLikePairingToken(str(conn?.apiKey))) add(connUrl);
  const auth = readAuthRecord(dataDir);
  if (auth?.origin) {
    const connBase = normalizeRemoteBase(connUrl);
    // Same rule as the Hub service: keep a configured path prefix on the issuer.
    add(connBase && urlOrigin(connBase) === auth.origin ? connBase : auth.origin);
  }
  for (const s of readSavedServers(dataDir)) {
    if (str(s.mode) && str(s.mode) !== 'remote') continue;
    if (looksLikePairingToken(str(s.api_key))) continue;
    add(s.remote_url, str(s.name) || undefined);
  }
  return [...out.values()];
}

// ── cleanup ────────────────────────────────────────────────────────────────

/**
 * Remove what remote mode saved for the `migrated` Hubs: URLs, the JWT and
 * API keys. Only a Hub that migrated successfully loses them: a Hub that
 * failed keeps its saved sign-in, so no wrong guess about why it failed can
 * cost the user a working credential. `removeAll` is for when every Hub
 * migrated (or there were none). An expired JWT and desktop pairing
 * connections are never useful and always go.
 */
function cleanFiles(dataDir: string, migrated: Set<string>, removeAll: boolean): void {
  const connPath = path.join(dataDir, CONNECTION_FILE);
  const conn = readConnection(dataDir);
  if (conn) {
    const url = normalizeRemoteBase(conn.remoteUrl);
    const pairing = looksLikePairingToken(str(conn.apiKey));
    if (removeAll || pairing || !url || migrated.has(url)) removeFile(connPath);
  }

  const auth = readAuthRecord(dataDir);
  const authPath = path.join(dataDir, AUTH_TOKEN_FILE);
  if (auth) {
    const connBase = normalizeRemoteBase(conn?.remoteUrl);
    const issuer =
      connBase && auth.origin && urlOrigin(connBase) === auth.origin
        ? connBase
        : normalizeRemoteBase(auth.origin);
    if (removeAll || !issuer || migrated.has(issuer) || !isAuthRecordUnexpired(auth)) {
      removeFile(authPath);
    }
  } else if (existsSync(authPath)) {
    removeFile(authPath);
  }

  const serversPath = path.join(dataDir, SAVED_SERVERS_FILE);
  if (existsSync(serversPath)) {
    const keep = removeAll
      ? []
      : readSavedServers(dataDir).filter((s) => {
          const url = normalizeRemoteBase(s.remote_url);
          return !!url && !migrated.has(url) && !looksLikePairingToken(str(s.api_key));
        });
    if (keep.length === 0) removeFile(serversPath);
    else writeJson(serversPath, keep);
  }
  if (removeAll) removeFile(path.join(dataDir, ACTIVE_SERVER_FILE));
}

// ── the migration ──────────────────────────────────────────────────────────

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' ? code : '';
}

function errorMessage(err: unknown): string {
  const msg = (err as Error)?.message;
  return typeof msg === 'string' && msg.trim() ? msg : 'unknown error';
}

function readRecord(dataDir: string): MigrationRecord {
  const rec = readJson<MigrationRecord>(path.join(dataDir, MIGRATION_FILE));
  return rec && typeof rec.hubs === 'object' && rec.hubs ? rec : { hubs: {} };
}

function writeRecord(dataDir: string, rec: MigrationRecord): void {
  writeJson(path.join(dataDir, MIGRATION_FILE), rec);
}

type RemoteProjects = Awaited<ReturnType<RemoteModeMigrationDeps['local']['listHubProjects']>>;

export async function migrateRemoteMode(deps: RemoteModeMigrationDeps): Promise<MigrationResult> {
  const { dataDir } = deps;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const sources = legacyHubSources(dataDir);
  const rec = readRecord(dataDir);
  const result: MigrationResult = {
    skipped: false,
    hubs: [],
    startupProjectId: null,
  };

  if (!rec.startup) {
    const conn = readConnection(dataDir);
    const activeHub = str(conn?.mode) === 'remote' ? normalizeRemoteBase(conn?.remoteUrl) : null;
    if (activeHub && sources.some((src) => src.url === activeHub)) {
      rec.startup = { hubUrl: activeHub, state: 'pending', attempts: 0 };
      writeRecord(dataDir, rec);
    }
  }

  if (sources.length === 0 && rec.startup?.state !== 'pending') {
    // Nothing to sign in to: still drop pairing connections and stray tokens.
    cleanFiles(dataDir, new Set(), true);
    result.skipped = true;
    result.startupProjectId = pendingStartupProjectId(dataDir);
    return result;
  }

  // Project lists read in this run, so the start project lookup need not ask again.
  const listed = new Map<string, { hubId: string; remote: RemoteProjects }>();
  // One start project lookup per launch, whichever call below makes it.
  const run = { listed, startupTried: false };

  for (const source of sources) {
    const progress: HubProgress = rec.hubs[source.url] ?? { state: 'pending', attempts: 0 };
    // A Hub given up on is tried again once the user signed in to it (Settings,
    // Remote Hubs, or the picker): its projects get added and its saved
    // remote-mode secrets removed.
    if (
      progress.state === 'failed' &&
      deps.hubs.list().some((h) => h.url === source.url && h.status === 'ok')
    ) {
      progress.state = 'pending';
      progress.attempts = 0;
    }
    if (progress.state !== 'pending') {
      result.hubs.push({ url: source.url, state: progress.state, projects: 0 });
      continue;
    }
    progress.attempts += 1;
    // A key this app already holds for the Hub is tried first, also when its
    // last check could not reach the Hub: it may well still work, and the
    // remote-mode sign-in may have expired. Only a key the Hub rejects
    // falls back to that saved sign-in.
    let hub =
      deps.hubs.list().find((h) => h.url === source.url && h.status !== 'signed_out') ?? null;
    let projects = 0;
    try {
      let remote: RemoteProjects;
      try {
        if (!hub)
          throw Object.assign(new Error('No key for this Hub yet.'), { code: 'signed_out' });
        remote = await deps.local.listHubProjects(hub.id);
      } catch (err) {
        if (errorCode(err) !== 'signed_out') throw err;
        hub = (await deps.hubs.addReuse({ url: source.url, label: source.label })).hub;
        remote = await deps.local.listHubProjects(hub.id);
      }
      for (const p of remote) {
        await deps.local.addHubProject(hub.id, p.id);
        projects += 1;
      }
      listed.set(source.url, { hubId: hub.id, remote });
      progress.state = 'done';
      delete progress.message;
      log(`[remote-mode-migration] ${source.url}: signed in, ${projects} project(s)`);
    } catch (err) {
      const code = errorCode(err);
      const message = errorMessage(err);
      progress.message = message;
      const final = FINAL_CODES.has(code) || progress.attempts >= MAX_ATTEMPTS;
      if (final) progress.state = 'failed';
      // A Hub we hold a working key for stays as it is; otherwise list it signed out.
      if (!hub) {
        try {
          deps.hubs.addSignedOut({
            url: source.url,
            label: source.label,
            message: `Sign in again to see this Hub's projects. (${message})`,
          });
        } catch (e) {
          log(`[remote-mode-migration] ${source.url}: could not list the Hub: ${errorMessage(e)}`);
          // Not settled while the Hub is not listed: the next launch tries again.
          if (progress.attempts < MAX_ATTEMPTS) progress.state = 'pending';
        }
      }
      log(
        `[remote-mode-migration] ${source.url}: ${final ? 'gave up' : 'will retry'} (${code || 'error'}: ${message})`,
      );
    }
    rec.hubs[source.url] = progress;
    result.hubs.push({
      url: source.url,
      state: progress.state,
      ...(progress.message ? { message: progress.message } : {}),
      projects,
    });
    writeRecord(dataDir, rec);
    // As soon as the shown Hub is done, so the window need not wait for the others.
    if (source.url === rec.startup?.hubUrl) {
      await findStartupProject(deps, rec, run, log);
      writeRecord(dataDir, rec);
    }
  }

  // A lookup left from an earlier launch (its Hub was done then).
  await findStartupProject(deps, rec, run, log);
  writeRecord(dataDir, rec);

  const migrated = new Set(result.hubs.filter((h) => h.state === 'done').map((h) => h.url));
  const allSettled = result.hubs.every((h) => h.state !== 'pending');
  cleanFiles(dataDir, migrated, migrated.size === sources.length);
  if (allSettled && rec.startup?.state !== 'pending') rec.completedAt = now().toISOString();
  writeRecord(dataDir, rec);
  result.startupProjectId = pendingStartupProjectId(dataDir);
  return result;
}

/**
 * Map the agent remote mode had open to the local copy of its project and
 * leave it for the window. Waits for its Hub's projects to be added; a read
 * that fails is retried on later launches (up to MAX_ATTEMPTS), unlike a
 * read that finds nothing open.
 */
async function findStartupProject(
  deps: RemoteModeMigrationDeps,
  rec: MigrationRecord,
  run: { listed: Map<string, { hubId: string; remote: RemoteProjects }>; startupTried: boolean },
  log: (message: string) => void,
): Promise<void> {
  const step = rec.startup;
  if (!step || step.state !== 'pending' || run.startupTried) return;
  const hubState = rec.hubs[step.hubUrl]?.state;
  if (hubState === 'failed' || !deps.readActiveAgentId) {
    step.state = 'failed';
    return;
  }
  if (hubState !== 'done') return;
  run.startupTried = true;
  step.attempts += 1;
  try {
    const agentId = await deps.readActiveAgentId(step.hubUrl);
    if (agentId) {
      let known = run.listed.get(step.hubUrl);
      if (!known) {
        const hub = deps.hubs
          .list()
          .find((h) => h.url === step.hubUrl && h.status !== 'signed_out');
        if (!hub) {
          throw Object.assign(new Error('Not signed in to this Hub.'), { code: 'signed_out' });
        }
        known = { hubId: hub.id, remote: await deps.local.listHubProjects(hub.id) };
      }
      const owner = known.remote.find((p) => p.agentIds?.includes(agentId));
      if (owner) {
        // Already added with the Hub's projects: this returns its local id.
        const localId = await deps.local.addHubProject(known.hubId, owner.id);
        writeJson(path.join(deps.dataDir, STARTUP_PROJECT_FILE), { projectId: localId });
      }
    }
    step.state = 'done';
    delete step.message;
  } catch (err) {
    step.message = errorMessage(err);
    if (step.attempts >= MAX_ATTEMPTS) step.state = 'failed';
    log(
      `[remote-mode-migration] start project: ${step.state === 'failed' ? 'gave up' : 'will retry'} (${step.message})`,
    );
  }
}

function pendingStartupProjectId(dataDir: string): string | null {
  const id = readJson<{ projectId?: unknown }>(path.join(dataDir, STARTUP_PROJECT_FILE))?.projectId;
  return typeof id === 'string' && id ? id : null;
}

/** Main to the local UI: the start project became available after the window loaded. */
export const STARTUP_PROJECT_READY_CHANNEL = 'remote-mode-migration:startup-project-ready';

/**
 * Wait for the migration at most `waitMs`, so launch is never blocked for
 * long. When it finishes later with a start project, `onLateStartupProject`
 * runs so the already loaded window can still open on it.
 */
export async function awaitMigrationWithDeadline(
  run: Promise<MigrationResult | void>,
  opts: { waitMs: number; onLateStartupProject: (projectId: string) => void },
): Promise<'done' | 'deadline'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const settled = run.then(
    (result) => {
      const id = result ? result.startupProjectId : null;
      if (late && id) opts.onLateStartupProject(id);
    },
    () => {},
  );
  const outcome = await Promise.race([
    settled.then(() => 'done' as const),
    new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), opts.waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (outcome === 'deadline') late = true;
  return outcome;
}

/**
 * The project the window should open on after a migration, or null. Reading
 * does not consume it: the page acknowledges it only once it selected the
 * project, so a page that could not yet (its agents not loaded) tries again.
 */
export function peekStartupProjectId(dataDir: string): string | null {
  return pendingStartupProjectId(dataDir);
}

/** The page opened on `projectId`: hand it out no more. A stale id is ignored. */
export function acknowledgeStartupProjectId(dataDir: string, projectId: unknown): boolean {
  const id = pendingStartupProjectId(dataDir);
  if (!id || id !== projectId) return false;
  removeFile(path.join(dataDir, STARTUP_PROJECT_FILE));
  return true;
}

// ── local server calls ─────────────────────────────────────────────────────

/** `local` deps over the bundled server's REST API (local mode trusts loopback). */
export function createMigrationLocalApi(
  apiBase: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): RemoteModeMigrationDeps['local'] {
  const base = apiBase.replace(/\/+$/, '');
  async function call(method: string, p: string, body?: unknown) {
    const res = await fetchImpl(`${base}${p}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, data };
  }
  const fail = (status: number, data: Record<string, unknown> | null): never => {
    const err = new Error(
      typeof data?.error === 'string' ? data.error : `The local server answered HTTP ${status}.`,
    ) as Error & { code?: string };
    if (typeof data?.code === 'string') err.code = data.code;
    throw err;
  };
  return {
    async listHubProjects(hubId) {
      const { status, data } = await call(
        'GET',
        `/local/remote-hubs/${encodeURIComponent(hubId)}/projects`,
      );
      if (status !== 200) return fail(status, data);
      // Only a well-formed list counts; anything else is retried, never read
      // as a Hub with no projects.
      const projects = data?.projects;
      if (
        !Array.isArray(projects) ||
        !projects.every((p) => !!p && typeof (p as { id?: unknown }).id === 'string')
      ) {
        throw Object.assign(new Error('The local server answered with no project list.'), {
          code: 'unreachable',
        });
      }
      return projects as Array<{ id: string; name?: string; agentIds?: string[] }>;
    },
    async addHubProject(hubId, remoteProjectId) {
      const { status, data } = await call('POST', '/local/linked-projects', {
        hubId,
        remoteProjectId,
      });
      const project = data?.project as { id?: unknown } | undefined;
      if ((status === 200 || status === 201) && typeof project?.id === 'string') return project.id;
      const existing = data?.projectId;
      if (status === 409 && data?.code === 'already_added' && typeof existing === 'string') {
        return existing;
      }
      return fail(status, data);
    },
  };
}
