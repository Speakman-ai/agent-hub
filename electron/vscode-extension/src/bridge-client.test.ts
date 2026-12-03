import { bridgeConfigFromEnv, createBridgeClient } from './bridge-client.js';
import { EDITOR_BRIDGE_ENV } from '../../code-mode-editor-protocol.js';

describe('bridgeConfigFromEnv', () => {
  it('reads the port, token and session that Code mode sets', () => {
    expect(
      bridgeConfigFromEnv({
        [EDITOR_BRIDGE_ENV.port]: '4123',
        [EDITOR_BRIDGE_ENV.token]: 'tok',
        [EDITOR_BRIDGE_ENV.sessionId]: 's1',
      }),
    ).toEqual({ port: 4123, token: 'tok', sessionId: 's1' });
  });

  it('is null outside Code mode or with a bad port', () => {
    expect(bridgeConfigFromEnv({})).toBeNull();
    expect(
      bridgeConfigFromEnv({
        [EDITOR_BRIDGE_ENV.port]: 'abc',
        [EDITOR_BRIDGE_ENV.token]: 'tok',
        [EDITOR_BRIDGE_ENV.sessionId]: 's1',
      }),
    ).toBeNull();
  });
});

describe('createBridgeClient', () => {
  it('reports an unreachable bridge instead of throwing', async () => {
    // Port 1 on loopback refuses connections.
    const send = createBridgeClient({ port: 1, token: 't', sessionId: 's' }, 1_000);
    expect(await send({ type: 'context' })).toMatchObject({ ok: false, error: 'unavailable' });
  });
});
