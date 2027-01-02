/**
 * Unified notification fan-out (spec STORAGE).
 *
 * `websocket.ts#broadcast` hands every broadcast to
 * `handleBroadcastForNotifications`. For the events we notify on it:
 *
 *  1. maps the broadcast to one notification (category, copy, source key),
 *  2. resolves the user-id list once (session owner, assignee, deploy
 *     trigger, or the users who can view the project),
 *  3. per user, reads `user_notification_prefs` and
 *     - inserts an inbox row when `in_app` is on, emitting a
 *       `notification_created` WS event targeted to that user (carrying the
 *       `desktop` flag so desktop clients know whether to raise an OS notice),
 *     - with `in_app` off but `desktop` on, emits the same event with
 *       `inbox: false` and no row, so desktop clients still raise the OS
 *       notice while the bell ignores it,
 *     - sends Expo push to that user's devices when push is on.
 *
 * Push for events that pushed before this module existed keeps its device
 * filtering (`filterTokensForBroadcastVisibility` + `filterTokensForSessionOwner`)
 * and, for a category the user never saved, the device `enabled_events`
 * check. A user who stored a choice for the category gets that choice.
 * Outside local mode every pushed device is authorized with the same
 * `canViewProject` check as users: an attributed device must belong to an
 * authorized recipient, and a device registered without a user id is checked
 * as an anonymous org member (so it keeps getting pushes for projects open to
 * the whole org, and never for private or restricted ones).
 *
 * Hub Chat goes through the same per-user step. Recipients are the users
 * `chatPushRecipients` would notify (respects notify_level and mutes). DMs
 * and @mentions use the `dm` / `mention` categories, so their prefs gate the
 * inbox row and push. Other channel traffic (notify_level=all) never creates
 * an inbox row and keeps the device-level `chat_message` push check.
 */
import { DEPLOY_SCHEDULE_NOTICE_EVENT } from './deploy/deploy-schedule-notice.js';
import { QA_HEALTH_EVENT } from './qa-health-event.js';
import { APPROVAL_UNDELIVERED_EVENT } from './approval-undelivered-event.js';
import { LAUNCH_RUN_EVENT } from './launch-run-event.js';
import { OUTREACH_EVENT } from '../shared/utils/outreach.js';
import { PRODUCT_OWNER_EVENT } from '../shared/utils/productOwner.js';
import { SPEND_LIMIT_EVENT } from './spend-limit-event.js';
import { SECURITY_CRITICAL_EVENT } from './security-fix-event.js';
import { DEPLOY_UNHEALTHY_EVENT } from './deploy/deploy-health-event.js';
import { SIGNAL_OWNER_SET_EVENT } from './signals/signal-owner-event.js';
import { AUTONOMY_OWNER_CHANGED_EVENT } from './autonomy-owner-event.js';
import { QA_TURN_ON_EVENT } from './qa-turn-on-event.js';
import { SESSION_NEEDS_INPUT_EVENT } from './session-needs-input.js';
import { v4 as uuidv4 } from 'uuid';
import {
  buildMessages,
  broadcastSessionId,
  filterTokensForBroadcastVisibility,
  filterTokensForSessionOwner,
  mapBroadcastToPush,
  resolveDeps,
  sendExpoPush,
  tokenAcceptsEvent,
  type BroadcastData,
  type DeviceTokenRowWithPrefs,
  type PushDispatchDeps,
} from './push.js';
import { HUB_CHAT_MESSAGE_EVENT, mentionedUserIds } from './hub-chat-events.js';
import { REMINDER_DUE_EVENT } from './reminders-events.js';
import { PROACTIVE_OFFER_EVENT } from '../shared/utils/serverAgentProactive.js';
import {
  PROACTIVE_MESSAGE_EVENT,
  parseProactiveMessageMetadata,
} from '../shared/utils/proactiveChannelMessage.js';
import { SESSION_POLLER_NOTIFY_EVENT } from './session-pollers/session-poller-scheduler.js';
import { DEFAULT_BRANCH_CI_FAILED_EVENT } from './finalize/default-branch-events.js';
import { pushCategoryIdFor } from '../shared/utils/approvals.js';
import { isLocalBundledServer } from './auth.js';
import { getActiveOrgId } from './orgs.js';
import { listMembersForOrg } from './memberships-store.js';
import { assignedProjectIdsForUser, restrictedProjectIds } from './project-members-store.js';
import { canViewProject } from './project-visibility.js';
import { getUserNotificationPrefs } from './notification-prefs-store.js';
import {
  countUnreadNotifications,
  insertNotification,
  type InsertNotificationInput,
  type InsertNotificationResult,
} from './notifications-store.js';
import {
  categoryChannelDefault,
  type ChannelDefaults,
  type NotificationCategoryId,
  type PushEventType,
} from '../shared/utils/notificationCategories.js';
import type { BroadcastFn } from './types.js';
import { NO_VIEWER, redactForeignMachines } from './desktop-runner/machine-privacy.js';
import {
  EPIC_MANAGER_ENGINE_OUT_EVENT,
  EPIC_MANAGER_STALLED_EVENT,
} from './epic-manager-events.js';
import { PRODUCTION_APP_UNHEALTHY_EVENT } from './preview/production-environment-event.js';
import { STRIPE_CONNECTION_EVENT } from './billing/stripe-connection-event.js';
import { PRODUCTION_EMAIL_EVENT } from './preview/production-email-event.js';
import { PRODUCTION_DATABASE_EVENT } from './preview/production-database-event.js';
import { OPERATIONS_REPORT_EVENT } from './operations-report-event.js';
import { DISK_SPACE_EVENT } from './disk-space-event.js';
import { PRODUCTION_POOL_EVENT } from './preview/production-pool-event.js';
import { ENVIRONMENT_CLEANUP_STUCK_EVENT } from './preview/environment-cleanup-event.js';
import { hasAtLeastRole } from './roles.js';
import { AUTO_MERGE_BLOCKED_EVENT } from './finalize/pr-merge-intent.js';

export const NOTIFICATION_CREATED_EVENT = 'notification_created';

/**
 * Desktop-only notices have no inbox row, so the unique (user_id, source_key)
 * index can't dedupe repeated broadcasts. Remember recent keys in memory.
 */
const DESKTOP_ONLY_DEDUPE_TTL_MS = 10 * 60 * 1000;
const DESKTOP_ONLY_DEDUPE_MAX = 5000;
const desktopOnlySeen = new Map<string, number>();

/** True the first time `userId`/`sourceKey` is seen within the TTL. */
export function claimDesktopOnlyNotice(
  userId: string,
  sourceKey: string,
  now: number = Date.now(),
): boolean {
  const key = `${userId}\u0000${sourceKey}`;
  const seenAt = desktopOnlySeen.get(key);
  if (seenAt !== undefined && now - seenAt < DESKTOP_ONLY_DEDUPE_TTL_MS) return false;
  desktopOnlySeen.delete(key);
  desktopOnlySeen.set(key, now);
  // Map iterates in insertion order, so the oldest keys come first.
  for (const [k, at] of desktopOnlySeen) {
    if (desktopOnlySeen.size <= DESKTOP_ONLY_DEDUPE_MAX && now - at < DESKTOP_ONLY_DEDUPE_TTL_MS) {
      break;
    }
    desktopOnlySeen.delete(k);
  }
  return true;
}

export function resetDesktopOnlyDedupeForTests(): void {
  desktopOnlySeen.clear();
}

/** Who a notification is addressed to, before preferences apply. */
export type RecipientSpec =
  | { kind: 'session'; sessionId: string }
  | { kind: 'users'; userIds: string[] }
  | { kind: 'project' }
  /** Hub Chat members who would be notified (`getChatPushUserIds`). */
  | { kind: 'chat' }
  /**
   * A user's own personal item (a reminder). Authorized by ownership, not by
   * project visibility: the event carries nothing beyond what the user wrote
   * or asked an agent to write for them.
   */
  | { kind: 'self'; userId: string }
  /**
   * These Admins and Owners of `orgId`. Authorized by that role instead of by a
   * project, so the text must hold nothing the listed users may not read.
   */
  | { kind: 'org_admins'; orgId: string; userIds: string[] };

export interface NotificationIntent {
  category: NotificationCategoryId;
  /**
   * Push event key the event used before user prefs existed. Drives the
   * legacy device filters and the `enabled_events` fallback. Null for
   * categories that never pushed.
   */
  pushEvent: PushEventType | null;
  title: string;
  body: string;
  data: Record<string, unknown>;
  projectId: string | null;
  /** Dedupes repeated broadcasts of the same event per user. */
  sourceKey: string;
  recipients: RecipientSpec;
  /**
   * Per-user category override. Returning null means the user gets no inbox
   * row and push falls back to the device check for `pushEvent`.
   */
  categoryForUser?: (userId: string) => NotificationCategoryId | null;
  /**
   * `legacy`: push targets the project/session device filters (events that
   * pushed before user prefs). `recipients`: push targets only the resolved
   * users' own devices.
   */
  deviceScope: 'legacy' | 'recipients';
  /**
   * For a sender that sends again to whoever is not in `FanoutResult.settled`:
   * a user whose inbox write failed gets no push yet, or each try would push.
   */
  pushAfterInbox?: boolean;
}

export interface FanoutDeps extends PushDispatchDeps {
  broadcast?: BroadcastFn;
  getPrefs?: (userId: string, category: NotificationCategoryId) => StoredPrefs;
  insert?: (input: InsertNotificationInput) => InsertNotificationResult;
  countUnread?: (userId: string) => number;
  /** Users who can currently view the project; must throw when that cannot be determined. */
  listProjectUserIds?: (projectId: string) => string[];
  /**
   * Whether an anonymous org member may view the project: the authorization
   * for devices registered without a user id. Must throw when unknown.
   */
  isProjectOpenToOrg?: (projectId: string) => boolean;
  isLocalBundled?: () => boolean;
}

/** Channel switches plus whether they came from a stored row. */
export interface StoredPrefs extends ChannelDefaults {
  isDefault: boolean;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export function defaultGetPrefs(userId: string, category: NotificationCategoryId): StoredPrefs {
  const row = getUserNotificationPrefs(userId).find((p) => p.category === category);
  if (row) return row;
  return {
    in_app: categoryChannelDefault(category, 'in_app'),
    desktop: categoryChannelDefault(category, 'desktop'),
    push: categoryChannelDefault(category, 'push'),
    isDefault: true,
  };
}

/**
 * Users in the active org who can view `projectId`. No project id, or one
 * the model no longer knows, yields no one: we cannot prove who may see the
 * event's content.
 *
 * Throws when membership or the project ACL cannot be read. Callers must
 * treat that as "notify no one" rather than guessing, because an empty
 * restriction set would open restricted projects to the whole org.
 */
export function listProjectViewerUserIds(
  projectId: string | null,
  findProjectById: Required<PushDispatchDeps>['findProjectById'],
): string[] {
  if (!projectId) return [];
  const project = findProjectById(projectId);
  if (!project) return [];
  const members = listMembersForOrg(getActiveOrgId());
  const restricted = restrictedProjectIds();
  return members
    .filter((m) =>
      canViewProject(project, {
        userId: m.userId,
        role: m.role,
        assignedProjectIds: assignedProjectIdsForUser(m.userId),
        restrictedProjectIds: restricted,
      }),
    )
    .map((m) => m.userId);
}

/**
 * May an org member with no particular role or assignment view the project?
 * Shared, unrestricted projects only. Throws when the ACL can't be read.
 */
export function isProjectOpenToOrg(
  projectId: string,
  findProjectById: Required<PushDispatchDeps>['findProjectById'],
): boolean {
  const project = findProjectById(projectId);
  if (!project) return false;
  return canViewProject(project, {
    userId: null,
    assignedProjectIds: new Set<string>(),
    restrictedProjectIds: restrictedProjectIds(),
  });
}

// Broadcast → intent

const FINALIZE_FAILED_STATUSES = new Set(['failed', 'timed_out', 'infra_error']);
const DEPLOY_TERMINAL_STATUSES = new Set(['success', 'error']);

function fromLegacyPush(data: BroadcastData): NotificationIntent | null {
  const mapped = mapBroadcastToPush(data);
  if (!mapped) return null;
  const { event, payload } = mapped;
  const d = payload.data ?? {};
  const sessionId = broadcastSessionId(data);
  const projectId = str(data.projectId) ?? null;
  const recipients: RecipientSpec = sessionId
    ? { kind: 'session', sessionId }
    : { kind: 'project' };
  let sourceKey: string;
  switch (data.type) {
    case 'awaiting_input':
      sourceKey = `awaiting_feedback:${sessionId}:${(Array.isArray(data.askIds) ? data.askIds : []).join(',')}`;
      break;
    case 'finalize_run_completed':
      sourceKey = `finalize:${String(data.run_id)}:${String(data.failure_reason ?? data.status)}`;
      break;
    case 'support_ticket_created':
      sourceKey = `support_ticket:${String(d.ticketId ?? uuidv4())}`;
      break;
    case 'card_moved':
      sourceKey = `card_review:${String(data.cardId)}:${String(data.moveId ?? uuidv4())}`;
      break;
    case 'native_pr_update':
      sourceKey = `pr_review:${projectId}:${String(data.prNumber)}:${String(data.at ?? data.updatedAt ?? uuidv4())}`;
      break;
    case 'webhook_pr_merged':
      sourceKey = `pr_merged:${projectId}:${String(data.prNumber)}`;
      break;
    case 'infra_alert_transition':
      sourceKey = `infra_alert:${String(data.alertId)}:${String(data.toState)}:${String(data.at ?? uuidv4())}`;
      break;
    case 'infra_health_event':
      sourceKey = `infra_health:${String(data.healthEventId)}:${String(data.statusCode ?? '')}`;
      break;
    default:
      sourceKey = `${event}:${uuidv4()}`;
  }
  return {
    category: event === 'chat_message' ? 'dm' : event,
    pushEvent: event,
    deviceScope: 'legacy',
    title: payload.title,
    body: payload.body,
    data: { ...d },
    projectId,
    sourceKey,
    recipients,
  };
}

/**
 * Map a broadcast to the notification it should produce, or null. Exported
 * for tests. Hub Chat is handled separately (push-only).
 */
export function mapBroadcastToNotification(data: BroadcastData): NotificationIntent | null {
  if (!data || typeof data.type !== 'string') return null;
  if (data.suppressPush === true) return null;

  switch (data.type) {
    case HUB_CHAT_MESSAGE_EVENT: {
      const mapped = mapBroadcastToPush(data);
      if (!mapped) return null;
      const message = (data.message ?? {}) as { id?: unknown; refs?: unknown };
      const messageId = str(message.id);
      if (!messageId) return null;
      const isDm = data.channelKind === 'dm';
      const mentioned = mentionedUserIds(message.refs);
      return {
        category: isDm ? 'dm' : 'mention',
        pushEvent: 'chat_message',
        title: mapped.payload.title,
        body: mapped.payload.body,
        data: { ...(mapped.payload.data ?? {}) },
        projectId: null,
        sourceKey: `hub_chat:${messageId}`,
        recipients: { kind: 'chat' },
        categoryForUser: (userId) => (isDm ? 'dm' : mentioned.has(userId) ? 'mention' : null),
        deviceScope: 'recipients',
      };
    }

    case 'done': {
      // Only chat turn ends carry the assistant message; reviewer and
      // process-termination `done`s are not a finished turn for a person.
      const sessionId = broadcastSessionId(data);
      const message = (data.message ?? {}) as { id?: unknown };
      const messageId = str(data.messageId) ?? str(message.id);
      const owner = str(data.ownerUserId);
      if (!sessionId || !messageId || !owner) return null;
      const name = str(data.sessionName);
      return {
        category: 'session_completed',
        pushEvent: null,
        deviceScope: 'recipients',
        title: 'Session completed',
        body: `${name ? `"${name}"` : 'A session'} finished its turn`,
        data: { sessionId, agentId: data.agentId, type: 'session_completed' },
        projectId: str(data.projectId) ?? null,
        sourceKey: `session_completed:${messageId}`,
        recipients: { kind: 'users', userIds: [owner] },
      };
    }

    case 'session_forwarded': {
      // Only a forward handed to another user notifies; forwarding to
      // yourself already navigates you into the new session.
      const recipient = str(data.forwardedToUserId);
      const session = (data.session ?? {}) as { id?: unknown; name?: unknown; agent_id?: unknown };
      const sessionId = str(session.id);
      if (!recipient || !sessionId) return null;
      const name = str(session.name);
      const who = str(data.forwardedByName) ?? 'A teammate';
      return {
        category: 'session_shared',
        pushEvent: null,
        deviceScope: 'recipients',
        title: 'Session forwarded to you',
        body: `${who} forwarded ${name ? `"${name}"` : 'a session'} to you`,
        data: { sessionId, agentId: str(session.agent_id), type: 'session_shared' },
        projectId: str(data.projectId) ?? null,
        sourceKey: `session_shared:${sessionId}`,
        recipients: { kind: 'users', userIds: [recipient] },
      };
    }

    case 'browser_login_requested': {
      const sessionId = broadcastSessionId(data);
      const request = (data.request ?? {}) as { requestId?: unknown; domain?: unknown };
      const requestId = str(request.requestId);
      if (!sessionId || !requestId) return null;
      const owner = str(data.ownerUserId);
      const domain = str(request.domain) ?? 'a site';
      const who = str(data.agentName) ?? 'An agent';
      return {
        category: 'browser_sign_in',
        pushEvent: null,
        deviceScope: 'recipients',
        title: `Sign in to ${domain}`,
        body: `${who} is waiting for you to sign in to ${domain} in its browser`,
        data: {
          sessionId,
          agentId: data.agentId,
          domain,
          requestId,
          pane: 'browser',
          type: 'browser_sign_in',
        },
        projectId: str(data.projectId) ?? null,
        sourceKey: `browser_sign_in:${requestId}`,
        recipients: owner ? { kind: 'users', userIds: [owner] } : { kind: 'session', sessionId },
      };
    }

    case SESSION_NEEDS_INPUT_EVENT: {
      // Questions, approvals, sign-ins and disputed reviews notify through
      // their own events. A credential card and a build held for its acceptance
      // cases have no other signal, so they notify here.
      const cases = data.needsInput === 'acceptance_cases';
      if (data.needsInput !== 'credential' && !cases) return null;
      const sessionId = broadcastSessionId(data);
      if (!sessionId) return null;
      const owner = str(data.ownerUserId);
      const name = str(data.sessionName);
      return {
        category: 'awaiting_feedback',
        pushEvent: null,
        deviceScope: 'recipients',
        title: cases ? 'Acceptance cases need you' : 'Password or secret needed',
        body: `${name ? `"${name}"` : 'A session'} is waiting for you to ${cases ? 'approve its acceptance cases' : 'enter a password or secret'}`,
        data: { sessionId, agentId: data.agentId, type: 'awaiting_feedback' },
        projectId: str(data.projectId) ?? null,
        sourceKey: `needs_input:${String(data.needsInput)}:${sessionId}:${String(data.at ?? uuidv4())}`,
        recipients: owner ? { kind: 'users', userIds: [owner] } : { kind: 'session', sessionId },
      };
    }

    case 'approval_requested': {
      const sessionId = broadcastSessionId(data);
      const approval = (data.approval ?? {}) as {
        id?: unknown;
        action?: unknown;
        target?: unknown;
        domain?: unknown;
        canRemember?: unknown;
        sessionGrant?: unknown;
        expiresAt?: unknown;
      };
      const approvalId = str(approval.id);
      if (!sessionId || !approvalId) return null;
      const owner = str(data.ownerUserId);
      const action = str(approval.action) ?? 'act';
      const target = str(approval.target) ?? 'something';
      const who = str(data.agentName) ?? 'An agent';
      return {
        category: 'approval_requested',
        pushEvent: null,
        deviceScope: 'recipients',
        title: `Approve: ${action}`,
        body: `${who} wants to ${action} ${target.length > 120 ? `${target.slice(0, 117)}...` : target}`,
        data: {
          sessionId,
          agentId: data.agentId,
          approvalId,
          action,
          domain: str(approval.domain),
          canRemember: approval.canRemember === true,
          canAllowSession: !!approval.sessionGrant,
          expiresAt: typeof approval.expiresAt === 'number' ? approval.expiresAt : undefined,
          type: 'approval_requested',
        },
        projectId: str(data.projectId) ?? null,
        sourceKey: `approval_requested:${approvalId}`,
        recipients: owner ? { kind: 'users', userIds: [owner] } : { kind: 'session', sessionId },
      };
    }

    case SESSION_POLLER_NOTIFY_EVENT: {
      const sessionId = broadcastSessionId(data);
      const pollerId = str(data.pollerId);
      if (!sessionId || !pollerId) return null;
      const owner = str(data.ownerUserId);
      const kind =
        data.kind === 'complete' ||
        data.kind === 'reminder' ||
        data.kind === 'skipped' ||
        data.kind === 'paused'
          ? data.kind
          : ('run' as const);
      const projectId = str(data.projectId) ?? null;
      const runKey = String(data.runCount ?? '');
      return {
        category: 'session_poller',
        pushEvent: null,
        deviceScope: 'recipients',
        title: str(data.title) ?? 'Poller update',
        body: str(data.body) ?? '',
        data: { sessionId, agentId: data.agentId, projectId, pollerId, type: 'session_poller' },
        projectId,
        sourceKey: `session_poller:${pollerId}:${
          kind === 'complete'
            ? 'complete'
            : kind === 'reminder'
              ? `reminder:${runKey}`
              : kind === 'skipped'
                ? `skipped:${runKey}`
                : kind === 'paused'
                  ? `paused:${runKey}`
                  : `run:${runKey}`
        }`,
        recipients: owner ? { kind: 'users', userIds: [owner] } : { kind: 'session', sessionId },
      };
    }

    case REMINDER_DUE_EVENT: {
      const reminder = (data.reminder ?? {}) as Record<string, unknown>;
      const id = str(reminder.id);
      const owner = str(reminder.userId) ?? str(data.ownerUserId);
      if (!id || !owner) return null;
      const title = str(reminder.title) ?? 'Reminder';
      const notes = str(reminder.notes);
      const remindAt = str(reminder.remindAt);
      return {
        category: 'reminder',
        pushEvent: null,
        deviceScope: 'recipients',
        title: `Reminder: ${title.length > 120 ? `${title.slice(0, 117)}...` : title}`,
        body: notes ? (notes.length > 200 ? `${notes.slice(0, 197)}...` : notes) : 'Due now',
        data: {
          reminderId: id,
          sessionId: str(reminder.sessionId),
          agentId: str(reminder.agentId),
          projectId: str(reminder.projectId),
          type: 'reminder',
        },
        projectId: str(reminder.projectId) ?? null,
        // remindAt is part of the key so a snoozed reminder notifies again.
        sourceKey: `reminder:${id}:${remindAt ?? ''}`,
        recipients: { kind: 'self', userId: owner },
      };
    }

    case PROACTIVE_OFFER_EVENT: {
      // Only a newly raised offer notifies, and only when the user left
      // proactive push on; accept / snooze / expiry updates are silent.
      if (data.action !== 'created' || data.push !== true) return null;
      const offer = (data.offer ?? {}) as Record<string, unknown>;
      const id = str(offer.id);
      const owner = str(data.ownerUserId);
      if (!id || !owner) return null;
      const title = str(offer.title) ?? 'Your Server Agent has an offer';
      const reason = str(offer.reason);
      const target = (offer.target ?? {}) as Record<string, unknown>;
      return {
        category: 'server_agent_offer',
        pushEvent: null,
        deviceScope: 'recipients',
        title: title.length > 120 ? `${title.slice(0, 117)}...` : title,
        body: reason
          ? reason.length > 200
            ? `${reason.slice(0, 197)}...`
            : reason
          : 'Tap to review',
        data: {
          offerId: id,
          projectId: str(target.projectId),
          type: 'server_agent_offer',
        },
        // Offers are the user's own: authorized by ownership, like reminders.
        projectId: null,
        sourceKey: `server_agent_offer:${id}`,
        recipients: { kind: 'self', userId: owner },
      };
    }

    case PROACTIVE_MESSAGE_EVENT: {
      // One push per proactive channel message, however many offers it
      // lists. It opens the Everything channel the message was posted in.
      if (data.action !== 'created' || data.push !== true) return null;
      const owner = str(data.ownerUserId);
      const messageId = str(data.messageId);
      const channelId = str(data.channelId);
      const meta = parseProactiveMessageMetadata(data.metadata);
      if (!owner || !messageId || !channelId || !meta || meta.items.length === 0) return null;
      const [first] = meta.items;
      const clip = (v: string, max: number) => (v.length > max ? `${v.slice(0, max - 3)}...` : v);
      const title =
        meta.items.length === 1 ? first.title : `${meta.items.length} things came up for you`;
      const body =
        meta.items.length === 1
          ? first.reason || 'Tap to review'
          : meta.items.map((it) => it.title).join(' · ');
      return {
        category: 'server_agent_offer',
        pushEvent: null,
        deviceScope: 'recipients',
        title: clip(title || 'Your assistant has something for you', 120),
        body: clip(body, 200),
        data: {
          type: 'server_agent_offer',
          channelId,
          sessionId: str(data.sessionId),
          messageId,
          offerId: first.offerId,
          offerIds: meta.items.map((it) => it.offerId),
        },
        projectId: null,
        sourceKey: `server_agent_offer_message:${messageId}`,
        recipients: { kind: 'self', userId: owner },
      };
    }

    case 'finalize_run_completed': {
      const legacy = fromLegacyPush(data);
      if (legacy) return legacy;
      const status = str(data.status);
      if (!status || !FINALIZE_FAILED_STATUSES.has(status)) return null;
      const sessionId = broadcastSessionId(data);
      if (!sessionId) return null;
      const name = str(data.sessionName);
      const reason = str(data.failure_reason);
      return {
        category: 'finalize_failed',
        pushEvent: null,
        deviceScope: 'recipients',
        title: 'Finalize failed',
        body: `${name ? `"${name}"` : 'A session'} failed Finalize${reason ? ` (${reason.replace(/_/g, ' ')})` : ''}`,
        data: {
          sessionId,
          agentId: data.agentId,
          runId: data.run_id,
          failureReason: reason,
          type: 'finalize_failed',
        },
        projectId: str(data.projectId) ?? null,
        sourceKey: `finalize:${String(data.run_id)}:${status}`,
        recipients: { kind: 'session', sessionId },
      };
    }

    case DEFAULT_BRANCH_CI_FAILED_EVENT: {
      const projectId = str(data.projectId) ?? null;
      const breakageId = str(data.breakageId);
      const runId = str(data.runId);
      if (!projectId || !breakageId || !runId) return null;
      const branch = str(data.branch) ?? 'default branch';
      const sha = str(data.headSha);
      const failing = Array.isArray(data.failing)
        ? data.failing.filter((f): f is string => typeof f === 'string' && f.length > 0)
        : [];
      const listed = failing.slice(0, 3).join(', ');
      const more = failing.length > 3 ? ` +${failing.length - 3} more` : '';
      return {
        category: 'default_branch_ci_failed',
        pushEvent: null,
        deviceScope: 'recipients',
        title: `CI failing on ${projectId}/${branch}`,
        body:
          `${listed ? `${listed}${more} failed` : 'CI failed'}` +
          `${sha ? ` at ${sha.slice(0, 8)}` : ''}`,
        data: {
          projectId,
          cardId: str(data.cardId),
          breakageId,
          runId,
          branch,
          type: 'default_branch_ci_failed',
        },
        projectId,
        // A reopened breakage keeps its id, so the run makes the key unique.
        sourceKey: `default_branch_ci_failed:${breakageId}:${runId}`,
        recipients: { kind: 'project' },
      };
    }

    case 'card_assigned': {
      const userId = str(data.assignedUserId);
      const cardId = str(data.cardId);
      if (!userId || !cardId) return null;
      const title = str(data.cardTitle) ?? 'A card';
      const by = str(data.assignedByName);
      return {
        category: 'card_assigned_to_you',
        pushEvent: null,
        deviceScope: 'recipients',
        title: 'Card assigned to you',
        body: `"${title}"${by ? ` was assigned to you by ${by}` : ' was assigned to you'}`,
        data: { projectId: data.projectId, cardId, type: 'card_assigned_to_you' },
        projectId: str(data.projectId) ?? null,
        sourceKey: `card_assigned:${cardId}:${userId}:${str(data.assignmentId) ?? uuidv4()}`,
        recipients: { kind: 'users', userIds: [userId] },
      };
    }

    case AUTO_MERGE_BLOCKED_EVENT: {
      const sessionId = broadcastSessionId(data);
      const prUrl = str(data.prUrl);
      if (!sessionId || !prUrl) return null;
      const name = str(data.sessionName);
      const detail = str(data.detail);
      return {
        category: 'escalation',
        pushEvent: null,
        deviceScope: 'recipients',
        title: 'Pull request waits for a merge',
        body: `${name ? `"${name}"` : 'A session'} pushed, but auto-merge did not go through${detail ? ` (${detail})` : ''}`,
        data: {
          projectId: data.projectId,
          sessionId,
          prUrl,
          type: 'escalation',
        },
        projectId: str(data.projectId) ?? null,
        sourceKey: `auto_merge_blocked:${sessionId}:${prUrl}:${detail ?? ''}`,
        recipients: { kind: 'session', sessionId },
      };
    }

    case EPIC_MANAGER_STALLED_EVENT: {
      const owner = str(data.ownerUserId);
      const sessionId = str(data.sessionId);
      const cardId = str(data.cardId);
      if (!owner || !sessionId || !cardId) return null;
      const epicName = str(data.epicName);
      const reason = str(data.reason);
      return {
        category: 'escalation',
        pushEvent: null,
        deviceScope: 'recipients',
        title: epicName ? `Epic manager needs you: ${epicName}` : 'Epic manager needs you',
        body: `"${str(data.cardTitle) ?? 'A card'}" is held${reason ? `: ${reason}` : ''}`,
        data: {
          projectId: data.projectId,
          sessionId,
          epicId: data.epicId,
          cardId,
          type: 'escalation',
        },
        projectId: str(data.projectId) ?? null,
        sourceKey: `epic_manager_stalled:${sessionId}:${cardId}`,
        recipients: { kind: 'users', userIds: [owner] },
      };
    }

    case EPIC_MANAGER_ENGINE_OUT_EVENT: {
      const owner = str(data.ownerUserId);
      const sessionId = str(data.sessionId);
      if (!owner || !sessionId) return null;
      const epicName = str(data.epicName);
      return {
        category: 'escalation',
        pushEvent: null,
        deviceScope: 'recipients',
        title: epicName ? `Epic stands still: ${epicName}` : 'Epic stands still',
        body: `${str(data.engine) ?? 'The engine'} of its manager gave out and no other engine is available. The manager's chat says when access returns.`,
        data: { projectId: data.projectId, sessionId, epicId: data.epicId, type: 'escalation' },
        projectId: str(data.projectId) ?? null,
        sourceKey: `epic_manager_engine_out:${sessionId}:${String(data.at)}`,
        recipients: { kind: 'users', userIds: [owner] },
      };
    }

    case 'deployment_update': {
      const dep = (data.deployment ?? {}) as Record<string, unknown>;
      const id = str(dep.id);
      const status = str(dep.status);
      if (!id || !status || !DEPLOY_TERMINAL_STATUSES.has(status)) return null;
      const projectId = str(data.projectId) ?? str(dep.project_id) ?? str(dep.projectId) ?? null;
      const env = str(dep.environment) ?? 'deployment';
      const triggeredBy = str(dep.triggered_by) ?? str(dep.triggeredBy);
      const ok = status === 'success';
      return {
        category: 'deploy_outcome',
        pushEvent: null,
        deviceScope: 'recipients',
        title: ok ? 'Deploy succeeded' : 'Deploy failed',
        body: `${env}${str(dep.ref) ? ` @ ${String(dep.ref).slice(0, 12)}` : ''}${!ok && str(dep.error) ? `: ${String(dep.error).slice(0, 120)}` : ''}`,
        data: { projectId, deploymentId: id, environment: env, status, type: 'deploy_outcome' },
        projectId,
        sourceKey: `deploy:${id}:${status}`,
        recipients: triggeredBy ? { kind: 'users', userIds: [triggeredBy] } : { kind: 'project' },
      };
    }

    case DEPLOY_SCHEDULE_NOTICE_EVENT: {
      const projectId = str(data.projectId);
      const scheduleId = str(data.scheduleId);
      const kind = str(data.kind);
      const slotMs = data.slotMs;
      if (!projectId || !scheduleId || !kind || typeof slotMs !== 'number') return null;
      const owner = str(data.ownerUserId);
      // With the project gone there is no access list to check and no page to
      // open, but the text only repeats the owner's own schedule settings.
      const projectMissing = data.projectMissing === true;
      if (projectMissing && !owner) return null;
      const linkedProjectId = projectMissing ? null : projectId;
      const recipients: RecipientSpec = !owner
        ? { kind: 'project' }
        : projectMissing
          ? { kind: 'self', userId: owner }
          : { kind: 'users', userIds: [owner] };
      return {
        category: 'deploy_outcome',
        pushEvent: null,
        deviceScope: 'recipients',
        title:
          kind === 'late'
            ? 'Scheduled deploy started late'
            : kind === 'missed'
              ? 'Scheduled deploy missed'
              : 'Scheduled deploy did not start',
        body: str(data.message) ?? '',
        data: {
          projectId: linkedProjectId,
          scheduleId,
          environment: data.environment,
          deploymentId: str(data.deploymentId),
          type: 'deploy_outcome',
        },
        projectId: linkedProjectId,
        sourceKey: `deploy_schedule:${scheduleId}:${slotMs}:${kind}`,
        recipients,
      };
    }

    case 'pr_environment_update': {
      if (data.status !== 'ready') return null;
      const env = (data.environment ?? {}) as Record<string, unknown>;
      const envId = str(env.id);
      const readyAt = str(env.readyAt);
      const headSha = str(env.headSha);
      const prNumber = typeof data.prNumber === 'number' ? data.prNumber : Number(env.prNumber);
      const projectId = str(data.projectId) ?? str(env.projectId) ?? null;
      if (!envId || !readyAt || !projectId || !Number.isFinite(prNumber)) return null;
      const url = str(env.url);
      const branch = str(env.headBranch);
      const notify = Array.isArray(data.notifyUserIds)
        ? data.notifyUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      return {
        category: 'pr_environment_ready',
        pushEvent: null,
        deviceScope: 'recipients',
        title: `PR #${prNumber} preview is ready`,
        body: url ?? (branch ? `Environment for ${branch} is up` : 'The PR environment is up'),
        data: { projectId, prNumber, url, type: 'pr_environment_ready' },
        projectId,
        // One notification per head commit. Spot reclaims, idle wakes and
        // retries rebuild the same head and each sets a new readyAt; keying on
        // readyAt announced every one of those rebuilds as a fresh preview.
        sourceKey: `pr_env_ready:${envId}:${headSha ?? readyAt}`,
        recipients: notify.length ? { kind: 'users', userIds: notify } : { kind: 'project' },
      };
    }

    case QA_HEALTH_EVENT:
    case QA_TURN_ON_EVENT: {
      const projectId = str(data.projectId);
      const title = str(data.title);
      const sourceKey = str(data.sourceKey);
      if (!projectId || !title || !sourceKey) return null;
      const notify = Array.isArray(data.notifyUserIds)
        ? data.notifyUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      return {
        category: 'qa_attention',
        pushEvent: null,
        deviceScope: 'recipients',
        title,
        body: str(data.message) ?? '',
        data: { projectId, type: data.type, page: 'finalize_settings' },
        projectId,
        sourceKey,
        recipients: notify.length ? { kind: 'users', userIds: notify } : { kind: 'project' },
        // Sent again until it is in the inbox, so a push must not go first.
        ...(data.type === QA_HEALTH_EVENT ? { pushAfterInbox: true } : {}),
      };
    }

    case APPROVAL_UNDELIVERED_EVENT:
    case AUTONOMY_OWNER_CHANGED_EVENT:
    case DEPLOY_UNHEALTHY_EVENT:
    case PRODUCTION_DATABASE_EVENT:
    case PRODUCTION_EMAIL_EVENT:
    case STRIPE_CONNECTION_EVENT:
    case SIGNAL_OWNER_SET_EVENT:
    case PRODUCTION_APP_UNHEALTHY_EVENT:
    case LAUNCH_RUN_EVENT:
    case PRODUCT_OWNER_EVENT:
    case OUTREACH_EVENT:
    case SECURITY_CRITICAL_EVENT:
    case SPEND_LIMIT_EVENT: {
      const projectId = str(data.projectId);
      const title = str(data.title);
      const sourceKey = str(data.sourceKey);
      if (!projectId || !title || !sourceKey) return null;
      const notify = Array.isArray(data.notifyUserIds)
        ? data.notifyUserIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      return {
        category: 'escalation',
        pushEvent: null,
        deviceScope: 'recipients',
        title,
        body: str(data.message) ?? '',
        data: { projectId, type: 'escalation' },
        projectId,
        sourceKey,
        recipients: { kind: 'users', userIds: notify },
        // Sent again until it is in the inbox, so a push must not go first.
        pushAfterInbox: true,
      };
    }

    case OPERATIONS_REPORT_EVENT: {
      const projectId = str(data.projectId);
      const reportId = str(data.reportId);
      const title = str(data.title);
      const sourceKey = str(data.sourceKey);
      if (!projectId || !reportId || !title || !sourceKey || !Array.isArray(data.notifyUserIds)) {
        return null;
      }
      return {
        category: 'operations_report',
        pushEvent: null,
        deviceScope: 'recipients',
        title,
        body: str(data.message) ?? '',
        data: { projectId, reportId, type: 'operations_report' },
        projectId,
        sourceKey,
        recipients: {
          kind: 'users',
          userIds: data.notifyUserIds.filter((id): id is string => typeof id === 'string'),
        },
        pushAfterInbox: true,
      };
    }

    case ENVIRONMENT_CLEANUP_STUCK_EVENT: {
      const orgId = str(data.orgId);
      const sourceKey = str(data.sourceKey);
      const title = str(data.title);
      if (!orgId || !sourceKey || !title || !Array.isArray(data.adminUserIds)) return null;
      return {
        category: 'environment_cleanup',
        pushEvent: null,
        deviceScope: 'recipients',
        title,
        body: str(data.body) ?? '',
        data: { type: 'environment_cleanup' },
        projectId: null,
        sourceKey,
        recipients: {
          kind: 'org_admins',
          orgId,
          userIds: data.adminUserIds.filter((id): id is string => typeof id === 'string'),
        },
        pushAfterInbox: true,
      };
    }

    case DISK_SPACE_EVENT:
    case PRODUCTION_POOL_EVENT: {
      const orgId = str(data.orgId);
      const sourceKey = str(data.sourceKey);
      const title = str(data.title);
      if (!orgId || !sourceKey || !title || !Array.isArray(data.adminUserIds)) return null;
      return {
        category: 'infra_alert',
        pushEvent: null,
        deviceScope: 'recipients',
        title,
        body: str(data.body) ?? '',
        data: { type: data.type },
        projectId: null,
        sourceKey,
        recipients: {
          kind: 'org_admins',
          orgId,
          userIds: data.adminUserIds.filter((id): id is string => typeof id === 'string'),
        },
        pushAfterInbox: true,
      };
    }

    default:
      return fromLegacyPush(data);
  }
}

// Fan-out

/**
 * Who receives this notification. Two separate steps, applied to every
 * routing kind:
 *
 *  1. who the event is addressed to (assignee, session owner, deploy
 *     trigger, or everyone on the project), then
 *  2. authorization: keep only users who can currently view the event's
 *     project. Being addressed never grants access; an assignee or session
 *     owner whose project access was revoked gets nothing.
 *
 * Hub Chat is authorized by current channel membership instead, which
 * `getChatPushUserIds` already reads. Every other event needs a resolvable
 * project, otherwise there is nobody we can prove may see it. Lookup errors
 * propagate so the caller aborts the fan-out.
 */
export function resolveRecipientUserIds(
  data: BroadcastData,
  intent: NotificationIntent,
  projectId: string | null,
  d: Pick<Required<PushDispatchDeps>, 'getChatPushUserIds' | 'getSessionOwnerById'>,
  listProjectUserIds: (projectId: string) => string[],
): string[] {
  if (intent.recipients.kind === 'chat') {
    return [...new Set(d.getChatPushUserIds({ ...intent.data, ...data }))];
  }
  if (intent.recipients.kind === 'self') return [intent.recipients.userId];
  if (intent.recipients.kind === 'org_admins') {
    const { orgId, userIds } = intent.recipients;
    return listMembersForOrg(orgId)
      .filter((m) => hasAtLeastRole(m.role, 'Admin') && userIds.includes(m.userId))
      .map((m) => m.userId);
  }
  if (!projectId) return [];
  const viewers = listProjectUserIds(projectId);
  let addressed: string[];
  switch (intent.recipients.kind) {
    case 'users':
      addressed = intent.recipients.userIds;
      break;
    case 'session': {
      const owner = d.getSessionOwnerById(intent.recipients.sessionId);
      addressed = owner ? [owner] : viewers;
      break;
    }
    case 'project':
      addressed = viewers;
      break;
  }
  const authorized = new Set(viewers);
  return [...new Set(addressed.filter((u) => !!u && authorized.has(u)))];
}

/**
 * A notification's push text for one recipient, as their inbox shows it:
 * another person's machine is withheld (machine-privacy.ts). A device with
 * no user (null) is nobody's, so every machine is withheld from it.
 */
export function pushTextFor(
  intent: Pick<NotificationIntent, 'title' | 'body' | 'data'>,
  userId: string | null,
  localBundled: boolean,
): { title: string; body: string; data: NotificationIntent['data'] } {
  const text = { title: intent.title, body: intent.body, data: intent.data };
  return localBundled ? text : redactForeignMachines(text, userId ?? NO_VIEWER);
}

/** Should this device get the push, given its owner's prefs? */
export function tokenWantsPush(
  token: DeviceTokenRowWithPrefs,
  intent: Pick<NotificationIntent, 'category' | 'pushEvent'>,
  prefs: StoredPrefs | null,
): boolean {
  if (prefs && !prefs.isDefault) return prefs.push;
  if (intent.pushEvent) return tokenAcceptsEvent(token, intent.pushEvent);
  return prefs ? prefs.push : false;
}

export interface FanoutResult {
  /** Who it was addressed to, whether or not it reached them. */
  recipients: string[];
  /**
   * The recipients who need no other try: the notification is in their inbox,
   * from now or before, or they turned the inbox off for this category. Whoever
   * is missing had a failed preference read or inbox write. Says nothing about
   * push.
   */
  settled: string[];
  inserted: number;
  pushed: number;
}

export async function handleBroadcastForNotifications(
  data: BroadcastData,
  deps: FanoutDeps = {},
): Promise<FanoutResult> {
  const empty: FanoutResult = { recipients: [], settled: [], inserted: 0, pushed: 0 };
  if (!data || data.suppressPush === true) return empty;
  const intent = mapBroadcastToNotification(data);
  if (!intent) return empty;

  const d = resolveDeps(deps);
  const getPrefs = deps.getPrefs ?? defaultGetPrefs;
  const insert = deps.insert ?? insertNotification;
  const countUnread = deps.countUnread ?? countUnreadNotifications;
  const localBundled = (deps.isLocalBundled ?? isLocalBundledServer)();
  const listProjectUserIds =
    deps.listProjectUserIds ??
    ((projectId: string) => listProjectViewerUserIds(projectId, d.findProjectById));

  // Forward agentId so a push tap can open the right chat (see push.ts).
  if (intent.data.agentId == null) {
    const sessionId = str(intent.data.sessionId);
    if (sessionId) {
      const agentId = d.getSessionAgentIdById(sessionId);
      if (agentId) intent.data.agentId = agentId;
    }
  }

  // Any failure while working out who may see this event aborts the whole
  // fan-out (inbox, live event and push). Falling back to a default here
  // would widen the audience, e.g. to every org member.
  let projectId = intent.projectId;
  let userIds: string[];
  try {
    if (!projectId && !['chat', 'self', 'org_admins'].includes(intent.recipients.kind)) {
      projectId = d.resolveProjectId({ type: data.type, ...intent.data });
    }
    userIds = resolveRecipientUserIds(data, intent, projectId, d, listProjectUserIds);
  } catch (err) {
    d.log(
      `[notifications] recipient resolution failed for ${String(data.type)}; notifying no one: ${
        (err as Error).message
      }`,
    );
    return empty;
  }
  const categoryByUser = new Map<string, NotificationCategoryId>();
  const prefsByUser = new Map<string, StoredPrefs>();
  // A user whose prefs can't be read gets nothing: guessing defaults could
  // push to someone who turned this category off.
  const prefsFailed = new Set<string>();
  const inboxFailed = new Set<string>();
  const settled = new Set<string>();
  for (const userId of userIds) {
    const category = intent.categoryForUser ? intent.categoryForUser(userId) : intent.category;
    if (!category) {
      settled.add(userId);
      continue;
    }
    categoryByUser.set(userId, category);
    try {
      prefsByUser.set(userId, getPrefs(userId, category));
    } catch (err) {
      prefsFailed.add(userId);
      d.log(`[notifications] prefs lookup failed for ${userId}: ${(err as Error).message}`);
    }
  }

  let inserted = 0;
  for (const [userId, prefs] of prefsByUser) {
    if (!prefs.in_app) {
      settled.add(userId);
      if (!prefs.desktop || !claimDesktopOnlyNotice(userId, intent.sourceKey)) continue;
      deps.broadcast?.({
        type: NOTIFICATION_CREATED_EVENT,
        ownerUserId: userId,
        inbox: false,
        desktop: true,
        notification: {
          category: categoryByUser.get(userId) ?? intent.category,
          title: intent.title,
          body: intent.body,
          data: intent.data,
          projectId,
          sourceKey: intent.sourceKey,
        },
      });
      continue;
    }
    try {
      const { notification, created } = insert({
        userId,
        projectId,
        category: categoryByUser.get(userId) ?? intent.category,
        title: intent.title,
        body: intent.body,
        data: intent.data,
        sourceKey: intent.sourceKey,
      });
      settled.add(userId);
      if (!created) continue;
      inserted += 1;
      deps.broadcast?.({
        type: NOTIFICATION_CREATED_EVENT,
        ownerUserId: userId,
        inbox: true,
        notification,
        desktop: prefs.desktop,
        unreadCount: countUnread(userId),
      });
    } catch (err) {
      if (!settled.has(userId)) inboxFailed.add(userId);
      d.log(`[notifications] inbox insert failed for ${userId}: ${(err as Error).message}`);
    }
  }

  // Push: legacy-scoped events keep their device filters; everything else
  // goes to the recipients' own devices only.
  let candidates: DeviceTokenRowWithPrefs[];
  if (intent.deviceScope === 'legacy' && intent.pushEvent) {
    candidates = filterTokensForSessionOwner(
      filterTokensForBroadcastVisibility(d.getAllTokens(), data, d),
      data,
      d,
    );
    // Outside single-tenant local mode every device needs authorization: an
    // attributed device through its user, an unattributed one as an
    // anonymous org member. A failed ACL read drops the unattributed ones.
    if (!localBundled) {
      const allowed = new Set(userIds);
      let anonymousAllowed = false;
      if (projectId && candidates.some((t) => !t.user_id)) {
        try {
          anonymousAllowed = (
            deps.isProjectOpenToOrg ?? ((id: string) => isProjectOpenToOrg(id, d.findProjectById))
          )(projectId);
        } catch (err) {
          d.log(`[notifications] project ACL read failed: ${(err as Error).message}`);
        }
      }
      candidates = candidates.filter((t) =>
        t.user_id ? allowed.has(t.user_id) : anonymousAllowed,
      );
    }
  } else {
    const allowed = new Set(userIds);
    candidates = d.getAllTokens().filter((t) => !!t.user_id && allowed.has(t.user_id));
  }
  const tokens = candidates.filter(
    (t) =>
      !(t.user_id && prefsFailed.has(t.user_id)) &&
      !(intent.pushAfterInbox && t.user_id && inboxFailed.has(t.user_id)) &&
      tokenWantsPush(t, intent, t.user_id ? (prefsByUser.get(t.user_id) ?? null) : null),
  );
  let pushed = 0;
  if (tokens.length) {
    // Each recipient's push reads as their inbox does: another person's
    // machine is withheld (machine-privacy.ts). A device with no user is
    // nobody's, so every machine is withheld from it.
    const byUser = new Map<string, DeviceTokenRowWithPrefs[]>();
    for (const t of tokens) {
      const key = t.user_id ?? '';
      byUser.set(key, [...(byUser.get(key) ?? []), t]);
    }
    const messages = [...byUser].flatMap(([userId, group]) => {
      const text = pushTextFor(intent, userId || null, localBundled);
      return buildMessages(group, {
        title: text.title,
        body: text.body,
        // The category lets mobile gate foreground banners on the right pref.
        data: { ...text.data, category: intent.category },
        categoryId: pushCategoryIdFor(intent.category, text.data),
      });
    });
    pushed = await sendExpoPush(messages, deps);
  }
  return { recipients: userIds, settled: [...settled], inserted, pushed };
}
