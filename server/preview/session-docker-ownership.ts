/**
 * Which Hub a session's Docker resources belong to.
 *
 * Several Hubs can share one docker daemon: a developer or an agent starts a
 * second one for a test, sometimes on a copy of another Hub's data. A Hub that
 * does not know a session must not take its containers and volumes for
 * leftovers, so each organization's database records which Hub owns each of its
 * sessions. The owner is this Hub's identity (`hub-instance-id.ts`).
 *
 *   - The first Hub to record a session keeps it. In a copied database the
 *     sessions still belong to the original.
 *   - The record outlives the session row, which is purged a day after the
 *     archive, so a leftover found later is still known to be ours.
 *
 * It is kept beside the sessions rather than on the Docker resources because a
 * project's compose file, or an agent's `docker run`, decides their labels.
 */
import type { OrgDatabase } from '../org-databases.js';

export const SESSION_DOCKER_OWNERS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_docker_owners (
    session_id TEXT PRIMARY KEY,
    hub        TEXT NOT NULL
  ) WITHOUT ROWID;
`;

export type SessionDockerState =
  /** An open session, in any organization. */
  | 'live'
  /** Archived or deleted, and owned by this Hub: its resources can go. */
  | 'ended'
  /** Never seen here, or owned by another Hub. */
  | 'foreign'
  /** A database that might know better could not be read. */
  | 'unreadable';

/** Takes a full session id or its first 8 hex characters. */
export type SessionDockerStateFn = (sessionId: string) => SessionDockerState;

export interface SessionDockerOwnership {
  stateOf: SessionDockerStateFn;
  /** Every recorded session matching the id is this Hub's. False when it cannot tell. */
  owns(sessionId: string): boolean;
  /** Record this Hub as the owner of sessions nobody owns yet. Never throws. */
  claimSessions(): void;
}

export interface SessionDockerOwnershipDeps {
  hubId: () => string;
  /** Throws when the organizations cannot be listed. */
  orgs: () => OrgDatabase[];
  warn?: (msg: string) => void;
}

/** Only a hex prefix goes into a LIKE pattern; a full id has to match exactly. */
const ID_PREFIX_RE = /^[0-9a-f]{8}$/;
const idMatch = (column: string, id: string): [sql: string, value: string] =>
  ID_PREFIX_RE.test(id) ? [`${column} LIKE ?`, `${id}%`] : [`${column} = ?`, id];

export function createSessionDockerOwnership(
  deps: SessionDockerOwnershipDeps,
): SessionDockerOwnership {
  const warn = deps.warn ?? console.warn;

  const ownersIn = (org: OrgDatabase, sessionId: string): string[] => {
    const [match, value] = idMatch('session_id', sessionId);
    const rows = org
      .handle!.db.prepare(`SELECT DISTINCT hub FROM session_docker_owners WHERE ${match}`)
      .all(value) as Array<{ hub: string }>;
    return rows.map((row) => row.hub);
  };

  /** Throws while an organization cannot be read: another Hub's record may be in it. */
  const allOwners = (sessionId: string): string[] => {
    const orgs = deps.orgs();
    const unreadable = orgs.find((org) => org.error !== null);
    if (unreadable) throw new Error(`org ${unreadable.orgId}: ${unreadable.error}`);
    // No handle and no error is an organization without a database file. That is
    // normal until it is first used, and there is no record in it to miss.
    return orgs.filter((org) => org.handle).flatMap((org) => ownersIn(org, sessionId));
  };
  /** Why `owns` last could not tell, so that it is logged once and not per session and sweep. */
  let reportedDoubt: string | null = null;

  /**
   * Goes on when some other organization cannot be read. Unclaimed sessions would
   * be up for grabs by a Hub started on a copy of this database, and a claim here
   * never overrides a record there: `owns` and `stateOf` need every record to agree.
   */
  function claimSessions(): void {
    try {
      const hub = deps.hubId();
      for (const { orgId, handle } of deps.orgs()) {
        if (!handle) continue;
        try {
          handle.db
            .prepare(
              `INSERT OR IGNORE INTO session_docker_owners (session_id, hub)
               SELECT id, ? FROM sessions s
                WHERE NOT EXISTS (SELECT 1 FROM session_docker_owners o WHERE o.session_id = s.id)`,
            )
            .run(hub);
        } catch (err) {
          warn(`[docker-owner] org ${orgId}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      warn(`[docker-owner] could not record session owners: ${(err as Error).message}`);
    }
  }

  return {
    claimSessions,
    stateOf(sessionId) {
      try {
        const orgs = deps.orgs();
        if (orgs.some((org) => org.error !== null)) return 'unreadable';
        const readable = orgs.filter((org) => org.handle);
        const [match, value] = idMatch('id', sessionId);
        const isLive = `SELECT 1 FROM sessions WHERE ${match} AND deleted_at IS NULL LIMIT 1`;
        if (readable.some((org) => org.handle!.db.prepare(isLive).get(value))) return 'live';
        const hub = deps.hubId();
        const owners = readable.flatMap((org) => ownersIn(org, sessionId));
        return owners.length > 0 && owners.every((owner) => owner === hub) ? 'ended' : 'foreign';
      } catch (err) {
        warn(`[docker-owner] session ${sessionId}: ${(err as Error).message}`);
        return 'unreadable';
      }
    },
    owns(sessionId) {
      try {
        const hub = deps.hubId();
        let owners = allOwners(sessionId);
        if (owners.length === 0) {
          // Newer than the last sweep.
          claimSessions();
          owners = allOwners(sessionId);
        }
        reportedDoubt = null;
        return owners.length > 0 && owners.every((owner) => owner === hub);
      } catch (err) {
        const doubt = (err as Error).message;
        if (doubt !== reportedDoubt) {
          reportedDoubt = doubt;
          warn(
            `[docker-owner] cannot tell which sessions are this Hub's, keeping their Docker resources: ${doubt}`,
          );
        }
        return false;
      }
    },
  };
}
