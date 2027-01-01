/**
 * Persistence for agent approval requests and remembered rules. The wait
 * itself (the parked turn) lives in `approval-requests.ts`; this module only
 * reads and writes rows.
 */
import { v4 as uuidv4 } from 'uuid';
import { getOrgsDb } from './orgs.js';

export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'cancelled';
export type ApprovalResolution =
  | 'allow_once'
  | 'always_allow'
  | 'auto_allowed'
  | 'allow_session'
  | 'session_allowed'
  | 'deny'
  | 'timeout'
  | 'aborted';
export type ApprovalRuleEffect = 'allow' | 'require';

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  userId: string | null;
  agentId: string;
  projectId: string | null;
  profileId: string | null;
  action: string;
  target: string;
  domain: string | null;
  details: string;
  /** Claude tool name when an "Ask before commands" hook raised the request. */
  commandTool: string | null;
  /** What Always allow would remember for that tool; null when it cannot. */
  commandKey: string | null;
  /** The always-ask kind this request was raised for; null for any other request. */
  askKind: string | null;
  /** The work that waits for the answer without a parked turn, e.g. a deployment. */
  waiting: { type: string; ref: string } | null;
  /**
   * The organization it was raised in, which never changes. Set on every request
   * of a project created with the self-running option; null for any other.
   */
  orgId: string | null;
  status: ApprovalStatus;
  resolution: ApprovalResolution | null;
  ruleId: string | null;
  resolvedBy: string | null;
  requestedAt: number;
  expiresAt: number;
  resolvedAt: number | null;
}

export interface ApprovalRule {
  id: string;
  profileId: string;
  userId: string;
  domain: string;
  action: string;
  effect: ApprovalRuleEffect;
  sourceRequestId: string | null;
  createdAt: string;
}

interface RequestRow {
  id: string;
  session_id: string;
  user_id: string | null;
  agent_id: string;
  project_id: string | null;
  profile_id: string | null;
  action: string;
  target: string;
  domain: string | null;
  details: string;
  command_tool?: string | null;
  command_key?: string | null;
  ask_kind?: string | null;
  waiting_type?: string | null;
  waiting_ref?: string | null;
  org_id?: string | null;
  status: ApprovalStatus;
  resolution: ApprovalResolution | null;
  rule_id: string | null;
  resolved_by: string | null;
  requested_at: number;
  expires_at: number;
  resolved_at: number | null;
}

interface RuleRow {
  id: string;
  profile_id: string;
  user_id: string;
  domain: string;
  action: string;
  effect: ApprovalRuleEffect;
  source_request_id: string | null;
  created_at: string;
}

function toRequest(r: RequestRow): ApprovalRequest {
  return {
    id: r.id,
    sessionId: r.session_id,
    userId: r.user_id,
    agentId: r.agent_id,
    projectId: r.project_id,
    profileId: r.profile_id,
    action: r.action,
    target: r.target,
    domain: r.domain,
    details: r.details,
    commandTool: r.command_tool ?? null,
    commandKey: r.command_key ?? null,
    askKind: r.ask_kind ?? null,
    waiting: r.waiting_type ? { type: r.waiting_type, ref: r.waiting_ref ?? '' } : null,
    orgId: r.org_id ?? null,
    status: r.status,
    resolution: r.resolution,
    ruleId: r.rule_id,
    resolvedBy: r.resolved_by,
    requestedAt: r.requested_at,
    expiresAt: r.expires_at,
    resolvedAt: r.resolved_at,
  };
}

function toRule(r: RuleRow): ApprovalRule {
  return {
    id: r.id,
    profileId: r.profile_id,
    userId: r.user_id,
    domain: r.domain,
    action: r.action,
    effect: r.effect,
    sourceRequestId: r.source_request_id,
    createdAt: r.created_at,
  };
}

export interface InsertApprovalRequestInput {
  sessionId: string;
  userId: string | null;
  agentId: string;
  projectId: string | null;
  profileId: string | null;
  action: string;
  target: string;
  domain: string | null;
  details: string;
  requestedAt: number;
  expiresAt: number;
  commandTool?: string | null;
  commandKey?: string | null;
  askKind?: string | null;
  waiting?: { type: string; ref: string } | null;
  orgId?: string | null;
  /** Insert already settled (a matching allow rule). */
  autoAllowedByRuleId?: string;
  /** Insert already settled by an earlier Allow for this session answer, given by `answeredBy`. */
  sessionAllowed?: { answeredBy: string | null };
}

export function insertApprovalRequest(input: InsertApprovalRequestInput): ApprovalRequest {
  const id = uuidv4();
  const auto = input.autoAllowedByRuleId ?? null;
  const settled = auto ? 'auto_allowed' : input.sessionAllowed ? 'session_allowed' : null;
  getOrgsDb()
    .prepare(
      `INSERT INTO approval_requests
         (id, session_id, user_id, agent_id, project_id, profile_id, action, target, domain,
          details, status, resolution, rule_id, requested_at, expires_at, resolved_at,
          command_tool, command_key, resolved_by, ask_kind, waiting_type, waiting_ref, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.sessionId,
      input.userId,
      input.agentId,
      input.projectId,
      input.profileId,
      input.action,
      input.target,
      input.domain,
      input.details,
      settled ? 'allowed' : 'pending',
      settled,
      auto,
      input.requestedAt,
      input.expiresAt,
      settled ? input.requestedAt : null,
      input.commandTool ?? null,
      input.commandKey ?? null,
      auto ? null : (input.sessionAllowed?.answeredBy ?? null),
      input.askKind ?? null,
      input.waiting?.type ?? null,
      input.waiting?.ref ?? null,
      input.orgId ?? null,
    );
  return getApprovalRequest(id)!;
}

export function getApprovalRequest(id: string): ApprovalRequest | null {
  const row = getOrgsDb().prepare(`SELECT * FROM approval_requests WHERE id = ?`).get(id) as
    | RequestRow
    | undefined;
  return row ? toRequest(row) : null;
}

export function listApprovalRequestsForUser(
  userId: string,
  filter: {
    status?: ApprovalStatus;
    sessionId?: string;
    limit?: number;
    /** Also always-ask requests of a project that stores no owner (no sign-in). */
    includeUnownedAsks?: boolean;
    /** Leaves out requests raised in another organization. */
    orgId?: string;
  } = {},
): ApprovalRequest[] {
  const where = [
    filter.includeUnownedAsks
      ? '(user_id = ? OR (user_id IS NULL AND ask_kind IS NOT NULL))'
      : 'user_id = ?',
  ];
  const args: unknown[] = [userId];
  if (filter.status) {
    where.push('status = ?');
    args.push(filter.status);
  }
  if (filter.sessionId) {
    where.push('session_id = ?');
    args.push(filter.sessionId);
  }
  if (filter.orgId) {
    where.push('(org_id IS NULL OR org_id = ?)');
    args.push(filter.orgId);
  }
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const rows = getOrgsDb()
    .prepare(
      `SELECT * FROM approval_requests WHERE ${where.join(' AND ')}
       ORDER BY requested_at DESC LIMIT ${limit}`,
    )
    .all(...args) as RequestRow[];
  return rows.map(toRequest);
}

/**
 * Move a pending request to its final state. Returns null when it was not
 * pending any more, so two answers racing each other settle exactly once.
 */
export function settleApprovalRequest(
  id: string,
  outcome: {
    status: Exclude<ApprovalStatus, 'pending'>;
    resolution: ApprovalResolution;
    resolvedBy?: string | null;
    ruleId?: string | null;
  },
  now: number = Date.now(),
): ApprovalRequest | null {
  const info = getOrgsDb()
    .prepare(
      `UPDATE approval_requests
          SET status = ?, resolution = ?, resolved_by = ?, rule_id = ?, resolved_at = ?
        WHERE id = ? AND status = 'pending'`,
    )
    .run(
      outcome.status,
      outcome.resolution,
      outcome.resolvedBy ?? null,
      outcome.ruleId ?? null,
      now,
      id,
    );
  return info.changes === 1 ? getApprovalRequest(id) : null;
}

/**
 * Pending rows whose turn is gone. Run at startup: a Hub restart kills every
 * parked turn, so nothing could act on their answers. Requests that stored work
 * waits for (`waiting_type`) are kept: that work survives the restart.
 */
export function cancelOrphanedApprovalRequests(now: number = Date.now()): number {
  return getOrgsDb()
    .prepare(
      `UPDATE approval_requests
          SET status = 'cancelled', resolution = 'aborted', resolved_at = ?
        WHERE status = 'pending' AND waiting_type IS NULL`,
    )
    .run(now).changes;
}

/**
 * Keep a pending request whose parked turn is gone, as one that stored work
 * waits for. Its deadline stays. Null when it already settled.
 */
export function setApprovalWaiting(
  id: string,
  waiting: { type: string; ref: string },
): ApprovalRequest | null {
  const info = getOrgsDb()
    .prepare(
      `UPDATE approval_requests SET waiting_type = ?, waiting_ref = ?
        WHERE id = ? AND status = 'pending' AND waiting_type IS NULL`,
    )
    .run(waiting.type, waiting.ref, id);
  return info.changes === 1 ? getApprovalRequest(id) : null;
}

/** The pending request this work already waits for, if any. */
export function findPendingWaiting(key: {
  askKind?: string;
  waiting: { type: string; ref: string };
  action?: string;
  target?: string;
}): ApprovalRequest | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM approval_requests
        WHERE status = 'pending'
          AND waiting_type = @type AND waiting_ref = @ref
          AND (@askKind IS NULL OR ask_kind = @askKind)
          AND (@action IS NULL OR action = @action)
          AND (@target IS NULL OR target = @target)
        ORDER BY requested_at DESC LIMIT 1`,
    )
    .get({
      ...key.waiting,
      askKind: key.askKind ?? null,
      action: key.action ?? null,
      target: key.target ?? null,
    }) as RequestRow | undefined;
  return row ? toRequest(row) : null;
}

/** How the newest request this work waited for ended, or null while there is none that did. */
export function latestWaitingResolution(waiting: {
  type: string;
  ref: string;
}): ApprovalResolution | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT resolution FROM approval_requests
        WHERE waiting_type = @type AND waiting_ref = @ref
        ORDER BY requested_at DESC, rowid DESC LIMIT 1`,
    )
    .get(waiting) as Pick<RequestRow, 'resolution'> | undefined;
  return row?.resolution ?? null;
}

/**
 * Hand a project's open requests from one person to another: those stored work
 * waits for, and those in `alsoIds`. `keep` names ones that stay. Returns them
 * with the settled requests whose work has not heard the answer, whoever was
 * asked: that work still has to run as someone, but its answer is final, so
 * those rows do not change. Call it in a transaction.
 */
export function moveWaitingApprovals(input: {
  orgId: string;
  projectId: string;
  fromUserId: string | null;
  toUserId: string;
  alsoIds: string[];
  keep: (approval: ApprovalRequest) => boolean;
}): ApprovalRequest[] {
  const db = getOrgsDb();
  const rows = db
    .prepare(
      `SELECT * FROM approval_requests
        WHERE project_id = @projectId
          AND ((status = 'pending' AND user_id IS @fromUserId
              AND ((waiting_type IS NOT NULL AND org_id = @orgId)
                OR id IN (SELECT value FROM json_each(@alsoIds))))
            OR (status != 'pending' AND waiting_type IS NOT NULL AND org_id = @orgId
              AND told_at IS NULL AND undelivered IS NULL))`,
    )
    .all({
      orgId: input.orgId,
      projectId: input.projectId,
      fromUserId: input.fromUserId,
      alsoIds: JSON.stringify(input.alsoIds),
    }) as RequestRow[];
  const update = db.prepare('UPDATE approval_requests SET user_id = ? WHERE id = ?');
  return rows
    .map(toRequest)
    .filter((approval) => !input.keep(approval))
    .map((approval) => {
      if (approval.status !== 'pending') return approval;
      update.run(input.toUserId, approval.id);
      return { ...approval, userId: input.toUserId };
    });
}

/** Waiting requests of this organization nobody answered in time. */
export function listExpiredWaiting(orgId: string, now: number): ApprovalRequest[] {
  return (
    getOrgsDb()
      .prepare(
        `SELECT * FROM approval_requests
          WHERE status = 'pending' AND waiting_type IS NOT NULL AND org_id = ? AND expires_at <= ?`,
      )
      .all(orgId, now) as RequestRow[]
  ).map(toRequest);
}

/**
 * Settled requests of this organization whose work has not heard the answer, or
 * whose notice that it never will is still to be sent.
 */
export function listUntoldWaiting(orgId: string): ApprovalRequest[] {
  return (
    getOrgsDb()
      .prepare(
        `SELECT * FROM approval_requests
          WHERE status != 'pending' AND (waiting_type IS NOT NULL OR undelivered IS NOT NULL)
            AND org_id = ? AND told_at IS NULL
          ORDER BY resolved_at`,
      )
      .all(orgId) as RequestRow[]
  ).map(toRequest);
}

export interface ProjectApprovals {
  /** Nobody answered these yet. */
  pending: ApprovalRequest[];
  /** Denied in the period because a day passed without an answer. */
  unanswered: ApprovalRequest[];
  /** Answers the person heard in the period could not be passed on, and how that ended. */
  undelivered: Array<{ approval: ApprovalRequest; how: string }>;
}

/** A self-running project's requests that ended in [from, to), however they did. Oldest first. */
export const listAnsweredApprovals = (
  orgId: string,
  projectId: string,
  from: number,
  to: number,
): ApprovalRequest[] =>
  (
    getOrgsDb()
      .prepare(
        `SELECT * FROM approval_requests
          WHERE org_id = ? AND project_id = ? AND status != 'pending'
            AND resolved_at >= ? AND resolved_at < ? ORDER BY resolved_at, rowid`,
      )
      .all(orgId, projectId, from, to) as RequestRow[]
  ).map(toRequest);

/** A self-running project's requests for its operations report, for [from, to). Oldest first. */
export function readProjectApprovals(
  orgId: string,
  projectId: string,
  from: number,
  to: number,
): ProjectApprovals {
  const rows = (where: string, ...params: unknown[]) =>
    getOrgsDb()
      .prepare(
        `SELECT * FROM approval_requests WHERE org_id = ? AND project_id = ? AND ${where}
          ORDER BY requested_at, rowid`,
      )
      .all(orgId, projectId, ...params) as Array<RequestRow & { undelivered: string | null }>;
  return {
    pending: rows(`status = 'pending'`).map(toRequest),
    unanswered: rows(
      `resolution = 'timeout' AND resolved_at >= ? AND resolved_at < ?`,
      from,
      to,
    ).map(toRequest),
    undelivered: rows('undelivered IS NOT NULL AND told_at >= ? AND told_at < ?', from, to).map(
      (row) => ({ approval: toRequest(row), how: row.undelivered! }),
    ),
  };
}

/** Where telling the work about a settled request stands. */
export interface WaitingDelivery {
  approval: ApprovalRequest;
  failures: number;
  /** How the work was ended because it could not be told; null before that. */
  undelivered: string | null;
  /** A person heard that the work cannot be ended. */
  stuckTold: boolean;
}

/** One of {@link listUntoldWaiting}, read again; null once nothing is left to do about it. */
export function findUntoldWaiting(orgId: string, id: string): WaitingDelivery | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM approval_requests
        WHERE id = ? AND status != 'pending'
          AND (waiting_type IS NOT NULL OR undelivered IS NOT NULL)
          AND org_id = ? AND told_at IS NULL`,
    )
    .get(id, orgId) as
    | (RequestRow & {
        tell_failures: number;
        undelivered: string | null;
        stuck_told_at: number | null;
      })
    | undefined;
  return (
    (row && {
      approval: toRequest(row),
      failures: row.tell_failures,
      undelivered: row.undelivered,
      stuckTold: row.stuck_told_at !== null,
    }) ??
    null
  );
}

/** Count one more failed try, and return how many there were. */
export function recordTellFailure(id: string): number {
  return getOrgsDb()
    .prepare(
      `UPDATE approval_requests SET tell_failures = tell_failures + 1
        WHERE id = ? RETURNING tell_failures`,
    )
    .pluck()
    .get(id) as number;
}

/** The work was ended without hearing the answer. `how` is what a person is told. */
export function markWaitingUndelivered(id: string, how: string): void {
  getOrgsDb().prepare('UPDATE approval_requests SET undelivered = ? WHERE id = ?').run(how, id);
}

export function markStuckTold(id: string, now: number = Date.now()): void {
  getOrgsDb().prepare('UPDATE approval_requests SET stuck_told_at = ? WHERE id = ?').run(now, id);
}

export function markWaitingTold(id: string, now: number = Date.now()): void {
  getOrgsDb().prepare('UPDATE approval_requests SET told_at = ? WHERE id = ?').run(now, id);
}

/** Rule action that matches every action. Only `require` rules may use it. */
export const ANY_APPROVAL_ACTION = '*';

/** `host` is `domain` or one of its subdomains. */
export function hostWithinDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * The rule that decides a (profile, domain, action) request. A `require`
 * rule beats any `allow` rule. `require` rules also cover subdomains and may
 * name `*` for every action; `allow` rules match the domain and action
 * exactly, so a remembered "yes" never spreads further than what was asked.
 */
export function findApprovalRule(key: {
  profileId: string;
  domain: string;
  action: string;
}): ApprovalRule | null {
  const rows = getOrgsDb()
    .prepare(
      `SELECT * FROM approval_rules
        WHERE profile_id = ? AND (action = ? OR action = ?)
        ORDER BY created_at`,
    )
    .all(key.profileId, key.action, ANY_APPROVAL_ACTION) as RuleRow[];
  const require = rows.find(
    (r) => r.effect === 'require' && hostWithinDomain(key.domain, r.domain),
  );
  if (require) return toRule(require);
  const allow = rows.find(
    (r) => r.effect === 'allow' && r.domain === key.domain && r.action === key.action,
  );
  return allow ? toRule(allow) : null;
}

/** Whether any `require` rule on this profile covers `action` (on any domain). */
export function hasRequireApprovalRule(profileId: string, action: string): boolean {
  return !!getOrgsDb()
    .prepare(
      `SELECT 1 FROM approval_rules
        WHERE profile_id = ? AND effect = 'require' AND (action = ? OR action = ?)
        LIMIT 1`,
    )
    .get(profileId, action, ANY_APPROVAL_ACTION);
}

export function saveApprovalRule(input: {
  profileId: string;
  userId: string;
  domain: string;
  action: string;
  effect?: ApprovalRuleEffect;
  sourceRequestId?: string | null;
}): ApprovalRule {
  const effect = input.effect ?? 'allow';
  const db = getOrgsDb();
  db.prepare(
    `INSERT INTO approval_rules (id, profile_id, user_id, domain, action, effect, source_request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(profile_id, domain, action, effect) DO NOTHING`,
  ).run(
    uuidv4(),
    input.profileId,
    input.userId,
    input.domain,
    input.action,
    effect,
    input.sourceRequestId ?? null,
  );
  const row = db
    .prepare(
      `SELECT * FROM approval_rules
        WHERE profile_id = ? AND domain = ? AND action = ? AND effect = ?`,
    )
    .get(input.profileId, input.domain, input.action, effect) as RuleRow;
  return toRule(row);
}

export function listApprovalRulesForUser(userId: string): ApprovalRule[] {
  const rows = getOrgsDb()
    .prepare(`SELECT * FROM approval_rules WHERE user_id = ? ORDER BY domain, action, effect`)
    .all(userId) as RuleRow[];
  return rows.map(toRule);
}

export function deleteApprovalRuleForUser(userId: string, ruleId: string): boolean {
  return (
    getOrgsDb()
      .prepare(`DELETE FROM approval_rules WHERE id = ? AND user_id = ?`)
      .run(ruleId, userId).changes === 1
  );
}

export interface CommandApprovalRule {
  id: string;
  userId: string;
  projectId: string;
  tool: string;
  ruleKey: string;
  sourceRequestId: string | null;
  createdAt: string;
}

interface CommandRuleRow {
  id: string;
  user_id: string;
  project_id: string;
  tool: string;
  rule_key: string;
  source_request_id: string | null;
  created_at: string;
}

function toCommandRule(r: CommandRuleRow): CommandApprovalRule {
  return {
    id: r.id,
    userId: r.user_id,
    projectId: r.project_id,
    tool: r.tool,
    ruleKey: r.rule_key,
    sourceRequestId: r.source_request_id,
    createdAt: r.created_at,
  };
}

/** The Always allow rule covering exactly this (user, project, tool, key). */
export function findCommandApprovalRule(key: {
  userId: string;
  projectId: string;
  tool: string;
  ruleKey: string;
}): CommandApprovalRule | null {
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM command_approval_rules
        WHERE user_id = ? AND project_id = ? AND tool = ? AND rule_key = ?`,
    )
    .get(key.userId, key.projectId, key.tool, key.ruleKey) as CommandRuleRow | undefined;
  return row ? toCommandRule(row) : null;
}

export function saveCommandApprovalRule(input: {
  userId: string;
  projectId: string;
  tool: string;
  ruleKey: string;
  sourceRequestId?: string | null;
}): CommandApprovalRule {
  const db = getOrgsDb();
  db.prepare(
    `INSERT INTO command_approval_rules (id, user_id, project_id, tool, rule_key, source_request_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, project_id, tool, rule_key) DO NOTHING`,
  ).run(
    uuidv4(),
    input.userId,
    input.projectId,
    input.tool,
    input.ruleKey,
    input.sourceRequestId ?? null,
  );
  return findCommandApprovalRule(input)!;
}

export function listCommandApprovalRulesForUser(userId: string): CommandApprovalRule[] {
  const rows = getOrgsDb()
    .prepare(
      `SELECT * FROM command_approval_rules WHERE user_id = ? ORDER BY project_id, tool, rule_key`,
    )
    .all(userId) as CommandRuleRow[];
  return rows.map(toCommandRule);
}

export function deleteCommandApprovalRuleForUser(userId: string, ruleId: string): boolean {
  return (
    getOrgsDb()
      .prepare(`DELETE FROM command_approval_rules WHERE id = ? AND user_id = ?`)
      .run(ruleId, userId).changes === 1
  );
}

/**
 * The newest unspent approval by the owner for exactly this (action, target),
 * still inside its expiry: Allow once, Always allow, Allow for this session, or
 * a request that session answer settled without asking. `requesterSessionId`
 * narrows it to approvals raised from one session. Rows a saved rule allowed,
 * denials, timeouts and cancelled requests never match.
 */
export function findGrantedApproval(
  key: {
    action: string;
    target: string;
    ownerUserId: string;
    requesterSessionId?: string | null;
  },
  now: number = Date.now(),
): ApprovalRequest | null {
  const where = [
    'action = ?',
    'target = ?',
    "status = 'allowed'",
    "resolution IN ('allow_once', 'always_allow', 'allow_session', 'session_allowed')",
    'user_id = ?',
    'resolved_by = ?',
    'expires_at > ?',
    "(consumed_at IS NULL OR resolution = 'always_allow')",
  ];
  const args: unknown[] = [key.action, key.target, key.ownerUserId, key.ownerUserId, now];
  if (key.requesterSessionId) {
    where.push('session_id = ?');
    args.push(key.requesterSessionId);
  }
  const row = getOrgsDb()
    .prepare(
      `SELECT * FROM approval_requests WHERE ${where.join(' AND ')}
       ORDER BY resolved_at DESC LIMIT 1`,
    )
    .get(...args) as RequestRow | undefined;
  return row ? toRequest(row) : null;
}

/**
 * Spend an approval on the action it allowed. It is spent exactly once (false
 * when another request already spent it), except an Always allow answer, which
 * stays usable until it expires. An Allow for this session answer is spent too:
 * later actions need a new request, which settles only while the grant lives.
 */
export function consumeApproval(id: string, now: number = Date.now()): boolean {
  return (
    getOrgsDb()
      .prepare(
        `UPDATE approval_requests SET consumed_at = ?
          WHERE id = ? AND status = 'allowed'
            AND (consumed_at IS NULL OR resolution = 'always_allow')`,
      )
      .run(now, id).changes === 1
  );
}
