import type { Request } from 'express';
import type { AuthenticatedRequest } from './auth.js';
import { resolveCardSessionId } from './kanban-caller-session.js';
import { getSessionOwner, resolveOwnerUserId } from './session-ownership.js';

/**
 * The Hub user a request acts as. A human (JWT or per-user `ahub_*` key)
 * resolves directly. The global break-glass API key carries no user, so an
 * agent calling through it acts as the owner of its session, found with
 * `resolveCardSessionId` (body `sessionId`, then `X-Agent-Hub-Session-Id`,
 * then the spawn-creds key). The fallback only runs when the request has no
 * user of its own, so a signed-in user can never act as another session's
 * owner by sending the header.
 *
 * Kept out of kanban-caller-session.ts so auth.ts, which imports that module,
 * does not load the database through session-ownership.ts.
 */
export function resolveActingUserId(
  req: Request,
  bodySessionId: string | null | undefined,
): string | null {
  const direct = resolveOwnerUserId(req as AuthenticatedRequest);
  if (direct) return direct;
  const sessionId = resolveCardSessionId(req, bodySessionId);
  return sessionId ? getSessionOwner(sessionId) : null;
}
