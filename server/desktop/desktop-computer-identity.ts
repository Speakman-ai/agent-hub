/**
 * Which persistent computer a chat session drives. Every path that turns a
 * session into a DesktopComputerKey (the `computer` tool, the live view and
 * human input) goes through here so they can never disagree.
 *
 * Projects use (user, agent, Server-scoped project): see
 * server-profile-scope.ts, which keeps the default Server's ids unchanged.
 */
import type { DesktopComputerKey } from './desktop-runtime.js';
import {
  isServerScopedProfileProjectId,
  serverScopedProfileProjectId,
} from './server-profile-scope.js';

export interface DesktopIdentityProject {
  id: string;
}

export interface DesktopIdentityInput {
  ownerUserId: string | null | undefined;
  agentId: string;
  project: DesktopIdentityProject | null | undefined;
  /** The Server partition the session lives in (the active Server). */
  serverId: string;
}

export type DesktopIdentityResult =
  | { ok: true; key: DesktopComputerKey }
  | { ok: false; reason: string };

export const DESKTOP_NO_OWNER_REASON =
  'This session has no owning user or project, and a desktop belongs to one (user, agent, project). The op did not run.';

export function resolveDesktopComputerIdentity(input: DesktopIdentityInput): DesktopIdentityResult {
  const { ownerUserId, agentId, project } = input;
  if (!ownerUserId || !project?.id || !agentId)
    return { ok: false, reason: DESKTOP_NO_OWNER_REASON };
  // A real project id never carries the Server tag; refuse one rather than alias another key.
  if (isServerScopedProfileProjectId(project.id))
    return { ok: false, reason: DESKTOP_NO_OWNER_REASON };
  const projectId = serverScopedProfileProjectId(input.serverId, project.id);
  return { ok: true, key: { userId: ownerUserId, agentId, projectId } };
}
