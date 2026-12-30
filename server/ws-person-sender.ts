/**
 * Whether a chat frame on a WebSocket came from a person. An agent's key
 * resolves to the user it acts for, so owning the session does not tell the two
 * apart, and approving an epic's plan must.
 */
import type { IncomingMessage } from 'node:http';
import type { WsAuthResult } from './auth.js';
import { isAgentUpgrade } from './hub-gateway-browser-ws.js';

/**
 * Field the desktop app's Hub gateway puts on a frame its window sent. Its one
 * socket to the Hub carries the window's and the local agents' frames alike,
 * under the person's key. Removed from what a local client sends.
 */
export const GATEWAY_PERSON_FIELD = 'gatewaySentByPerson';

type PersonStampedWs = { _personSender?: 'yes' | 'if_gateway_says' };

/** Remember, at the handshake, whether this socket is a person's. */
export function stampWsPersonSender(ws: object, auth: WsAuthResult, request: IncomingMessage) {
  const stamped = ws as PersonStampedWs;
  if (auth.viaAgentKey || auth.spawnSessionId || auth.viaApiKey) return;
  if (auth.viaUserApiKey) stamped._personSender = 'if_gateway_says';
  // Where credentials are not checked, a presented key marks an agent.
  else if (auth.viaPersonLogin || !isAgentUpgrade(request)) stamped._personSender = 'yes';
}

export function wsFrameFromPerson(ws: object, msg: Record<string, unknown>): boolean {
  const sender = (ws as PersonStampedWs)._personSender;
  return sender === 'yes' || (sender === 'if_gateway_says' && msg[GATEWAY_PERSON_FIELD] === true);
}
