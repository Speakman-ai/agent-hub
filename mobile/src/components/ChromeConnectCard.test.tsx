import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const testState = vi.hoisted(() => ({
  api: { getChromeConnect: vi.fn(), cancelChromeConnect: vi.fn() },
}));

vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('../utils/api', () => ({ api: testState.api }));
vi.mock('../utils/config', () => ({ getServerBaseUrl: () => 'https://hub.test' }));

const { default: ChromeConnectCard } = await import('./ChromeConnectCard');
const { chromeConnectEvents } = await import('../utils/chromeConnectEvents');

const request = {
  requestId: 'r1',
  sessionId: 's1',
  reason: 'Read your inbox',
  requestedAt: 1,
  expiresAt: Date.now() + 900_000,
};

async function flush() {
  await TestRenderer.act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

async function render(el: any) {
  let r!: ReactTestRenderer;
  await TestRenderer.act(async () => {
    r = TestRenderer.create(el);
  });
  await flush();
  return r;
}

const allText = (r: ReactTestRenderer) =>
  r.root
    .findAllByType('Text' as any)
    .flatMap((t) => [].concat(t.props.children))
    .filter((c) => typeof c === 'string')
    .join(' ');

const byTestId = (r: ReactTestRenderer, id: string) =>
  r.root.findAll((n) => n.props.testID === id && typeof n.type === 'string');

describe('ChromeConnectCard (mobile)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.api.getChromeConnect.mockResolvedValue({ request, connected: false, hubUrl: null });
    testState.api.cancelChromeConnect.mockResolvedValue({ ok: true });
  });

  it('shows the steps with the Hub address and the waiting status', async () => {
    const r = await render(<ChromeConnectCard sessionId="s1" />);
    const text = allText(r);
    expect(text).toContain('Connect your Chrome');
    expect(text).toContain('Read your inbox');
    expect(text).toContain('Load unpacked');
    expect(text).toContain('https://hub.test');
    expect(text).toContain('Waiting for your Chrome to connect.');
  });

  it('keeps the card through a failed poll and recovers on the next read', async () => {
    vi.useFakeTimers();
    try {
      const r = await render(<ChromeConnectCard sessionId="s1" />);
      expect(byTestId(r, 'chrome-connect-card')).toHaveLength(1);
      testState.api.getChromeConnect.mockRejectedValueOnce(new TypeError('Network request failed'));
      await TestRenderer.act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(byTestId(r, 'chrome-connect-card')).toHaveLength(1);
      await TestRenderer.act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(testState.api.getChromeConnect).toHaveBeenCalledTimes(3);
      expect(byTestId(r, 'chrome-connect-card')).toHaveLength(1);
      testState.api.getChromeConnect.mockRejectedValueOnce(
        Object.assign(new Error('Not found'), { status: 404 }),
      );
      await TestRenderer.act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(byTestId(r, 'chrome-connect-card')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('picks up a request whose event was missed while the socket was down', async () => {
    testState.api.getChromeConnect.mockResolvedValue({
      request: null,
      connected: false,
      hubUrl: null,
    });
    const r = await render(<ChromeConnectCard sessionId="s1" wsConnected={false} />);
    expect(byTestId(r, 'chrome-connect-card')).toHaveLength(0);
    testState.api.getChromeConnect.mockResolvedValue({ request, connected: false, hubUrl: null });
    await TestRenderer.act(async () => {
      r.update(<ChromeConnectCard sessionId="s1" wsConnected />);
    });
    await flush();
    expect(byTestId(r, 'chrome-connect-card')).toHaveLength(1);
  });

  it("a Cancel answered after switching sessions leaves the other session's card", async () => {
    let answer: (v: { ok: true }) => void = () => {};
    testState.api.cancelChromeConnect.mockImplementation(
      () => new Promise((res) => (answer = res as typeof answer)),
    );
    const r = await render(<ChromeConnectCard sessionId="s1" />);
    await TestRenderer.act(async () => {
      byTestId(r, 'chrome-connect-cancel')[0].props.onPress();
    });
    const reqB = { ...request, requestId: 'r2', sessionId: 's2', reason: 'Session B' };
    testState.api.getChromeConnect.mockResolvedValue({
      request: reqB,
      connected: false,
      hubUrl: null,
    });
    await TestRenderer.act(async () => {
      r.update(<ChromeConnectCard sessionId="s2" />);
    });
    await flush();
    expect(allText(r)).toContain('Session B');
    await TestRenderer.act(async () => {
      answer({ ok: true });
    });
    await flush();
    expect(allText(r)).toContain('Session B');
  });

  it('cancels and closes', async () => {
    const r = await render(<ChromeConnectCard sessionId="s1" />);
    await TestRenderer.act(async () => {
      byTestId(r, 'chrome-connect-cancel')[0].props.onPress();
    });
    await flush();
    expect(testState.api.cancelChromeConnect).toHaveBeenCalledWith('s1', 'r1');
    expect(byTestId(r, 'chrome-connect-card')).toHaveLength(0);
  });

  it('closes when the wait resolves, and renders nothing without a session', async () => {
    const r = await render(<ChromeConnectCard sessionId="s1" />);
    await TestRenderer.act(async () => {
      chromeConnectEvents.emit({
        type: 'chrome_connect_resolved',
        sessionId: 's1',
        requestId: 'r1',
        outcome: 'connected',
      });
    });
    expect(byTestId(r, 'chrome-connect-card')).toHaveLength(0);
    const none = await render(<ChromeConnectCard sessionId={null} />);
    expect(byTestId(none, 'chrome-connect-card')).toHaveLength(0);
  });
});
