/**
 * Who a forwarded session belongs to.
 *
 * By default a forward stays with the source session's owner. A caller may
 * instead hand the new session to another member of the org: that user then
 * owns it (it shows in their sidebar, they can send in it, it runs on their
 * AI account) and the sender loses access, the same way a forwarded email
 * belongs to its recipient.
 *
 * The recipient must be a member of the caller's org and must be able to
 * view the target agent's project, judged with their own visibility (owner,
 * assignment ACL, private/shared), not the sender's.
 */
import type { Project } from './types.js';
import type { Role } from './roles.js';
import { canViewProject } from './project-visibility.js';
import { getMembershipRole } from './memberships-store.js';
import { getUserById } from './users-store.js';
import { assignedProjectIdsForUser, restrictedProjectIds } from './project-members-store.js';

export interface ForwardRecipientDeps {
  getMembershipRole: (userId: string, orgId: string) => Role | null;
  getUsername: (userId: string) => string | null;
  assignedProjectIds: (userId: string) => ReadonlySet<string>;
  restrictedProjectIds: () => ReadonlySet<string>;
}

const defaultDeps: ForwardRecipientDeps = {
  getMembershipRole,
  getUsername: (userId) => getUserById(userId)?.username ?? null,
  assignedProjectIds: assignedProjectIdsForUser,
  restrictedProjectIds,
};

export type ForwardRecipient =
  /** The forward stays with the source owner. */
  | { kind: 'self'; ownerUserId: string | null }
  | { kind: 'user'; ownerUserId: string; username: string }
  | { kind: 'error'; status: 400 | 404; error: string; code: string };

export function resolveForwardRecipient(
  input: {
    targetUserId: string | null | undefined;
    sourceOwnerId: string | null;
    orgId: string | null;
    targetProject: Project;
  },
  deps: ForwardRecipientDeps = defaultDeps,
): ForwardRecipient {
  const targetUserId = typeof input.targetUserId === 'string' ? input.targetUserId.trim() : '';
  if (!targetUserId || targetUserId === input.sourceOwnerId) {
    return { kind: 'self', ownerUserId: input.sourceOwnerId };
  }
  const notFound: ForwardRecipient = {
    kind: 'error',
    status: 404,
    error: 'Recipient not found in this organization',
    code: 'recipient_not_found',
  };
  if (!input.orgId) return notFound;
  let role: Role | null;
  let username: string | null;
  try {
    role = deps.getMembershipRole(targetUserId, input.orgId);
    username = role ? deps.getUsername(targetUserId) : null;
  } catch {
    return notFound;
  }
  if (!role || !username) return notFound;

  let assigned: ReadonlySet<string>;
  let restricted: ReadonlySet<string>;
  try {
    assigned = deps.assignedProjectIds(targetUserId);
    restricted = deps.restrictedProjectIds();
  } catch {
    // Fail closed, as resolveVisibilityCaller does when the ACL store fails.
    return {
      kind: 'error',
      status: 400,
      error: `${username} cannot open this agent's project`,
      code: 'recipient_cannot_view_project',
    };
  }
  const canView = canViewProject(input.targetProject, {
    userId: targetUserId,
    role,
    assignedProjectIds: assigned,
    restrictedProjectIds: restricted,
  });
  if (!canView) {
    return {
      kind: 'error',
      status: 400,
      error: `${username} cannot open this agent's project`,
      code: 'recipient_cannot_view_project',
    };
  }
  return { kind: 'user', ownerUserId: targetUserId, username };
}
