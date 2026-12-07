/**
 * Per-recipient broadcast visibility filter.
 *
 * `websocket.ts#broadcast` fans every event to every connected client.
 * Without filtering, a connected user receives notifications for events
 * on private projects they cannot view — e.g. user B's Electron shows a
 * "session complete" banner for a private project owned by user A.
 *
 * The filter consults `resolveProjectIdFromEvent` to find the project
 * the event is about, then `canViewProject` to decide whether each
 * stamped WebSocket recipient should see it.
 *
 * Policy:
 *   - Unresolvable events (no projectId, missing lookups) fan out
 *     globally. We do NOT silently drop unfamiliar events — that would
 *     break new event types added without resolver coverage.
 *   - Unknown project ids (resolved id missing from the in-memory model)
 *     also fan out globally. Best-effort; mirrors the legacy behavior
 *     for events about projects that have since been deleted.
 *   - Clients with no visibility stamp fall back to the legacy
 *     "see everything" behavior to avoid breaking the local-bundled
 *     server, the apiKey break-glass, or test harnesses that connect
 *     without an auth setup.
 *   - localBypass clients always see every event (single-tenant local
 *     mode and the global apiKey path).
 *
 * Collaborators are injected so the filter has no
 * direct dependency on the running db / project model.
 */

import { canViewProject, type VisibilityCaller } from './project-visibility.js';
import type { Project } from './types.js';
import { eventSessionId, type BroadcastEvent } from './event-project-resolver.js';
import type { WsVisibilityStamp } from './session-ownership.js';
import {
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
} from '../shared/utils/chromeConnect.js';
import { HUB_CHAT_EVENT_TYPES } from './hub-chat-events.js';
import { isOrganizationSystemProject } from '../shared/utils/hub.js';
import type { OrganizationSessionIdentity } from './organization-session-identity.js';
import { canReadOrganizationSession } from './organization-session-access.js';

export interface BroadcastFilterDeps {
  canReadOrganizationWorkspaceEvent?: (
    project: Project,
    userId: string,
    serverId: string,
  ) => boolean;
  /**
   * Persisted organization identity for a session. It outlives the agent and the
   * workspace, so a retained organization session keeps its privacy boundary even
   * when the project model can no longer resolve it.
   */
  getOrganizationSessionIdentity?: (sessionId: string) => OrganizationSessionIdentity | null;
  /** Organization events fail closed and recheck current membership and project access. */
  canReadOrganizationEvent?: (data: BroadcastEvent, userId: string, serverId: string) => boolean;
  /** Resolve a projectId from the broadcast payload; null when unresolvable. */
  resolveProjectId: (data: BroadcastEvent) => string | null;
  /** Look up a project by id; null when unknown. */
  findProject: (projectId: string) => Project | null;
  /**
   * Resolve `sessions.owner_user_id`; null when unowned or unknown.
   *
   * Required, not optional: session-private events now fail closed, so an
   * omitted resolver would silently black-hole them rather than degrade. The
   * type makes every call site hand one over.
   */
  getSessionOwner: (sessionId: string) => string | null;
  /**
   * True when the session is intentionally readable by every org member
   * (Reviewer sessions, shared cron runs). Used for session-event /
   * session-progress so live updates match `userCanReadSession`.
   */
  isSharedReadableSession?: (sessionId: string) => boolean;
  /**
   * True when `userId` is a member of `orgId`. Gates the org-wide `org_todo_update`
   * event so a shared todo list only fans out to that org's members. Optional:
   * when omitted, org-todo events fall back to legacy global fan-out (matching
   * how unresolvable events are handled), so snapshot paths that never carry
   * these events don't need to inject it.
   */
  isOrgMember?: (userId: string, orgId: string) => boolean;
}

/**
 * Event types whose payload is private to the session rather than to
 * everyone who can view the project.
 *
 * Background-shell rows carry the exact command line, cwd, pid, and log path
 * of work an agent parked in someone's session — always owner-only
 * (`userOwnsSession`). Live `background_shell_log` chunks are the same
 * payload in motion and stay on the same gate. Session Progress / event
 * timeline use the broader read predicate so Reviewer and shared-cron
 * sessions stay live for every org member who can already GET the thread.
 */
const SESSION_OWNER_ONLY_EVENT_TYPES = new Set([
  'background_shell_update',
  'background_shell_log',
  'sidebar_opened',
  'sidebar_closed',
  // The Connect your Chrome card carries the session name and the agent's
  // reason; its REST view is owner-only, so its events are too.
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
]);
const GOOGLE_CHAT_USER_EVENT_TYPES = new Set([
  'google_chat_message',
  'google_chat_unread',
  'google_chat_events_status',
  'google_chat_mutes',
]);
/** Bell inbox events: owner-only, and a missing owner denies. */
const INBOX_EVENT_TYPES = new Set([
  // Server Agent proactive offers: the owner's own, same as the inbox.
  'server_agent_offer_update',
  'notification_created',
  'notification_read',
  // Personal reminders: owner-only, same as the inbox they feed.
  'reminder_due',
  'reminder_update',
]);
const SESSION_READ_SCOPED_EVENT_TYPES = new Set(['session-event', 'session-progress']);

/**
 * Owner check for a session-scoped payload. Exported so the WebSocket connect
 * snapshot — which sends rows grouped by session rather than as typed events —
 * applies the identical rule.
 *
 * This is `userOwnsSession` transposed onto the fan-out, deliberately including
 * its strict cases. The push-side `filterTokensForSessionOwner` is more lenient,
 * but a push is a notification the owner opted into; this is the payload itself.
 *
 *   - **No stamp / `localBypass` → deliver.** These are exactly the callers
 *     `userOwnsSession` waves through: no auth configured, the `x-api-key`
 *     break-glass, and bundled-local. `websocket.ts` stamps every accepted
 *     connection and sets `localBypass` whenever there is no `userId`, so a
 *     recipient reaching the checks below always has a real user id to scope
 *     against.
 *   - **Unowned session (`owner === null`) → deny.** Cron / heartbeat /
 *     autonomous spawns whose owner could not be resolved, and pre-migration
 *     rows, belong to nobody. `userOwnsSession` grants NULL-owner rows to no
 *     one, so `GET /api/sessions/:id/background-shells` already 404s for every
 *     human on these; fanning the rows out over the WebSocket would light a
 *     watch-loop pill for a panel that cannot load, and leak the command line,
 *     cwd, pid, and log path to the whole org on the way.
 *   - **Missing session id → deny.** A session-private payload we cannot
 *     attribute is not one we can safely broadcast. The runtime always stamps
 *     `sessionId`, so this is a malformed-event guard.
 *   - **No Owner-role override** — `userOwnsSession` grants none either.
 */
export function shouldDeliverSessionScopedBroadcast(
  sessionId: string | null,
  stamp: WsVisibilityStamp | undefined,
  deps: Pick<BroadcastFilterDeps, 'getSessionOwner'>,
): boolean {
  if (!stamp) return true;
  if (stamp.localBypass) return true;
  if (!sessionId) return false;
  const owner = deps.getSessionOwner(sessionId);
  if (!owner) return false;
  return stamp.userId === owner;
}

/**
 * Decide whether a stamped recipient should receive the given broadcast.
 * Exported for tests and reusable by the mobile-push filter (Phase 2 of
 * the same card).
 */
export function shouldDeliverBroadcast(
  data: BroadcastEvent,
  stamp: WsVisibilityStamp | undefined,
  deps: BroadcastFilterDeps,
): boolean {
  const eventProjectId = deps.resolveProjectId(data);
  const sessionId = eventSessionId(data);
  const organizationIdentity = sessionId
    ? (deps.getOrganizationSessionIdentity?.(sessionId) ?? null)
    : null;
  if (organizationIdentity) {
    // Checked before every legacy bypass so a retained organization session never fails open.
    if (eventProjectId && eventProjectId !== organizationIdentity.workspace_id) return false;
    return canReadOrganizationSession(
      organizationIdentity,
      deps.findProject(organizationIdentity.workspace_id),
      {
        userId: stamp?.userId,
        serverId: stamp?.serverId,
        ownsSession: !!stamp?.userId && deps.getSessionOwner(sessionId!) === stamp.userId,
      },
      deps.canReadOrganizationWorkspaceEvent,
      typeof data.agentId === 'string' ? data.agentId : null,
    );
  }
  // Management events (roster changes carry an agentId that resolves to the workspace)
  // have their own rule; the workspace gate below is for session content.
  if (
    data.type === 'organization_updated' ||
    data.type === 'organization_invalidated' ||
    data.type === 'organization_access_revoked'
  ) {
    if (!stamp?.userId || !stamp.serverId || data.serverId !== stamp.serverId) return false;
    return deps.canReadOrganizationEvent?.(data, stamp.userId, stamp.serverId) === true;
  }
  const eventProject = eventProjectId ? deps.findProject(eventProjectId) : null;
  if (isOrganizationSystemProject(eventProject)) {
    if (
      !stamp?.userId ||
      !stamp.serverId ||
      !sessionId ||
      deps.getSessionOwner(sessionId) !== stamp.userId
    )
      return false;
    return (
      deps.canReadOrganizationWorkspaceEvent?.(eventProject!, stamp.userId, stamp.serverId) === true
    );
  }
  // 1. Recipients with no stamp keep legacy behavior. Test harnesses,
  //    local-bundled callers that didn't get a stamp, and any pre-
  //    visibility connection fall here.
  if (!stamp) return true;

  // 2. localBypass collapses every event to "deliver" — single-tenant
  //    local mode, global apiKey break-glass, or no-auth-configured.
  if (stamp.localBypass) return true;

  // 3b. Personal user-scoped events go only to their owner — NO admin
  //    override. Todos are a private capture primitive (spec TODO-MODEL),
  //    so even an org Owner must not receive another user's todo updates.
  //    A missing ownerUserId falls back to legacy fan-out rather than
  //    silently dropping the event. Google Chat reply drafts carry message
  //    text sent under the owner's Google identity, so they get the same rule.
  if (data.type === 'user_todo_update' || data.type === 'google_chat_draft_update') {
    const owner =
      typeof data.ownerUserId === 'string' && data.ownerUserId ? data.ownerUserId : null;
    if (!owner) return true;
    return stamp.userId === owner;
  }

  // 3b-chat. Google Chat push events belong to one Hub user's Google account,
  //    and bell inbox events belong to one Hub user. No admin override, and
  //    unlike todos a missing owner denies: these are never meant to fan out.
  if (
    typeof data.type === 'string' &&
    (GOOGLE_CHAT_USER_EVENT_TYPES.has(data.type) ||
      INBOX_EVENT_TYPES.has(data.type) ||
      data.type === 'desktop_runner_status')
  ) {
    const owner =
      typeof data.ownerUserId === 'string' && data.ownerUserId ? data.ownerUserId : null;
    return !!owner && stamp.userId === owner;
  }

  // 3b-hubchat. Agent Hub chat events go only to the channel members stamped
  //    in `recipientUserIds` at broadcast time. No admin override, and a
  //    missing or malformed list denies: a DM must never fan out.
  if (typeof data.type === 'string' && HUB_CHAT_EVENT_TYPES.has(data.type)) {
    const ids = data.recipientUserIds;
    return !!stamp.userId && Array.isArray(ids) && ids.includes(stamp.userId);
  }

  // 3b-note. Private project notes go only to their owner, with no Owner-role
  //    override (same stance as todos). Shared notes fall through to the
  //    project visibility check below.
  if ((data.type === 'note_update' || data.type === 'note_delete') && data.noteShared === false) {
    const owner =
      typeof data.ownerUserId === 'string' && data.ownerUserId ? data.ownerUserId : null;
    if (!owner || stamp.userId !== owner) return false;
  }

  // 3b-org. Shared organization-todo events fan out to every MEMBER of the org,
  //    and no one else — the list is team-visible but still org-private. A
  //    missing orgId, an absent membership resolver, or a stamp with no user id
  //    falls back to legacy fan-out rather than silently dropping the event.
  if (data.type === 'org_todo_update') {
    const orgId = typeof data.orgId === 'string' && data.orgId ? data.orgId : null;
    if (!orgId || !deps.isOrgMember || !stamp.userId) return true;
    return deps.isOrgMember(stamp.userId, orgId);
  }

  // 3c. Session-scoped events: background shells stay owner-only; progress /
  //    event timeline follow the shared-read contract for Reviewer / shared
  //    cron sessions, then still require project visibility below.
  if (typeof data.type === 'string' && SESSION_OWNER_ONLY_EVENT_TYPES.has(data.type)) {
    const sid = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null;
    if (!shouldDeliverSessionScopedBroadcast(sid, stamp, deps)) return false;
  }
  if (typeof data.type === 'string' && SESSION_READ_SCOPED_EVENT_TYPES.has(data.type)) {
    const sid = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null;
    if (!sid) return false;
    const shared = deps.isSharedReadableSession?.(sid) === true;
    if (!shared && !shouldDeliverSessionScopedBroadcast(sid, stamp, deps)) return false;
  }

  // 4. Try to resolve the event to a project. Unresolvable events keep
  //    the legacy fan-out semantics; deny-on-unresolved would silently
  //    break new event types and any payload whose project model isn't
  //    encoded in the resolver yet.
  const projectId = eventProjectId;
  if (!projectId) return true;

  const project = eventProject;
  if (!project) {
    // Project was deleted between event emission and dispatch (or the
    // resolver was wrong). Default to deliver — the recipient will
    // either see a noop UI update or a notification for a project that
    // is genuinely gone, both of which are strictly less bad than
    // dropping events about real projects.
    return true;
  }

  const caller: VisibilityCaller = {
    userId: stamp.userId,
    role: stamp.role,
    localBypass: false,
  };
  return canViewProject(project, caller);
}
