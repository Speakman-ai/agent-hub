import { publishConnectionState, watchConnection, type RuntimeLike } from '../src/state-feed.js';
import type { HubConnectionState } from '../src/hub-connection.js';

function fakeRuntime(initial: HubConnectionState) {
  const listeners = new Set<(m: unknown) => void>();
  let answer!: (v: unknown) => void;
  const runtime: RuntimeLike = {
    sendMessage: vi.fn(
      (msg: unknown) =>
        new Promise((resolve) => {
          if ((msg as { type: string }).type === 'get-state') answer = resolve;
          else {
            for (const fn of [...listeners]) fn(msg);
            resolve(undefined);
          }
        }),
    ),
    onMessage: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
  };
  return { runtime, reply: () => answer({ connection: initial, tabSession: null }), listeners };
}

describe('connection status feed', () => {
  it('shows a welcome that arrives after the page rendered', async () => {
    const f = fakeRuntime({ state: 'connecting', hubUrl: 'https://hub.test' });
    const seen: string[] = [];
    const feed = watchConnection(f.runtime, (s) => seen.push(s.state));
    f.reply();
    await feed.initial;
    expect(seen).toEqual(['connecting']);
    publishConnectionState(f.runtime, {
      state: 'connected',
      hubUrl: 'https://hub.test',
      userId: 'ana',
    });
    expect(seen).toEqual(['connecting', 'connected']);
    feed.stop();
    publishConnectionState(f.runtime, { state: 'signed_out' });
    expect(seen).toHaveLength(2);
  });

  it('keeps a push that beat the initial reply', async () => {
    const f = fakeRuntime({ state: 'connecting', hubUrl: 'https://hub.test' });
    const seen: string[] = [];
    const feed = watchConnection(f.runtime, (s) => seen.push(s.state));
    publishConnectionState(f.runtime, {
      state: 'connected',
      hubUrl: 'https://hub.test',
      userId: 'ana',
    });
    f.reply();
    await feed.initial;
    expect(seen).toEqual(['connected']);
  });

  it('does not throw when no page is open', () => {
    const runtime = {
      sendMessage: vi.fn(() => Promise.reject(new Error('Receiving end does not exist.'))),
    };
    expect(() => publishConnectionState(runtime, { state: 'signed_out' })).not.toThrow();
  });
});
