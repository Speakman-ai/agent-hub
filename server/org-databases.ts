/**
 * Every organization's database, for work that has to cover all of them (restart
 * recovery, cleanup) while one of them is active. Nothing here switches the
 * active organization.
 */
import { existsSync } from 'fs';
import path from 'path';
import { currentDbHandle, openDbHandle, type DbHandle } from './db.js';
import { markLiveHubDataDir } from './hub-data-owner.js';
import { getActiveOrgId, getAllOrgs, orgDataDir } from './orgs.js';

const DB_FILE = 'agent-hub.db';

export interface OrgDatabase {
  orgId: string;
  /** Null when there is no database, or it could not be opened. */
  handle: DbHandle | null;
  /** Why it could not be opened. Null for an org without a database file. */
  error: string | null;
}

const reported = new Map<string, string>();

function openOrg(orgId: string): OrgDatabase {
  const dir = orgDataDir(orgId);
  try {
    // Never switched to, or its data was not kept: there is no record to read.
    if (!existsSync(path.join(dir, DB_FILE))) return { orgId, handle: null, error: null };
    const handle = openDbHandle(dir);
    reported.delete(orgId);
    return { orgId, handle, error: null };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (reported.get(orgId) !== error) {
      reported.set(orgId, error);
      console.error(`[orgs] cannot open the database of org ${orgId}: ${error}`);
    }
    return { orgId, handle: null, error };
  }
}

/**
 * The active org first, then the others. One that cannot be opened is listed
 * with its error. Throws only when the list of orgs cannot be read. Not for use
 * inside `withDbHandle`, where the current handle is not the active org's.
 */
export function openOrgDatabases(): OrgDatabase[] {
  const activeId = getActiveOrgId();
  return [
    { orgId: activeId, handle: currentDbHandle(), error: null },
    ...getAllOrgs()
      .filter((org) => org.id !== activeId && org.mode !== 'remote')
      .map((org) => openOrg(org.id)),
  ];
}

/**
 * Mark the data folder of every organization as the live Hub's, so that a second
 * Hub refuses each of them, also those nobody has opened since the Hub started.
 */
export function markLiveOrgDataDirs(): void {
  for (const org of getAllOrgs()) {
    const dir = orgDataDir(org.id);
    if (existsSync(dir)) markLiveHubDataDir(dir);
  }
}

/** The org a handle belongs to, whichever org is active. */
export function orgIdOfHandle(handle: DbHandle): string {
  const owner = getAllOrgs().find(
    (org) => path.join(orgDataDir(org.id), DB_FILE) === handle.db.name,
  );
  return owner?.id ?? getActiveOrgId();
}
