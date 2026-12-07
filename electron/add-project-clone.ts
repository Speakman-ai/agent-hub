/**
 * Clone for the Add project dialog (From a Hub, "Clone into a folder"): the
 * page names a saved Hub and one of its projects; main asks where to clone,
 * reads where the repo lives from the local server, and clones it there. The
 * page gets the folder back and adds the project with it. Keys stay in main.
 */
import { noRepoMessage, type RepoSource } from './hub-repo-clone.js';
import type { HubRecordLike, RemoteRepoSourceInfo } from './local-session-bridge.js';

export const CLONE_HUB_PROJECT_CHANNEL = 'add-project:clone-hub-project';

export interface CloneHubProjectRequest {
  hubId: string;
  remoteProjectId: string;
  projectName: string;
}

export type CloneHubProjectResult =
  | { ok: true; path: string }
  | { ok: false; cancelled?: boolean; error: string };

export interface CloneHubProjectDeps {
  hubs: () => HubRecordLike[];
  repoSource(hubId: string, remoteProjectId: string): Promise<RemoteRepoSourceInfo>;
  pickFolder(title: string): Promise<string | null>;
  cloneRepo(args: {
    hubUrl: string;
    projectId: string;
    projectName: string;
    repo: RepoSource;
    parent: string;
  }): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
}

const SHORT = 256;

/** The request when every field is a non-empty short string, else null. */
export function parseCloneHubProjectRequest(payload: unknown): CloneHubProjectRequest | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const field = (v: unknown) =>
    typeof v === 'string' && v.trim() && v.length <= SHORT ? v.trim() : null;
  const hubId = field(p.hubId);
  const remoteProjectId = field(p.remoteProjectId);
  if (!hubId || !remoteProjectId) return null;
  return { hubId, remoteProjectId, projectName: field(p.projectName) ?? remoteProjectId };
}

export async function cloneHubProject(
  deps: CloneHubProjectDeps,
  payload: unknown,
): Promise<CloneHubProjectResult> {
  const req = parseCloneHubProjectRequest(payload);
  if (!req) return { ok: false, error: 'Invalid clone request.' };
  const hub = deps.hubs().find((h) => h.id === req.hubId);
  if (!hub) return { ok: false, error: 'That Hub is not signed in on this computer.' };
  if (hub.status === 'signed_out') {
    return { ok: false, error: `This app is signed out of ${hub.url}. Sign in again first.` };
  }
  let repo: RemoteRepoSourceInfo;
  try {
    repo = await deps.repoSource(hub.id, req.remoteProjectId);
  } catch (err) {
    return {
      ok: false,
      error: `Could not find where ${req.projectName}'s repository lives: ${(err as Error)?.message || 'unknown error'}`,
    };
  }
  if (repo.source !== 'hub' && repo.source !== 'github') {
    return { ok: false, error: noRepoMessage(req.projectName, hub.url) };
  }
  const parent = await deps.pickFolder(`Choose where to clone ${req.projectName}`);
  if (!parent) return { ok: false, cancelled: true, error: 'No folder was chosen.' };
  return deps.cloneRepo({
    hubUrl: hub.url,
    projectId: req.remoteProjectId,
    projectName: req.projectName,
    repo:
      repo.source === 'github'
        ? { source: 'github', githubRepo: repo.githubRepo, githubUrls: repo.githubUrls }
        : { source: 'hub' },
    parent,
  });
}
