import { describe, it, expect, vi, beforeEach } from 'vitest';

const generation = vi.hoisted(() => ({ n: 0 }));
vi.mock('./github-connections-store.js', () => ({
  connectionGeneration: () => generation.n,
}));
import {
  _resetPendingFlowsForTest,
  cancelPendingFlow,
  isFlowCurrent,
  registerPendingFlow,
  reserveDeviceAttempt,
  getPendingFlow,
  noteSlowDown,
  pollDeviceToken,
  readGhCliToken,
  requestDeviceCode,
} from './github-device-flow.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const grant = {
  deviceCode: 'dev-1',
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  expiresInSec: 900,
  intervalSec: 5,
};

describe('requestDeviceCode', () => {
  it('sends only the client ID and scopes, never a secret', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        device_code: 'dev-1',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      }),
    );
    const out = await requestDeviceCode({ clientId: 'Ov23li', fetchImpl });
    expect(out).toEqual(grant);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://github.com/login/device/code');
    const body = new URLSearchParams(init.body);
    expect(body.get('client_id')).toBe('Ov23li');
    expect(body.get('scope')).toBe('repo read:org workflow');
    expect(body.has('client_secret')).toBe(false);
  });

  it('explains a disabled device flow', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ error: 'device_flow_disabled' }));
    await expect(requestDeviceCode({ clientId: 'x', fetchImpl })).rejects.toThrow(
      /Device flow is not enabled/,
    );
  });
});

describe('pollDeviceToken', () => {
  it.each([
    [{ error: 'authorization_pending' }, { kind: 'pending' }],
    [
      { error: 'slow_down', interval: 10 },
      { kind: 'slow_down', intervalSec: 10 },
    ],
    [{ error: 'expired_token' }, { kind: 'expired' }],
    [{ error: 'access_denied' }, { kind: 'denied' }],
  ])('maps %j', async (body, expected) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(body));
    expect(await pollDeviceToken({ clientId: 'x', deviceCode: 'd', fetchImpl })).toEqual(expected);
  });

  it('returns the token and posts the device grant type', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse({ access_token: 'gho_x', token_type: 'bearer', scope: '' }));
    const out = await pollDeviceToken({ clientId: 'x', deviceCode: 'd', fetchImpl });
    expect(out).toMatchObject({ kind: 'token', token: { access_token: 'gho_x' } });
    const body = new URLSearchParams(fetchImpl.mock.calls[0][1].body);
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
  });

  it('throws on an unknown error code', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ error: 'unsupported_grant_type' }));
    await expect(pollDeviceToken({ clientId: 'x', deviceCode: 'd', fetchImpl })).rejects.toThrow(
      /unsupported_grant_type/,
    );
  });
});

function newFlow(userId: string) {
  const flow = registerPendingFlow(
    { attempt: reserveDeviceAttempt(userId), clientId: 'x', grant },
    0,
  );
  if (!flow) throw new Error('attempt went stale');
  return flow;
}

describe('pending flows', () => {
  beforeEach(() => {
    _resetPendingFlowsForTest();
    generation.n = 0;
  });

  it('is only visible to the user who started it', () => {
    const flow = newFlow('alice');
    expect(getPendingFlow(flow.id, 'alice', 1)).toBe(flow);
    expect(getPendingFlow(flow.id, 'mallory', 1)).toBeNull();
  });

  it('expires with the device code', () => {
    const flow = newFlow('alice');
    expect(getPendingFlow(flow.id, 'alice', 900_000)).toBeNull();
  });

  it('is current until cancelled, replaced, or the connection changes', () => {
    const a = newFlow('alice');
    expect(isFlowCurrent(a, 1)).toBe(true);
    cancelPendingFlow(a.id, 'mallory');
    expect(isFlowCurrent(a, 1)).toBe(true);
    cancelPendingFlow(a.id, 'alice');
    expect(isFlowCurrent(a, 1)).toBe(false);

    const b = newFlow('alice');
    const c = newFlow('alice');
    expect(isFlowCurrent(b, 1)).toBe(false);
    expect(isFlowCurrent(c, 1)).toBe(true);
    generation.n += 1; // any connection write or disconnect
    expect(isFlowCurrent(c, 1)).toBe(false);
  });

  it('refuses to register an attempt that went stale while GitHub answered', () => {
    const slow = reserveDeviceAttempt('alice');
    const fast = reserveDeviceAttempt('alice');
    const b = registerPendingFlow({ attempt: fast, clientId: 'x', grant }, 0);
    expect(b).not.toBeNull();
    expect(registerPendingFlow({ attempt: slow, clientId: 'x', grant }, 0)).toBeNull();
    expect(isFlowCurrent(b!, 1)).toBe(true);

    const c = reserveDeviceAttempt('alice');
    generation.n += 1; // connect or disconnect during the start request
    expect(registerPendingFlow({ attempt: c, clientId: 'x', grant }, 0)).toBeNull();
  });

  it('backs off by 5 seconds on slow_down without an interval', () => {
    const flow = newFlow('alice');
    noteSlowDown(flow, null);
    expect(flow.intervalSec).toBe(10);
    noteSlowDown(flow, 20);
    expect(flow.intervalSec).toBe(20);
  });
});

describe('readGhCliToken', () => {
  it('returns the trimmed token from gh auth token', async () => {
    const exec = vi.fn((_f, _a, _o, cb) => cb(null, 'gho_abc\n'));
    expect(await readGhCliToken(exec)).toBe('gho_abc');
    expect(exec.mock.calls[0][0]).toBe('gh');
    expect(exec.mock.calls[0][1]).toEqual(['auth', 'token', '--hostname', 'github.com']);
  });

  it('returns null when gh fails or is missing', async () => {
    const fail = vi.fn((_f, _a, _o, cb) => cb(new Error('ENOENT'), ''));
    expect(await readGhCliToken(fail)).toBeNull();
  });
});
