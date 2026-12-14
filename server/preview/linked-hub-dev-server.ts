/**
 * The dev server of a linked project, read from its Hub project. A project
 * linked to a Hub keeps its settings there, so the local copy usually has no
 * `prEnv.devServer` and a local session's Start preview would refuse.
 */
import { gatewayLinkFor, hubGatewayFetch } from '../hub-gateway.js';
import { isDevServerConfigured } from '../dev-server-config.js';
import type { Project } from '../types.js';

/** Reads a Hub path as JSON; returns `undefined` when it could not. */
export type HubProjectReader = (project: Project, path: string) => Promise<unknown>;

const readThroughGateway: HubProjectReader = async (project, path) => {
  const link = gatewayLinkFor(project);
  if (!link) return undefined;
  const { res, done } = await hubGatewayFetch({ project, link }, path, {
    headers: { Accept: 'application/json' },
  });
  try {
    return res.ok ? await res.json() : undefined;
  } finally {
    done();
  }
};

/** The Hub project's raw `prEnv.devServer`, or null when there is none or the Hub can't be read. */
export async function linkedHubDevServer(
  project: Project,
  read: HubProjectReader = readThroughGateway,
): Promise<Record<string, unknown> | null> {
  const remoteId = project.remoteLink?.projectId;
  if (!remoteId) return null;
  let body: unknown;
  try {
    body = await read(project, `/api/projects/${encodeURIComponent(remoteId)}`);
  } catch {
    return null;
  }
  const devServer = (body as { prEnv?: { devServer?: unknown } } | null | undefined)?.prEnv
    ?.devServer;
  if (!devServer || typeof devServer !== 'object' || Array.isArray(devServer)) return null;
  return isDevServerConfigured(devServer as Record<string, unknown>)
    ? (devServer as Record<string, unknown>)
    : null;
}

/**
 * The project to boot a preview with: unchanged when it has its own dev
 * server, else with the Hub project's dev server filled in.
 */
export async function withLinkedHubDevServer(
  project: Project,
  read?: HubProjectReader,
): Promise<Project> {
  if (isDevServerConfigured(project.prEnv?.devServer)) return project;
  const devServer = await linkedHubDevServer(project, read);
  if (!devServer) return project;
  return {
    ...project,
    prEnv: { ...(project.prEnv ?? { enabled: false }), devServer },
  } as Project;
}
