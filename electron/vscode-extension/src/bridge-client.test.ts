import { bridgeConfigFromSettings, createBridgeClient } from './bridge-client.js';
import { EDITOR_BRIDGE_SETTINGS } from '../../code-mode-editor-protocol.js';

const settings = (values: Record<string, unknown>) => (key: string) => values[key];

describe('bridgeConfigFromSettings', () => {
  it("reads the port, token and session from the window's workspace settings", () => {
    expect(
      bridgeConfigFromSettings(
        settings({
          [EDITOR_BRIDGE_SETTINGS.port]: '4123',
          [EDITOR_BRIDGE_SETTINGS.token]: 'tok',
          [EDITOR_BRIDGE_SETTINGS.sessionId]: 's1',
        }),
      ),
    ).toEqual({ port: 4123, token: 'tok', sessionId: 's1' });
  });

  it('is null outside Code mode or with a bad port', () => {
    expect(bridgeConfigFromSettings(settings({}))).toBeNull();
    expect(
      bridgeConfigFromSettings(
        settings({
          [EDITOR_BRIDGE_SETTINGS.port]: 'abc',
          [EDITOR_BRIDGE_SETTINGS.token]: 'tok',
          [EDITOR_BRIDGE_SETTINGS.sessionId]: 's1',
        }),
      ),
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
