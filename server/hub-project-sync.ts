/**
 * Keep the desktop app's project list in step with a signed-in Hub: every
 * project the person can see on the Hub is a gateway-linked local row, with
 * no folder until they link one in project settings. Folders are per project;
 * the Hub sign-in is what brings the projects in.
 */
import { isInternalSystemProject } from '../shared/utils/hub.js';
import { forgetHubGatewayProject } from './hub-gateway.js';
import { isLocalBundledServer } from './local-mode.js';
import { getRemoteHubBridge, type RemoteHub } from './remote-hubs.js';
import {
  findHub,
  findLinkedProjectRow,
  listRemoteProjectEntries,
  newLinkedRowIds,
  ProjectLinkError,
  remoteProjectInfoFromEntry,
  sameHub,
  serializeLinkedProjectWrite,
  type NewLinkedProjectRow,
  type RemoteProjectEntry,
  type RemoteProjectInfo,
} from './remote-project-link.js';
import type { Project, ProjectRemoteLink } from './types.js';

export interface HubProjectSyncDeps {
  getProjects: () => Project[];
  saveProjects: () => void;
  broadcast?: (data: Record<string, unknown>) => void;
  /** True when a project or agent id is taken. */
  idTaken: (id: string) => boolean;
  buildProject: (row: NewLinkedProjectRow) => Project;
  /** Delete a project's local rows. The sync removes it from the list itself. */
  removeProjectData: (project: Project) => void;
  /** Sessions of the project with work in flight on this computer. */
  busySessionIds: (project: Project) => string[];
  now?: () => Date;
  /** Test seams. */
  listHubs?: () => Promise<RemoteHub[]>;
  listEntries?: (hub: RemoteHub) => Promise<RemoteProjectEntry[]>;
  infoOf?: (hub: RemoteHub, entry: RemoteProjectEntry) => Promise<RemoteProjectInfo>;
}

export interface HubProjectSyncResult {
  hubId: string;
  added: string[];
  renamed: string[];
  removed: string[];
  /** Hub projects that could not be read this round; tried again next sync. */
  skipped: string[];
}

/** A row the sync owns: data served from the Hub and no folder on this computer. */
export function isFolderlessHubRow(project: Project): boolean {
  return !!project.remoteLink?.gateway && !project.cwd && !project.remoteLink.archiveBundleId;
}

/** Bring one Hub's projects into the local list. */
export function syncHubProjects(
  deps: HubProjectSyncDeps,
  hubId: string,
): Promise<HubProjectSyncResult> {
  return serializeLinkedProjectWrite(() => syncNow(deps, hubId));
}

async function hubById(deps: HubProjectSyncDeps, hubId: string): Promise<RemoteHub> {
  if (!deps.listHubs) return findHub(hubId);
  const hub = (await deps.listHubs()).find((h) => h.id === hubId);
  if (!hub) throw new ProjectLinkError('unknown_hub', 404, 'No remote Hub with that id.');
  return hub;
}

async function syncNow(deps: HubProjectSyncDeps, hubId: string): Promise<HubProjectSyncResult> {
  if (!isLocalBundledServer()) {
    throw new ProjectLinkError(
      'project_link_requires_local_mode',
      400,
      'Hub projects are only synced on the local desktop app.',
    );
  }
  const hub = await hubById(deps, hubId);
  if (hub.status === 'signed_out') {
    throw new ProjectLinkError(
      'signed_out',
      422,
      `This app is signed out of ${hub.url}. Sign in again first.`,
    );
  }
  // A failed or malformed list throws here, before anything is removed.
  const entries = (await (deps.listEntries ?? listRemoteProjectEntries)(hub)).filter(
    (e) => !isInternalSystemProject(e as { id: string; kind?: string | null }),
  );
  const result: HubProjectSyncResult = {
    hubId: hub.id,
    added: [],
    renamed: [],
    removed: [],
    skipped: [],
  };
  const projects = deps.getProjects();
  const now = (deps.now?.() ?? new Date()).toISOString();

  const fresh = entries.filter((e) => !findLinkedProjectRow(projects, hub, e.id));
  const infoOf = deps.infoOf ?? remoteProjectInfoFromEntry;
  const infos = await Promise.all(
    fresh.map(async (entry) => {
      try {
        return await infoOf(hub, entry);
      } catch (err) {
        // A rejected key fails every project the same way: stop the round.
        if (err instanceof ProjectLinkError && err.code === 'signed_out') throw err;
        result.skipped.push(entry.id);
        return null;
      }
    }),
  );

  for (const info of infos) {
    if (!info) continue;
    // Recheck: a concurrent write cannot run (serialized), but two entries
    // could still name one project.
    if (findLinkedProjectRow(projects, hub, info.id)) continue;
    const { id, agentId } = newLinkedRowIds(info, deps.idTaken);
    const remoteLink: ProjectRemoteLink = {
      hubId: hub.id,
      hubUrl: hub.url,
      projectId: info.id,
      projectName: info.name,
      gitRemoteName: '',
      source: info.source ?? 'hub',
      ...(info.source === 'github' && info.githubRepo ? { githubRepo: info.githubRepo } : {}),
      linkedAt: now,
      gateway: true,
    };
    const project = deps.buildProject({
      id,
      name: info.name,
      cwd: '',
      engine: 'claude-code',
      ...(agentId ? { agentId } : {}),
    });
    project.workInPlace = true;
    project.remoteLink = remoteLink;
    projects.push(project);
    forgetHubGatewayProject(project.id);
    result.added.push(project.id);
  }

  const names = new Map(
    entries.map((e) => [e.id, typeof e.name === 'string' && e.name ? e.name : e.id]),
  );
  for (const project of projects) {
    const link = project.remoteLink;
    if (!link?.gateway || !sameHub(link, hub)) continue;
    const name = names.get(link.projectId);
    if (name === undefined || name === link.projectName) continue;
    // A name the person changed locally is theirs to keep.
    if (project.name === link.projectName) project.name = name;
    link.projectName = name;
    result.renamed.push(project.id);
  }

  for (let i = projects.length - 1; i >= 0; i--) {
    const project = projects[i];
    const link = project.remoteLink;
    if (!link || !sameHub(link, hub) || names.has(link.projectId)) continue;
    // Rows with a folder keep the person's local work; they show as unreachable.
    if (!isFolderlessHubRow(project) || deps.busySessionIds(project).length > 0) continue;
    deps.removeProjectData(project);
    projects.splice(i, 1);
    forgetHubGatewayProject(project.id);
    result.removed.push(project.id);
  }

  if (result.added.length || result.renamed.length || result.removed.length) {
    deps.saveProjects();
    deps.broadcast?.({ type: 'projects_updated', reason: 'hub-project-sync' });
  }
  return result;
}

/**
 * Remove the folderless rows of a Hub this app no longer has a sign-in for.
 * Rows with a folder stay, as after unlinking. A row with work in flight is
 * skipped here; `syncAllHubProjects` removes it on a later round, once idle.
 */
export function dropHubProjects(
  deps: HubProjectSyncDeps,
  hub: Pick<RemoteHub, 'id' | 'url'>,
): Promise<string[]> {
  return dropRows(deps, (link) => sameHub(link, hub));
}

/** Folderless rows whose Hub is no longer among the saved sign-ins. */
export function dropOrphanedHubProjects(
  deps: HubProjectSyncDeps,
  savedHubs: Pick<RemoteHub, 'id' | 'url'>[],
): Promise<string[]> {
  return dropRows(deps, (link) => !savedHubs.some((hub) => sameHub(link, hub)));
}

function dropRows(
  deps: HubProjectSyncDeps,
  matches: (link: ProjectRemoteLink) => boolean,
): Promise<string[]> {
  return serializeLinkedProjectWrite(async () => {
    const projects = deps.getProjects();
    const removed: string[] = [];
    for (let i = projects.length - 1; i >= 0; i--) {
      const project = projects[i];
      if (!project.remoteLink || !matches(project.remoteLink)) continue;
      if (!isFolderlessHubRow(project) || deps.busySessionIds(project).length > 0) continue;
      deps.removeProjectData(project);
      projects.splice(i, 1);
      forgetHubGatewayProject(project.id);
      removed.push(project.id);
    }
    if (removed.length) {
      deps.saveProjects();
      deps.broadcast?.({ type: 'projects_updated', reason: 'hub-project-sync' });
    }
    return removed;
  });
}

/** Sync every signed-in Hub. Errors are logged per Hub; one bad Hub never stops the rest. */
export async function syncAllHubProjects(deps: HubProjectSyncDeps): Promise<void> {
  if (!isLocalBundledServer()) return;
  let hubs: RemoteHub[];
  try {
    if (!deps.listHubs && !getRemoteHubBridge().available()) return;
    hubs = await (deps.listHubs ?? (() => getRemoteHubBridge().request<RemoteHub[]>('list')))();
  } catch {
    return;
  }
  // Rows of a Hub removed while they had work in flight were kept then.
  try {
    await dropOrphanedHubProjects(deps, hubs);
  } catch (err) {
    console.warn(
      `[hub-project-sync] orphan sweep: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  for (const hub of hubs) {
    if (hub.status === 'signed_out') continue;
    try {
      await syncHubProjects(deps, hub.id);
    } catch (err) {
      console.warn(
        `[hub-project-sync] ${hub.url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** Detach the folder from a Hub project: it stays in the app with its data on the Hub. */
export function detachHubProjectFolder(
  deps: Pick<HubProjectSyncDeps, 'saveProjects' | 'broadcast' | 'busySessionIds'>,
  project: Project | null,
): Promise<Project> {
  return serializeLinkedProjectWrite(async () => {
    if (!project) throw new ProjectLinkError('unknown_project', 404, 'Project not found');
    if (!project.remoteLink?.gateway) {
      throw new ProjectLinkError(
        'not_hub_project',
        409,
        'Only a project whose data lives on a Hub can drop its folder.',
      );
    }
    if (!project.cwd) return project;
    const busy = deps.busySessionIds(project);
    if (busy.length > 0) {
      throw new ProjectLinkError(
        'sessions_busy',
        409,
        'A Local session of this project is still working. Try again when it finishes.',
        { sessionIds: busy },
      );
    }
    project.cwd = '';
    project.remoteLink.gitRemoteName = '';
    forgetHubGatewayProject(project.id);
    deps.saveProjects();
    deps.broadcast?.({ type: 'projects_updated', reason: 'project-remote-link' });
    return project;
  });
}
