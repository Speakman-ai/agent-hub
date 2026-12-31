/**
 * For work that is queued or awaits something: the organization can switch
 * meanwhile, and the database, the project list and the open pages are then those
 * of another one, where a project can have the same id.
 */
import { currentDbHandle } from './db.js';
import { outsideOrg, pinnedOrg, runInOrg, type OrgContext } from './org-context.js';
import { getActiveOrgId, orgDataDir } from './orgs.js';
import { findProjectIn } from './project-model.js';
import type { BroadcastFn, Project } from './types.js';

/** The organization to do queued work in. Ask when queueing it, not when it starts. */
export const currentOrg = (): OrgContext => ({
  orgId: getActiveOrgId(),
  handle: currentDbHandle(),
});

/** Runs `fn` to its end in the organization that is active now. */
export const stayInOrg = <T>(fn: () => T): T => runInOrg(currentOrg(), fn);

/** A project of the organization the work belongs to. */
export const findOrgProject = (id: string): Project | null =>
  findProjectIn(orgDataDir(getActiveOrgId()), id);

/**
 * `findProject` for work that may be pinned: the loaded project while its organization is
 * the active one, and the stored one of its own organization after a switch.
 */
export const inOrgFindProject =
  <T extends Project | null | undefined>(findProject: (id: string) => T) =>
  (id: string): T | Project | null =>
    !pinnedOrg() || outsideOrg(getActiveOrgId) === getActiveOrgId()
      ? findProject(id)
      : findOrgProject(id);

/** Tells open pages only while they show the organization the work belongs to. */
export const orgBroadcast =
  (broadcast: BroadcastFn): BroadcastFn =>
  (event) => {
    if (outsideOrg(getActiveOrgId) === getActiveOrgId()) broadcast(event);
  };
