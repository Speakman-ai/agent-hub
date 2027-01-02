/**
 * Pure helpers for answering agent approval requests, shared by web and
 * mobile (session banner, bell rows, push actions, Settings → Approvals) and
 * by the server's push builder for the notification category id.
 */

export type ApprovalDecision = 'allow_once' | 'always_allow' | 'allow_session' | 'deny';

/**
 * Action of the approval the first `chrome` op of a session raises. Its
 * remembering answer is "Allow for this session": it grants that session only
 * and saves no rule. Agents cannot raise a request with this action.
 */
export const CHROME_SESSION_APPROVAL_ACTION = 'use_chrome';

/** What the remembering answer keeps: a saved rule, or a grant for this session only. */
export type ApprovalRememberScope = 'rule' | 'session';
export type ApprovalStatusWire = 'pending' | 'allowed' | 'denied' | 'cancelled';

/** Shape of `serializeApproval` from `GET /api/me/approvals`. */
export interface ApprovalWire {
  id: string;
  sessionId: string;
  agentId: string;
  projectId: string | null;
  action: string;
  target: string;
  domain: string | null;
  details: string;
  /** Claude tool name when the request came from "Ask before commands". */
  commandTool?: string | null;
  /**
   * Set when the project always asks a person about this kind of action. Its
   * `sessionId` is empty when no session raised it (a deploy trigger).
   */
  alwaysAskKind?: string | null;
  status: ApprovalStatusWire;
  resolution: string | null;
  ruleId: string | null;
  canRemember: boolean;
  /** Absent from older servers, which only remember rules. */
  rememberScope?: ApprovalRememberScope | null;
  /**
   * What "Allow for this session" (`allow_session`) would cover: every
   * request for `action` in the session, or only on `domain` when set. Null
   * or absent when it is not offered.
   */
  sessionGrant?: { action: string; domain: string | null } | null;
  /** Set on list rows, so a view of every session can say where it came from. */
  sessionName?: string | null;
  projectName?: string | null;
  requestedAt: number;
  expiresAt: number;
  resolvedAt: number | null;
}

/** Shape of one row from `GET /api/me/approval-rules`. */
export interface ApprovalRuleWire {
  id: string;
  profileId: string;
  userId: string;
  domain: string;
  action: string;
  effect: 'allow' | 'require';
  sourceRequestId: string | null;
  createdAt: string;
}

/** One Always allow rule saved from an Ask before commands approval. */
export interface CommandApprovalRuleWire {
  id: string;
  userId: string;
  projectId: string;
  projectName: string;
  /** Claude tool name, e.g. `Bash` or `Edit`. */
  tool: string;
  /** Command prefix, file path, host, or `*`, depending on the tool. */
  ruleKey: string;
  sourceRequestId: string | null;
  createdAt: string;
}

/** WS broadcast types the approval surfaces react to. */
export const APPROVAL_REQUESTED_EVENT = 'approval_requested';
export const APPROVAL_RESOLVED_EVENT = 'approval_resolved';
export const APPROVAL_WS_EVENTS: ReadonlySet<string> = new Set([
  APPROVAL_REQUESTED_EVENT,
  APPROVAL_RESOLVED_EVENT,
]);

/**
 * Notification category id registered on the device for actionable approval
 * pushes, and sent as Expo `categoryId`. Underscores only: Expo warns that
 * colons and hyphens can break categories.
 */
export const APPROVAL_PUSH_CATEGORY = 'approval_requested';

/** Category for approvals that also offer Allow for this session. */
export const APPROVAL_PUSH_SESSION_CATEGORY = 'approval_requested_session';

type PushDecision = Extract<ApprovalDecision, 'allow_once' | 'allow_session' | 'deny'>;

/**
 * Push action buttons. Always allow needs a domain and a visible target to be
 * a sensible one-tap choice, so the lock screen only offers the two answers
 * that are safe for every request.
 */
export const APPROVAL_PUSH_ACTIONS: ReadonlyArray<{
  identifier: PushDecision;
  buttonTitle: string;
  destructive: boolean;
}> = [
  { identifier: 'allow_once', buttonTitle: 'Allow once', destructive: false },
  { identifier: 'deny', buttonTitle: 'Deny', destructive: true },
];

/**
 * Buttons for an approval that can be allowed for the rest of its session.
 * That answer ends with the session, so it is offered on the lock screen too.
 */
export const APPROVAL_PUSH_SESSION_ACTIONS: ReadonlyArray<{
  identifier: PushDecision;
  buttonTitle: string;
  destructive: boolean;
}> = [
  { identifier: 'allow_once', buttonTitle: 'Allow once', destructive: false },
  { identifier: 'allow_session', buttonTitle: 'Allow for this session', destructive: false },
  { identifier: 'deny', buttonTitle: 'Deny', destructive: true },
];

/** Whether a push payload or raw broadcast offers Allow for this session. */
function offersSessionGrant(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as { canAllowSession?: unknown; approval?: { sessionGrant?: unknown } };
  return d.canAllowSession === true || !!d.approval?.sessionGrant;
}

/** Expo `categoryId` for a catalog notification category, if it has actions. */
export function pushCategoryIdFor(
  category: string | null | undefined,
  data?: unknown,
): string | undefined {
  if (category !== 'approval_requested') return undefined;
  return offersSessionGrant(data) ? APPROVAL_PUSH_SESSION_CATEGORY : APPROVAL_PUSH_CATEGORY;
}

/** The decision a push action button maps to, or null for a plain tap. */
export function pushActionDecision(actionIdentifier: unknown): PushDecision | null {
  return actionIdentifier === 'allow_once' ||
    actionIdentifier === 'allow_session' ||
    actionIdentifier === 'deny'
    ? actionIdentifier
    : null;
}

/** Approval id carried by a bell row or push payload, if it is an approval. */
export function approvalIdFromNotification(n: {
  category?: unknown;
  data?: unknown;
}): string | null {
  const data = (n.data && typeof n.data === 'object' ? n.data : {}) as Record<string, unknown>;
  const isApproval = n.category === 'approval_requested' || data.type === 'approval_requested';
  if (!isApproval) return null;
  if (typeof data.approvalId === 'string' && data.approvalId) return data.approvalId;
  // Foreground banners carry the raw broadcast, which nests the approval.
  const nested = data.approval as { id?: unknown } | undefined;
  return typeof nested?.id === 'string' && nested.id ? nested.id : null;
}

/** Ids of the approvals in `list` that are still waiting for an answer. */
export function pendingApprovalIds(list: readonly ApprovalWire[]): Set<string> {
  return new Set(list.filter((a) => a.status === 'pending').map((a) => a.id));
}

/** Drop one approval from a pending list (answered here or resolved elsewhere). */
export function withoutApproval(list: readonly ApprovalWire[], id: string): ApprovalWire[] {
  return list.filter((a) => a.id !== id);
}

/**
 * Reconcile a fetched pending list with ids already known to be settled. An
 * approval never returns to pending once answered, so a list response that
 * was in flight when the answer (or `approval_resolved`) landed must not
 * bring it back.
 */
export function reconcilePendingApprovals(
  list: readonly ApprovalWire[],
  settled: ReadonlySet<string>,
): ApprovalWire[] {
  return sortPendingApprovals(list).filter((a) => !settled.has(a.id));
}

/** Oldest first: the agent is blocked on the earliest request. */
export function sortPendingApprovals(list: readonly ApprovalWire[]): ApprovalWire[] {
  return list.filter((a) => a.status === 'pending').sort((a, b) => a.requestedAt - b.requestedAt);
}

/**
 * What Settings, Approvals lists as waiting. Only self-running projects have a list of
 * actions that always wait for a person, and nobody may be in the session that asked. Any
 * other request holds up a turn and is answered in its session.
 */
export function approvalsForSettings(list: readonly ApprovalWire[]): ApprovalWire[] {
  return list.filter((a) => !!a.alwaysAskKind);
}

/** "expires in 3h", "expires in 12m", "expires in under a minute". */
export function formatApprovalExpiry(expiresAt: number, now: number = Date.now()): string {
  const ms = expiresAt - now;
  if (ms <= 0) return 'expired';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'expires in under a minute';
  if (minutes < 60) return `expires in ${minutes}m`;
  return `expires in ${Math.floor(minutes / 60)}h`;
}

const CHROME_ACTION_LABEL = 'use';

/** Verbs for the actions an "Ask before commands" hook raises. */
const COMMAND_ACTION_LABELS: Record<string, string> = {
  run_command: 'run',
  edit_file: 'edit',
  edit_outside_project: 'edit outside the project folder:',
  read_outside_project: 'read outside the project folder:',
  fetch_url: 'fetch',
  use_tool: 'use tool',
};

/** Short headline for a request: "send email to ann@example.com". */
export function describeApproval(
  a: Pick<ApprovalWire, 'action' | 'target'> & { commandTool?: string | null },
): string {
  const target = a.target.length > 140 ? `${a.target.slice(0, 137)}...` : a.target;
  const action =
    (a.commandTool && COMMAND_ACTION_LABELS[a.action]) ||
    (a.action === CHROME_SESSION_APPROVAL_ACTION ? CHROME_ACTION_LABEL : a.action);
  return target ? `${action} ${target}` : action;
}

/** Label of the remembering button: "Always allow", or "Allow for this session". */
export function alwaysAllowLabel(a: { rememberScope?: ApprovalRememberScope | null }): string {
  return a.rememberScope === 'session' ? 'Allow for this session' : 'Always allow';
}

/** Label of the Allow for this session button, naming what it covers. */
export function allowSessionLabel(a: Pick<ApprovalWire, 'sessionGrant'>): string | null {
  const g = a.sessionGrant;
  if (!g) return null;
  return g.domain
    ? `Allow every ${g.action} on ${g.domain} this session`
    : `Allow every ${g.action} this session`;
}

/** "Session name · Project" for an approval shown outside its session. */
export function approvalSourceLabel(
  a: Pick<ApprovalWire, 'sessionName' | 'projectName'> & { sessionId?: string },
): string {
  const session = a.sessionName || (a.sessionId === '' ? null : 'Untitled session');
  return [session, a.projectName].filter(Boolean).join(' · ');
}

/** Confirmation copy after a decision lands. */
export function decisionResultLabel(
  decision: ApprovalDecision,
  a: { rememberScope?: ApprovalRememberScope | null } = {},
): string {
  switch (decision) {
    case 'allow_once':
      return 'Allowed once';
    case 'always_allow':
      return a.rememberScope === 'session' ? 'Allowed for this session' : 'Always allowed';
    case 'allow_session':
      return 'Allowed for this session';
    case 'deny':
      return 'Denied';
  }
}

/**
 * Error copy for a failed answer. The server answers 409 when the request was
 * already answered, timed out, or the turn was stopped.
 */
export function answerErrorMessage(err: unknown): string {
  const e = err as { status?: unknown; message?: unknown } | null;
  const msg = typeof e?.message === 'string' ? e.message : '';
  if (e?.status === 409 || /already answered|no longer waiting|expired/i.test(msg)) {
    return msg || 'This approval is no longer waiting for an answer.';
  }
  return msg || 'Could not send your answer.';
}

export interface ApprovalRuleGroup {
  profileId: string;
  label: string;
  rules: ApprovalRuleWire[];
}

/**
 * Group remembered rules by browser profile for Settings. Profiles are looked
 * up for a readable "Agent · Project" label; an unknown profile falls back to
 * a generic label rather than hiding its rules.
 */
export function groupApprovalRules(
  rules: readonly ApprovalRuleWire[],
  profiles: ReadonlyArray<{ id: string; agentName: string; projectName: string }>,
): ApprovalRuleGroup[] {
  const names = new Map(profiles.map((p) => [p.id, `${p.agentName} · ${p.projectName}`]));
  const groups = new Map<string, ApprovalRuleGroup>();
  for (const r of rules) {
    let g = groups.get(r.profileId);
    if (!g) {
      g = { profileId: r.profileId, label: names.get(r.profileId) ?? 'Browser profile', rules: [] };
      groups.set(r.profileId, g);
    }
    g.rules.push(r);
  }
  for (const g of groups.values()) {
    g.rules.sort((a, b) => a.domain.localeCompare(b.domain) || a.action.localeCompare(b.action));
  }
  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** "Always allow" / "Always ask" for a rule's effect. */
export function ruleEffectLabel(effect: ApprovalRuleWire['effect']): string {
  return effect === 'require' ? 'Always ask' : 'Always allow';
}

export interface CommandApprovalRuleGroup {
  projectId: string;
  label: string;
  rules: CommandApprovalRuleWire[];
}

/** Group command rules by project for Settings, ordered by project name, then tool and key. */
export function groupCommandApprovalRules(
  rules: readonly CommandApprovalRuleWire[],
): CommandApprovalRuleGroup[] {
  const groups = new Map<string, CommandApprovalRuleGroup>();
  for (const r of rules) {
    let g = groups.get(r.projectId);
    if (!g) {
      g = { projectId: r.projectId, label: r.projectName || r.projectId, rules: [] };
      groups.set(r.projectId, g);
    }
    g.rules.push(r);
  }
  for (const g of groups.values()) {
    g.rules.sort((a, b) => a.tool.localeCompare(b.tool) || a.ruleKey.localeCompare(b.ruleKey));
  }
  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
}
