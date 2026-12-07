import { HubConnection, socketUrlFor, type SocketLike } from '../src/hub-connection.js';
import {
  CHROME_EXTENSION_SUBPROTOCOL,
  chromeExtensionKeyProtocol,
} from '../../shared/utils/chromeExtensionProtocol.js';

class FakeSocket implements SocketLike {
  readyState = 0;
  protocol = '';
  sent: string[] = [];
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop(code = 1006, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const KEY = `ahub_${'k'.repeat(40)}`;

function setup(
  settings: { hubUrl: string; apiKey: string } | null = {
    hubUrl: 'https://hub.test/base',
    apiKey: KEY,
  },
) {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const frames: unknown[] = [];
  const states: string[] = [];
  const conn = new HubConnection({
    createSocket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s;
    },
    loadSettings: async () => (settings ? { ...settings, browserId: 'b-1' } : null),
    browserName: () => 'Chrome 131 on macOS',
    extensionVersion: '0.1.0',
    sessions: () => ['s1'],
    onFrame: (f) => frames.push(f),
    onState: (s) => states.push(s.state),
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimer: () => {},
    setInterval: (fn, ms) => (intervals.push({ fn, ms }), intervals.length),
    clearInterval: () => {},
    random: () => 0.5,
    now: () => 42,
  });
  return { conn, sockets, timers, intervals, frames, states };
}

describe('HubConnection', () => {
  it('builds the socket URL under the Hub path', () => {
    expect(socketUrlFor('https://hub.test/base/')).toBe(
      'wss://hub.test/base/api/chrome-extension/ws',
    );
    expect(socketUrlFor('http://localhost:3051')).toBe(
      'ws://localhost:3051/api/chrome-extension/ws',
    );
    expect(() => socketUrlFor('ftp://x')).toThrow();
  });

  it('authenticates with the key subprotocol, says hello and keeps the worker awake', async () => {
    const h = setup();
    await h.conn.ensure();
    const s = h.sockets[0];
    expect(s.protocols).toEqual([CHROME_EXTENSION_SUBPROTOCOL, chromeExtensionKeyProtocol(KEY)]);
    expect(s.url).not.toContain(KEY);
    s.open();
    expect(JSON.parse(s.sent[0])).toMatchObject({
      type: 'hello',
      browserId: 'b-1',
      sessions: ['s1'],
    });
    s.receive({ type: 'welcome', protocolVersion: 1, userId: 'ana' });
    expect(h.conn.state).toMatchObject({ state: 'connected', userId: 'ana' });
    expect(h.intervals[0].ms).toBe(20_000);
    h.intervals[0].fn();
    expect(JSON.parse(s.sent.at(-1)!)).toEqual({ type: 'ping', at: 42 });
    s.receive({ type: 'session-closed', sessionId: 's1' });
    expect(h.frames).toEqual([{ type: 'session-closed', sessionId: 's1' }]);
  });

  it('reconnects with growing backoff after a drop', async () => {
    const h = setup();
    await h.conn.ensure();
    h.sockets[0].drop();
    expect(h.timers.at(-1)!.ms).toBe(1000);
    h.timers.at(-1)!.fn();
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.sockets[1].drop();
    expect(h.timers.at(-1)!.ms).toBe(2000);
    expect(h.conn.state).toMatchObject({ state: 'offline', retryInMs: 2000 });
  });

  it('stays down after the Hub refuses the key, until settings change', async () => {
    const h = setup();
    await h.conn.ensure();
    const timersBefore = h.timers.length;
    h.sockets[0].drop(4003, 'Key revoked');
    expect(h.timers.length).toBe(timersBefore);
    await h.conn.wake();
    expect(h.sockets).toHaveLength(1);
    await h.conn.restart();
    expect(h.sockets).toHaveLength(2);
  });

  it('is signed out without settings', async () => {
    const h = setup(null);
    await h.conn.ensure();
    expect(h.sockets).toHaveLength(0);
    expect(h.conn.state).toEqual({ state: 'signed_out' });
  });
});
