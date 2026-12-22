/**
 * Hub-level surfaces: pages that belong to the signed-in person on a Hub, not
 * to one project: everything under `/me` (reminders, todos, the Server Agent,
 * notification preferences, approvals and their rules, browser profiles and
 * their site policy, the dashboard), the bell inbox, Google, Hub chat and
 * voice transcription (it uses the Hub's provider key, which the desktop app
 * hides behind "Open Hub admin" for a Hub project).
 *
 * In the desktop app they follow the project the UI shows: when that project
 * is served by a Hub, the local server forwards these calls to that Hub and
 * relays its live events for them. A local project, or none, keeps the local
 * server's own. Site policy goes with them because a Hub project's sessions
 * are judged by their Hub's policy, so answering an approval there and
 * listing its rules happen on the same server.
 *
 * Two `/me` paths are routed apart (`ME_ROUTED_APART`):
 * - `/me/rules`: by the project the request names (`userRulesRoute` in
 *   server/hub-gateway.ts), since a rule for every project stays local.
 * - `/me/project-groups`: the desktop project picker's grouping. The picker
 *   lists the local section and every Hub's section at once, so its groups
 *   cannot follow one shown project.
 */

const ME_ROUTED_APART = ['rules', 'project-groups'];

// The OAuth callback is Google redirecting a browser to a server directly; it
// never carries the project header and stays wherever it lands.
const BODY = String.raw`\/(?:me\/(?!(?:${ME_ROUTED_APART.join('|')})(?:[/?#]|$))[^/?#]+|google|auth\/google\/(?!callback(?:[/?#]|$))[^/?#]+|chat|notifications|transcribe)(?:[/?#]|$)`;

/** A server request pathname (`/api/...`) for a Hub-level surface. */
export const HUB_LEVEL_API_PATH_RE = new RegExp(`^\\/api${BODY}`);

/**
 * A client call for a Hub-level surface: an API-relative path (`/me/reminders`)
 * or a full URL on the API base (`http://host/api/me/reminders`).
 */
export const HUB_LEVEL_CLIENT_URL_RE = new RegExp(`(?:^|\\/api)${BODY}`);

/**
 * Live event types of Hub-level surfaces. The desktop relays a Hub's to the
 * windows showing one of that Hub's projects, and sends the local server's
 * own only to windows showing a local project.
 */
export const HUB_LEVEL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'reminder_update',
  'reminder_due',
  'user_todo_update',
  'notification_created',
  'notification_read',
  // The bell lists the Hub's pending approvals, whichever project raised them.
  'approval_requested',
  'approval_resolved',
  'server_agent_offer',
  'server_agent_offer_update',
  'server_agent_proactive_message',
  'hub_chat_message',
  'hub_chat_message_update',
  'hub_chat_read',
  'hub_chat_channel_update',
  'hub_chat_message_meta',
  'hub_chat_notice',
  'google_chat_message',
  'google_chat_unread',
  'google_chat_events_status',
  'google_chat_mutes',
  'google_chat_draft_update',
  'slack_draft_update',
]);

/**
 * Field on a Hub-level event relayed from a Hub: the Hub's URL, lower-cased
 * without trailing slashes, the same value as the client's `gatewayHubScope`.
 * The local server's own Hub-level events carry none.
 */
export const HUB_SCOPE_FIELD = 'hubScope';

/**
 * Whether a window showing `scope` (`local` or a Hub URL) should apply this
 * event. Hub-level events apply only from the source shown, so one sent just
 * before a switch never lands in the next source's inbox, badges or stores.
 */
export function hubLevelEventApplies(event: Record<string, unknown>, scope: string): boolean {
  if (typeof event.type !== 'string' || !HUB_LEVEL_EVENT_TYPES.has(event.type)) return true;
  const source = typeof event[HUB_SCOPE_FIELD] === 'string' ? event[HUB_SCOPE_FIELD] : 'local';
  return source === scope;
}

/**
 * WebSocket frame a desktop window sends on connect and whenever it shows
 * another project: `{ type, projectId }` (`projectId` null for none). The
 * local server uses it to pick which source's Hub-level events the window gets.
 */
export const ACTIVE_PROJECT_FRAME = 'active_project';
