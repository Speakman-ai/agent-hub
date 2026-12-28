/**
 * Server-side gate on an agent raising a session to Push or Auto Merge.
 *
 * Both levels ship code without anyone pressing a button: setting one pushes a
 * run already parked at ready to push, and Finalize started at one pushes (and
 * merges) when its checks pass. The session owner's agent keys (a per-session
 * spawn key, the Server Agent's key) pass the ownership gate like the owner's
 * login does, so without this gate an agent could ship on its own judgment.
 *
 * An agent caller must first get the owner's answer through the approval ReAct
 * action (`approval-requests.ts`) with the exact action name and the session id
 * as target. The gate accepts only an allowing answer given by the session
 * owner, not expired, raised from the calling agent's own session, for this
 * action on this session. Allow once is spent by the action it allowed. After
 * Allow for this session the agent still requests each action, and each request
 * (settled without asking) is spent the same way. Who counts as an agent is `isAgentCredentialRequest` (every
 * minted agent key, the global API key, any key on the local bypass); person
 * logins, personal keys and the desktop window are not gated.
 *
 * The approval is only as good as its answer: `routes/approvals.ts` refuses an
 * answer from the same set of agent credentials, so an agent cannot grant
 * itself one.
 */
import type { Request } from 'express';
import { isAgentCredentialRequest, type AuthenticatedRequest } from './auth.js';
import { consumeApproval, findGrantedApproval } from './approvals-store.js';
import { getSessionOwner } from './session-ownership.js';
import { AGENT_HUB_SESSION_ID_HEADER } from './kanban-caller-session.js';
import { finalizeAutomationLabel, parseFinalizeAutomation } from './finalize/automation.js';

export type GatedLevel = 'push' | 'merge';
export type LevelApprovalKind = 'set_level' | 'finalize';

export const SESSION_LEVEL_APPROVAL_ACTIONS = {
  set_level: { push: 'set_level_push', merge: 'set_level_merge' },
  finalize: { push: 'finalize_push', merge: 'finalize_merge' },
} as const satisfies Record<LevelApprovalKind, Record<GatedLevel, string>>;

export const LEVEL_APPROVAL_REQUIRED_ERROR = 'approval_required';

/** The level when it ships without a person (`push` / `merge`), else null. */
export function gatedLevel(raw: unknown): GatedLevel | null {
  if (typeof raw !== 'string') return null;
  const level = parseFinalizeAutomation(raw);
  return level === 'push' || level === 'merge' ? level : null;
}

export function levelApprovalAction(kind: LevelApprovalKind, level: GatedLevel): string {
  return SESSION_LEVEL_APPROVAL_ACTIONS[kind][level];
}

export interface LevelApprovalRefusal {
  status: 403;
  body: { error: string; message: string; action: string; target: string };
}

export type LevelApprovalCheck =
  | { ok: true; spend: () => boolean }
  | { ok: false; refusal: LevelApprovalRefusal };

const pass: LevelApprovalCheck = { ok: true, spend: () => true };

function refusal(kind: LevelApprovalKind, level: GatedLevel, sessionId: string, why: string) {
  const action = levelApprovalAction(kind, level);
  const what =
    kind === 'set_level'
      ? `Setting this session to ${finalizeAutomationLabel(level)} (\`${level}\`)`
      : `Starting Finalize on this session at ${finalizeAutomationLabel(level)} (\`${level}\`)`;
  return {
    ok: false as const,
    refusal: {
      status: 403 as const,
      body: {
        error: LEVEL_APPROVAL_REQUIRED_ERROR,
        message:
          `${what} pushes code without anyone pressing a button, so an agent needs the session owner's approval first. ${why} ` +
          `Ask with {"tool":"approval","op":"request","action":"${action}","target":"${sessionId}"} and retry only after they answer Allow.`,
        action,
        target: sessionId,
      },
    },
  };
}

/**
 * The session the calling agent runs in, which must be where the approval was
 * raised: the spawn key's own session, or for the global key the session
 * header its wrappers send (`ah-api.sh`). Null leaves it unbound; the approval
 * must still be the owner's, for this action on this session.
 */
function requesterSessionId(req: Request): string | null {
  const spawn = (req as AuthenticatedRequest).authSpawnSessionId;
  if (spawn) return spawn;
  const header = req.get(AGENT_HUB_SESSION_ID_HEADER)?.trim();
  return header || null;
}

/**
 * Whether this caller may take the session to `level` by `kind`. Callers that
 * hold no agent credential, and levels that do not ship, always pass. Call `spend`
 * right before the write so an Allow once covers exactly one action.
 */
export function checkLevelApproval(
  req: Request,
  args: { kind: LevelApprovalKind; level: unknown; sessionId: string; now?: number },
): LevelApprovalCheck {
  const level = gatedLevel(args.level);
  if (!level || !isAgentCredentialRequest(req)) return pass;
  const now = args.now ?? Date.now();
  const owner = getSessionOwner(args.sessionId);
  if (!owner) {
    return refusal(args.kind, level, args.sessionId, 'This session has no owner to approve it.');
  }
  const approval = findGrantedApproval(
    {
      action: levelApprovalAction(args.kind, level),
      target: args.sessionId,
      ownerUserId: owner,
      requesterSessionId: requesterSessionId(req),
    },
    now,
  );
  if (!approval) {
    return refusal(
      args.kind,
      level,
      args.sessionId,
      'No matching approval is on record (it must be allowed by the owner, unexpired and unused).',
    );
  }
  return { ok: true, spend: () => consumeApproval(approval.id, now) };
}

/** `checkLevelApproval` plus spending it; the refusal to send, or null to go ahead. */
export function takeLevelApproval(
  req: Request,
  args: { kind: LevelApprovalKind; level: unknown; sessionId: string; now?: number },
): LevelApprovalRefusal | null {
  const check = checkLevelApproval(req, args);
  if (!check.ok) return check.refusal;
  if (!check.spend()) {
    const level = gatedLevel(args.level)!;
    return refusal(
      args.kind,
      level,
      args.sessionId,
      'That approval was already used by another request.',
    ).refusal;
  }
  return null;
}
