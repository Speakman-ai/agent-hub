/**
 * What main shares with Hub pages and the bundled local server about this
 * machine's local sessions: the origin gate for Hub pages that may ask about
 * desktop-run sessions (Code mode), and main's REST client for the local
 * server.
 */
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { urlOrigin } from './remote-auth-scope.js';
import type { RepoSource } from './hub-repo-clone.js';

/**
 * Sync query: this machine's desktop runner id, so a page can tell that a
 * desktop-run session's localhost preview is reachable from this window.
 */
export const LOCAL_MACHINE_ID_CHANNEL = 'local-session:machine-id';

/**
 * Whether a page at `senderOrigin` is one of the configured remote Hubs, and
 * never the local UI, which would let the local app act for arbitrary Hubs.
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

export interface HubRecordLike {
  id: string;
  url: string;
  status: string;
}

/** Where a remote project's repo can be cloned from (local server's repo-source route). */
export type RemoteRepoSourceInfo = RepoSource & { remoteProject: { id: string; name: string } };

export class LocalApiError extends Error {}

/** The bundled local server's REST API, as main calls it. */
export interface LocalServerApi {
  listProjects(): Promise<LocalProject[]>;
  /** Where the remote project's repo lives, before any local project exists for it. */
  repoSource(hubId: string, remoteProjectId: string): Promise<RemoteRepoSourceInfo>;
}

function errorMessage(err: unknown, fallback: string): string {
  const msg = (err as Error)?.message;
  return typeof msg === 'string' && msg.trim() ? msg : fallback;
}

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

  async function call<T>(method: string, path: string): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new LocalApiError(
        `The local Agent Hub server did not answer: ${errorMessage(err, 'network error')}`,
      );
    }
    const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (!res.ok) {
      const msg = typeof data?.error === 'string' && data.error ? data.error : `HTTP ${res.status}`;
      throw new LocalApiError(msg);
    }
    return data as T;
  }

  const enc = encodeURIComponent;
  return {
    listProjects: () => call<LocalProject[]>('GET', '/projects'),
    repoSource: (hubId, remoteProjectId) =>
      call<RemoteRepoSourceInfo>(
        'GET',
        `/local/remote-hubs/${enc(hubId)}/projects/${enc(remoteProjectId)}/repo-source`,
      ),
  };
}
