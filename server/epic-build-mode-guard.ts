import type { Request } from 'express';
import type { AuthenticatedRequest } from './auth.js';
import { isSingleSessionId, readSessionIdHeader } from './kanban-caller-session.js';
import { normalizeSessionMode, sessionModeLabel } from './session-mode.js';

export const EPIC_NEEDS_USER_CONFIRMATION = 'epic_needs_user_confirmation';

export const EPIC_BUILD_MODE_REFUSAL =
  `${sessionModeLabel('chat')} mode sessions do not create epics on their own. Ask the user first with an ` +
  '`agenthub:ask` picker: "Do you want to create an epic for this?" with the options ' +
  '"Yes, create an epic" and "No, proceed with a single session". Only after a Yes, retry ' +
  'this request with "confirmedByUser": true. On a No, keep working in this session with a ' +
  'single card.';

/**
 * The session an agent call comes from. The session bound to the spawn key
 * wins: the header is caller-supplied, so a Chat mode session must not escape
 * this check by naming another session there. The header counts only when
 * the request carries no bound session. The body `sessionId` is ignored:
 * `null` there only opts out of linking.
 */
export function callerAgentSessionId(
  req: Pick<Request, 'get'> & Pick<AuthenticatedRequest, 'authSpawnSessionId'>,
): string | null {
  const spawn = req.authSpawnSessionId?.trim();
  if (spawn) return spawn;
  const header = readSessionIdHeader(req);
  return isSingleSessionId(header) ? header : null;
}

/**
 * Refusal for POST /board/epics, or null to allow. A caller naming a session
 * that does not exist is treated like Chat mode, so an unknown id cannot
 * skip the user's yes.
 */
export function epicCreateRefusal(
  req: Pick<Request, 'get'> & Pick<AuthenticatedRequest, 'authSpawnSessionId'>,
  lookupSession: (id: string) => { session_mode?: string | null } | undefined,
  confirmedByUser: boolean | undefined,
): string | null {
  const sessionId = callerAgentSessionId(req);
  if (!sessionId) return null;
  const session = lookupSession(sessionId) ?? { session_mode: 'chat' };
  return epicBuildModeRefusal(session, confirmedByUser);
}

/** Refusal text when a Chat mode session creates an epic without the user's yes, else null. */
export function epicBuildModeRefusal(
  session: { session_mode?: string | null } | null | undefined,
  confirmedByUser: boolean | undefined,
): string | null {
  if (!session) return null;
  if (normalizeSessionMode(session.session_mode) !== 'chat') return null;
  return confirmedByUser === true ? null : EPIC_BUILD_MODE_REFUSAL;
}
