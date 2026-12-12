/**
 * Session-level access to the persistent desktop computer: which computer a
 * session drives. Shared by the `computer` tool, the live view and the session
 * switch so each resolves the same computer.
 */
import { getActiveOrgId } from './orgs.js';
import {
  resolveDesktopComputerIdentity,
  type DesktopIdentityProject,
  type DesktopIdentityResult,
} from './desktop/desktop-computer-identity.js';

export function sessionDesktopComputerIdentity(
  ownerUserId: string | null | undefined,
  agentId: string,
  project: DesktopIdentityProject | null | undefined,
): DesktopIdentityResult {
  return resolveDesktopComputerIdentity({
    ownerUserId,
    agentId,
    project,
    serverId: getActiveOrgId(),
  });
}
