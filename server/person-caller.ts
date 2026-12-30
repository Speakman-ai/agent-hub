/**
 * Whether a request was made by a person or for an agent. Kept apart from the
 * routes that ask, which import each other.
 */
import type { Request } from 'express';
import { isAgentCredentialRequest, type AuthenticatedRequest } from './auth.js';
import { AGENT_HUB_SESSION_ID_HEADER } from './kanban-caller-session.js';

/**
 * Set by the desktop app's Hub gateway: whether the call it passes on came from
 * the person's window or from an agent. Both carry the person's own API key.
 */
export const GATEWAY_CALLER_HEADER = 'x-agent-hub-gateway-caller';

/**
 * Agent credentials (`isAgentCredentialRequest`: every minted agent key,
 * recovery keys included, the global API key, a key on the local bypass) or
 * the wrapper's session header. An agent must never answer its own approval:
 * the answer is stored as the owner's and server gates trust it.
 */
export function isAgentCaller(req: Request): boolean {
  return isAgentCredentialRequest(req) || Boolean(req.get(AGENT_HUB_SESSION_ID_HEADER));
}

/**
 * Whether a person sent this start. A call with a person's API key counts only
 * when the gateway says so: a desktop app too old to say may be passing on an
 * agent's call.
 */
export function isPersonStart(req: Request): boolean {
  if (isAgentCaller(req)) return false;
  const caller = req.get(GATEWAY_CALLER_HEADER);
  return (req as AuthenticatedRequest).authViaUserApiKey ? caller === 'person' : caller !== 'agent';
}
