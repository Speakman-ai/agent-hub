import { ChromeExtensionRegistry, type ChromeTransport } from './registry.js';
import {
  CHROME_EXTENSION_CLOSE,
  CHROME_NOT_CONNECTED_ERROR,
  type HubToChromeExtensionFrame,
} from '../../shared/utils/chromeExtensionProtocol.js';
import type { DevtoolsResult } from '../../shared/utils/devtoolsTool.js';

function fakeTransport() {
  const sent: HubToChromeExtensionFrame[] = [];
  const closed: Array<{ code: number; reason: string }> = [];
  let open = true;
  const transport: ChromeTransport = {
    send: (f) => {
      if (!open) return false;
      sent.push(f);
      return true;
    },
    close: (code, reason) => {
      open = false;
      closed.push({ code, reason });
    },
  };
  return { transport, sent, closed, drop: () => (open = false) };
}

const TABS_OK: DevtoolsResult = { ok: true, tab: null, data: { op: 'tabs', tabs: [] } };
const info = (browserId = 'b1') => ({
  browserId,
  browserName: 'Chrome',
  extensionVersion: '0.1.0',
});

describe('ChromeExtensionRegistry', () => {
  it('answers not connected when the owner has no browser', async () => {
    const reg = new ChromeExtensionRegistry();
    const r = await reg.drive('ana', 's1', { op: 'tabs' });
    expect(r).toMatchObject({ ok: false, code: 'no_window', error: CHROME_NOT_CONNECTED_ERROR });
    expect(await reg.drive(null, 's1', { op: 'tabs' })).toMatchObject({ code: 'no_window' });
  });

  it("relays an op to the owner's browser and resolves with its result", async () => {
    const reg = new ChromeExtensionRegistry();
    const t = fakeTransport();
    const h = reg.register('ana', info(), t.transport);
    const p = reg.drive('ana', 's1', { op: 'tabs' }, { expectOrigin: 'https://a.test' });
    const op = t.sent[0];
    expect(op).toMatchObject({
      type: 'op',
      request: { sessionId: 's1', action: { op: 'tabs' }, expectOrigin: 'https://a.test' },
    });
    h.handleFrame({ type: 'op-result', id: (op as { id: string }).id, result: TABS_OK });
    expect(await p).toEqual(TABS_OK);
  });

  it("never sends another user's session op to this browser", async () => {
    const reg = new ChromeExtensionRegistry();
    const t = fakeTransport();
    reg.register('ana', info(), t.transport);
    const r = await reg.drive('bob', 'bobs-session', { op: 'screenshot' } as never);
    expect(r).toMatchObject({ ok: false, code: 'no_window' });
    expect(t.sent).toHaveLength(0);
    expect(reg.isConnected('bob')).toBe(false);
  });

  it('resolves pending ops as not connected when the browser drops mid-op', async () => {
    const reg = new ChromeExtensionRegistry();
    const t = fakeTransport();
    const h = reg.register('ana', info(), t.transport);
    const p = reg.drive('ana', 's1', { op: 'tabs' });
    h.unregister();
    expect(await p).toMatchObject({ ok: false, code: 'no_window' });
    expect(reg.isConnected('ana')).toBe(false);
    expect(await reg.drive('ana', 's1', { op: 'tabs' })).toMatchObject({ code: 'no_window' });
  });

  it('times out an op the browser never answers', async () => {
    vi.useFakeTimers();
    try {
      const reg = new ChromeExtensionRegistry({ opTimeoutMs: 1000 });
      reg.register('ana', info(), fakeTransport().transport);
      const p = reg.drive('ana', 's1', { op: 'tabs' });
      vi.advanceTimersByTime(1001);
      expect(await p).toMatchObject({ ok: false, code: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces the socket of a reconnecting browser and drops frames from the old one', async () => {
    const reg = new ChromeExtensionRegistry();
    const a = fakeTransport();
    const b = fakeTransport();
    const oldHandle = reg.register('ana', info('b1'), a.transport);
    const pending = reg.drive('ana', 's1', { op: 'tabs' });
    const newHandle = reg.register('ana', info('b1'), b.transport);
    expect(a.closed[0]?.code).toBe(CHROME_EXTENSION_CLOSE.replaced);
    expect(await pending).toMatchObject({ code: 'no_window' });
    oldHandle.unregister();
    expect(reg.isConnected('ana')).toBe(true);
    const p = reg.drive('ana', 's1', { op: 'tabs' });
    const id = (b.sent[0] as { id: string }).id;
    oldHandle.handleFrame({ type: 'op-result', id, result: { ...TABS_OK, tab: null } });
    newHandle.handleFrame({ type: 'op-result', id, result: TABS_OK });
    expect(await p).toEqual(TABS_OK);
  });

  it("closes a session's group only in its owner's browsers", () => {
    const reg = new ChromeExtensionRegistry();
    const ana = fakeTransport();
    const bob = fakeTransport();
    reg.register('ana', info(), ana.transport);
    reg.register('bob', info(), bob.transport);
    reg.closeSession('ana', 's1');
    expect(ana.sent).toEqual([{ type: 'session-closed', sessionId: 's1' }]);
    expect(bob.sent).toEqual([]);
  });

  it('answers a ping and emits list-sessions for the connection user', () => {
    const reg = new ChromeExtensionRegistry();
    const t = fakeTransport();
    const h = reg.register('ana', info(), t.transport);
    const seen: string[] = [];
    reg.on('list-sessions', ({ userId, requestId, reply }) => {
      seen.push(userId);
      reply({ type: 'sessions', requestId, sessions: [] });
    });
    h.handleFrame({ type: 'ping', at: 5 });
    h.handleFrame({ type: 'list-sessions', requestId: 'r1' });
    expect(seen).toEqual(['ana']);
    expect(t.sent).toEqual([
      { type: 'pong', at: 5 },
      { type: 'sessions', requestId: 'r1', sessions: [] },
    ]);
  });
});
