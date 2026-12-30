import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { WsAuthResult } from './auth.js';
import { stampWsPersonSender, wsFrameFromPerson } from './ws-person-sender.js';

const ask = (auth: Partial<WsAuthResult>, headers: Record<string, string> = {}, url = '/') => {
  const ws = {};
  stampWsPersonSender(ws, { ok: true, ...auth }, { headers, url } as unknown as IncomingMessage);
  return wsFrameFromPerson(ws, {});
};

describe('wsFrameFromPerson', () => {
  it('trusts a sign-in token, even behind a proxy that adds its own authorization', () => {
    expect(ask({ viaPersonLogin: true }, { authorization: 'Basic x' })).toBe(true);
  });

  it('counts a presented key as an agent where credentials are not checked', () => {
    expect(ask({ localBypass: true })).toBe(true);
    expect(ask({ localBypass: true }, { 'x-api-key': 'k' })).toBe(false);
    expect(ask({}, {}, '/?apiKey=k')).toBe(false);
    expect(ask({}, { 'x-agent-hub-session-id': 's' })).toBe(false);
  });

  it('does not trust the global key, or a socket nobody stamped', () => {
    expect(ask({ viaApiKey: true })).toBe(false);
    expect(wsFrameFromPerson({}, { gatewaySentByPerson: true })).toBe(false);
  });
});
