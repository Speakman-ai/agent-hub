import { describe, expect, it } from 'vitest';
import {
  keyFromChromeExtensionProtocols,
  chromeExtensionKeyProtocol,
  parseChromeExtensionToHubFrame,
  parseHubToChromeExtensionFrame,
} from './chromeExtensionProtocol.js';

const KEY = `ahub_${'a'.repeat(40)}`;

describe('chrome extension protocol', () => {
  it('carries the personal key in a subprotocol and accepts only personal keys', () => {
    expect(keyFromChromeExtensionProtocols(['x', chromeExtensionKeyProtocol(KEY)])).toBe(KEY);
    expect(keyFromChromeExtensionProtocols(['agenthub.key.not-a-key'])).toBeNull();
    expect(keyFromChromeExtensionProtocols([])).toBeNull();
  });

  it('parses extension frames and refuses malformed ones', () => {
    expect(
      parseChromeExtensionToHubFrame(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          browserId: 'b-1',
          browserName: 'Chrome',
          extensionVersion: '0.1.0',
          sessions: ['s1'],
        }),
      ),
    ).toMatchObject({ ok: true, frame: { type: 'hello', sessions: ['s1'] } });
    expect(
      parseChromeExtensionToHubFrame(
        JSON.stringify({
          type: 'op-result',
          id: 'op-1',
          result: { ok: false, op: 'dom', code: 'no_tab', error: 'none' },
        }),
      ),
    ).toMatchObject({ ok: true });
    for (const bad of [
      'not json',
      JSON.stringify({ type: 'hello', protocolVersion: 1, browserId: '../x' }),
      JSON.stringify({ type: 'op-result', id: 'op-1', result: { ok: true, data: {} } }),
      JSON.stringify({ type: 'op-result', id: 'op-1', result: { ok: false } }),
      JSON.stringify({ type: 'nope' }),
    ]) {
      expect(parseChromeExtensionToHubFrame(bad).ok).toBe(false);
    }
  });

  it('parses Hub frames', () => {
    expect(
      parseHubToChromeExtensionFrame(
        JSON.stringify({
          type: 'op',
          id: 'op-1',
          request: { sessionId: 's1', action: { op: 'tabs' }, expectOrigin: null },
        }),
      ),
    ).toEqual({
      ok: true,
      frame: {
        type: 'op',
        id: 'op-1',
        request: { sessionId: 's1', action: { op: 'tabs' }, expectOrigin: null },
      },
    });
    expect(
      parseHubToChromeExtensionFrame(
        JSON.stringify({ type: 'op', id: 'op-1', request: { sessionId: 's1', action: {} } }),
      ).ok,
    ).toBe(false);
    expect(
      parseHubToChromeExtensionFrame(JSON.stringify({ type: 'session-closed', sessionId: 's1' })),
    ).toMatchObject({ ok: true });
  });
});
