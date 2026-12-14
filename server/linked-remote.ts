/**
 * Calls from this desktop app to the Hub project a local project is linked
 * to, with the user's key from the desktop app held only for the request.
 */
import { isLocalBundledServer } from './local-mode.js';
import { RemoteHubBridgeError, remoteHubFetch, remoteKeyRejected } from './remote-hubs.js';
import type { Project, ProjectRemoteLink } from './types.js';

export const REMOTE_PROXY_TIMEOUT_MS = 30_000;
export const BOARD_URL_ENV = 'AGENT_HUB_BOARD_URL';
export const BOARD_PROJECT_ENV = 'AGENT_HUB_BOARD_PROJECT_ID';

type RemoteTarget = Pick<ProjectRemoteLink, 'hubUrl' | 'projectId'>;

/**
 * The project's remote link when its sessions should read the remote wiki.
 * Holds for every linked project, worktree or in place, matching the gateway
 * that sends their agents' wiki calls to the Hub.
 */
export function linkedRemoteFor(project: Project | null | undefined): ProjectRemoteLink | null {
  if (!isLocalBundledServer() || !project?.remoteLink) return null;
  const link = project.remoteLink;
  return link.hubUrl && link.projectId ? link : null;
}

/**
 * Board target of a linked project's session: this server, where the Hub
 * gateway forwards the board, wiki and skill calls of agents to the Hub
 * project. Prompts the Hub builds for a session run here (Skill Builder's save
 * step) name these variables, so they are set for every linked project.
 */
export function applyLinkedBoardSpawnEnv(
  env: Record<string, string | undefined>,
  project: Project | null | undefined,
  apiBase: string,
): void {
  if (!isLocalBundledServer() || !project?.remoteLink) return;
  env[BOARD_URL_ENV] = apiBase.replace(/\/+$/, '');
  env[BOARD_PROJECT_ENV] = project.id;
}

export function remoteHost(hubUrl: string): string {
  try {
    return new URL(hubUrl).host;
  } catch {
    return hubUrl;
  }
}

export class RemoteBoardError extends Error {
  constructor(
    readonly code: 'remote_unreachable' | 'signed_out' | 'unavailable' | 'not_linked',
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function signedOut(hubUrl: string): RemoteBoardError {
  return new RemoteBoardError(
    'signed_out',
    422,
    `Signed out of the remote Hub ${remoteHost(hubUrl)}. Sign in again in Settings > Remote Hubs.`,
  );
}

function unreachable(hubUrl: string): RemoteBoardError {
  return new RemoteBoardError(
    'remote_unreachable',
    502,
    `remote Hub unreachable: ${remoteHost(hubUrl)}`,
  );
}

/**
 * `remoteHubFetch` with the failures callers care about turned into
 * `RemoteBoardError`: no key or a rejected key is `signed_out`, a network
 * error or timeout is `remote_unreachable`. Other HTTP errors come back as is.
 */
export async function linkedRemoteFetch(
  target: RemoteTarget,
  path: string,
  init: RequestInit = {},
  timeoutMs = REMOTE_PROXY_TIMEOUT_MS,
): Promise<Response> {
  let res: Response;
  try {
    res = await remoteHubFetch(target.hubUrl, path, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof RemoteHubBridgeError) {
      if (err.code === 'signed_out' || err.code === 'unknown_hub') throw signedOut(target.hubUrl);
      throw new RemoteBoardError('unavailable', 503, err.message);
    }
    throw unreachable(target.hubUrl);
  }
  if (await remoteKeyRejected(res)) throw signedOut(target.hubUrl);
  return res;
}
