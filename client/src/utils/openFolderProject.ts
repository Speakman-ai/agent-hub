import { getApiBase, getAuthHeaders } from './connection';
import { isLocalBundledDeployment } from './auth';

/**
 * Open Folder is a local desktop feature: the server must be a local bundled
 * deployment (read from the connected server, so it disappears on a hosted
 * Hub) and there must be a way to pick a folder.
 */
export function isOpenFolderAvailable(
  localMode: boolean = isLocalBundledDeployment(),
  electronAPI: Window['electronAPI'] = typeof window === 'undefined'
    ? undefined
    : window.electronAPI,
): boolean {
  return localMode && typeof electronAPI?.selectDirectory === 'function';
}

/** Ask the desktop shell for a folder; null when the user cancels. */
export async function pickFolder(
  electronAPI: Window['electronAPI'] = window.electronAPI,
): Promise<string | null> {
  const dir = await electronAPI?.selectDirectory?.();
  return typeof dir === 'string' && dir.trim() ? dir : null;
}

/**
 * Create a project from a local folder in one step (folder as cwd, one dev
 * agent, work in place), or get back the project that already uses it.
 */
export async function openFolderAsProject(args: {
  path: string;
  name?: string;
  engine?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<{ project: any; created: boolean }> {
  const doFetch = args.fetchImpl ?? fetch;
  const body: Record<string, string> = { path: args.path.trim() };
  if (args.name?.trim()) body.name = args.name.trim();
  if (args.engine) body.engine = args.engine;
  const res = await doFetch(`${getApiBase()}/projects/open-folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || `Open folder failed: ${res.status}`);
  }
  return { project: await res.json(), created: res.status === 201 };
}

/** The dev agent Open Folder creates, falling back to the first dev agent. */
export function openFolderDevAgentId(project: any): string | null {
  const agents: any[] = Array.isArray(project?.agents) ? project.agents : [];
  const preferred = agents.find((a) => a?.id === `${project?.id}-dev`);
  const dev = preferred || agents.find((a) => a?.role === 'dev') || agents[0];
  return dev?.id ?? null;
}

interface ReopenableSession {
  id?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  deleted_at?: string | null;
}

/**
 * The session File > Open Recent reopens: the most recently updated live
 * session across every agent of the project. Null when it has none.
 */
export async function lastOpenFolderSession<S extends ReopenableSession>(
  project: any,
  getSessions: (agentId: string) => Promise<S[]>,
): Promise<S | null> {
  const agents: any[] = Array.isArray(project?.agents) ? project.agents : [];
  const ids = [...new Set(agents.map((a) => a?.id).filter((id) => typeof id === 'string' && id))];
  const lists = await Promise.all(
    ids.map((agentId) => getSessions(agentId).catch(() => [] as S[])),
  );
  const stamp = (s: S) => s.updated_at || s.created_at || '';
  let best: S | null = null;
  for (const rows of lists) {
    for (const s of Array.isArray(rows) ? rows : []) {
      if (!s?.id || s.deleted_at) continue;
      if (!best || stamp(s) > stamp(best)) best = s;
    }
  }
  return best;
}
