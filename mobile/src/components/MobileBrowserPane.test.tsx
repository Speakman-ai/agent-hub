import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Image: 'Image',
  Pressable: 'Pressable',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));

vi.mock('lucide-react-native', () => ({
  Circle: 'Circle',
  Globe: 'Globe',
  KeyRound: 'KeyRound',
  RotateCw: 'RotateCw',
  Square: 'Square',
  Wand2: 'Wand2',
  X: 'X',
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
vi.mock('../utils/config', () => ({
  getBrowserWsUrl: (id: string) => `wss://hub.test/api/sessions/${id}/browser/ws`,
  serverAssetSource: (uri: string) => ({ uri }),
  getServerBaseUrl: () => 'https://hub.test',
}));

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  closed = 0;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed += 1;
    this.readyState = 3;
    this.onclose?.({});
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: any) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: MobileBrowserPane } = await import('./MobileBrowserPane');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function mount() {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<MobileBrowserPane sessionId="s1" onClose={() => {}} />);
  });
  const socket = FakeSocket.instances[0];
  act(() => socket.open());
  return { renderer, socket };
}

describe('MobileBrowserPane', () => {
  it('attaches over the session browser channel and shows the waiting state', async () => {
    const { renderer, socket } = await mount();
    expect(socket.url).toBe('wss://hub.test/api/sessions/s1/browser/ws');
    expect(socket.sent[0]).toMatchObject({ type: 'attach' });
    act(() => socket.receive({ type: 'state', status: 'waiting', url: null, viewport: null }));
    const status = renderer.root.findByProps({ testID: 'mobile-browser-status' });
    expect(String(status.props.children)).toMatch(/Waiting for the agent/);
  });

  it('renders frames as a tappable image and forwards typed text', async () => {
    const { renderer, socket } = await mount();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'https://example.com/',
        viewport: { width: 1280, height: 720 },
      }),
    );
    const viewportView = renderer.root
      .findAllByType('View' as any)
      .find((n) => typeof n.props.onLayout === 'function')!;
    act(() =>
      viewportView.props.onLayout({ nativeEvent: { layout: { width: 320, height: 300 } } }),
    );
    act(() =>
      socket.receive({
        type: 'frame',
        data: 'QUJD',
        width: 640,
        height: 360,
        viewportWidth: 1280,
        viewportHeight: 720,
        url: 'https://example.com/',
      }),
    );
    const frame = renderer.root.findByProps({ testID: 'mobile-browser-frame' });
    act(() => frame.props.onPress({ nativeEvent: { locationX: 160, locationY: 90 } }));
    expect(socket.sent.at(-1)).toEqual({
      type: 'input',
      input: { kind: 'mouse', type: 'click', x: 640, y: 360 },
    });

    const typeInput = renderer.root.findByProps({ testID: 'mobile-browser-type' });
    act(() => typeInput.props.onChangeText('hello'));
    act(() => typeInput.props.onSubmitEditing());
    expect(socket.sent.at(-1)).toEqual({ type: 'input', input: { kind: 'text', text: 'hello' } });
  });

  it('drops the browser frame when the pane switches surface, before the next frame', async () => {
    const { renderer, socket } = await mount();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'https://example.com/',
        viewport: { width: 1280, height: 720 },
        surface: 'web',
      }),
    );
    const viewportView = renderer.root
      .findAllByType('View' as any)
      .find((n) => typeof n.props.onLayout === 'function')!;
    act(() =>
      viewportView.props.onLayout({ nativeEvent: { layout: { width: 320, height: 300 } } }),
    );
    act(() =>
      socket.receive({
        type: 'frame',
        data: 'SlBFRw==',
        width: 640,
        height: 360,
        viewportWidth: 1280,
        viewportHeight: 720,
        url: 'https://example.com/',
      }),
    );
    expect(renderer.root.findAllByProps({ testID: 'mobile-browser-frame' })).toHaveLength(1);

    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: null,
        viewport: { width: 1280, height: 800 },
        surface: 'preview',
      }),
    );
    const badge = renderer.root.findByProps({ testID: 'mobile-browser-surface' });
    expect(badge.props.children).toBe('preview');
    expect(renderer.root.findAllByProps({ testID: 'mobile-browser-frame' })).toHaveLength(0);
    const images = renderer.root.findAllByType('Image' as any);
    expect(images.some((i) => String(i.props.source?.uri).includes('SlBFRw=='))).toBe(false);
  });

  it('offers Use my Chrome instead on the sign-in card by connection state', async () => {
    const { renderer, socket } = await mount();
    const open = (chromeConnected: boolean) =>
      act(() =>
        socket.receive({
          type: 'login_request',
          request: { requestId: 'req-1', domain: 'github.com', reason: '', chromeConnected },
        }),
      );
    open(false);
    const off = renderer.root.findByProps({ testID: 'mobile-browser-login-use-chrome' });
    expect(off.props.disabled).toBe(true);
    expect(
      renderer.root.findAllByProps({ testID: 'mobile-browser-login-use-chrome-hint' }),
    ).toHaveLength(1);

    open(true);
    const on = renderer.root.findByProps({ testID: 'mobile-browser-login-use-chrome' });
    expect(on.props.disabled).toBe(false);
    expect(
      renderer.root.findAllByProps({ testID: 'mobile-browser-login-use-chrome-hint' }),
    ).toHaveLength(0);
    act(() => on.props.onPress());
    expect(socket.sent.at(-1)).toEqual({ type: 'login_use_chrome', requestId: 'req-1' });
  });

  it('records a demo from the header and reports the saved artifact', async () => {
    const { renderer, socket } = await mount();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'https://example.com/',
        viewport: null,
        surface: 'web',
      }),
    );
    act(() => renderer.root.findByProps({ testID: 'mobile-browser-record' }).props.onPress());
    expect(socket.sent.at(-1)).toEqual({ type: 'record_start' });
    const now = Date.now();
    act(() =>
      socket.receive({
        type: 'recording',
        state: { active: true, startedAt: now, endsAt: now + 600_000, steps: 0 },
      }),
    );
    const remaining = renderer.root.findByProps({ testID: 'mobile-browser-record-remaining' });
    expect([remaining.props.children].flat().join('')).toMatch(/^Stop (10:00|9:59)$/);
    act(() => renderer.root.findByProps({ testID: 'mobile-browser-record-stop' }).props.onPress());
    expect(socket.sent.at(-1)).toEqual({ type: 'record_stop' });
    act(() => {
      socket.receive({ type: 'recording', state: { active: false } });
      socket.receive({
        type: 'recording_saved',
        artifact: { id: 'a' },
        steps: 3,
        stopReason: 'stopped',
      });
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Recording saved to Artifacts (3 steps).');
    expect(renderer.root.findAllByProps({ testID: 'mobile-browser-record-stop' })).toHaveLength(0);
  });

  describe('switching chats', () => {
    const liveState = {
      type: 'state',
      status: 'live',
      url: null,
      viewport: { width: 1280, height: 800 },
      surface: 'preview',
    };
    const pngFrame = (data: string) => ({
      type: 'frame',
      data,
      mime: 'image/png',
      width: 1280,
      height: 800,
      viewportWidth: 1280,
      viewportHeight: 800,
      url: null,
    });
    const has = (renderer: ReactTestRenderer, testID: string) =>
      renderer.root.findAllByProps({ testID }).length > 0;

    it('never shows the previous browser after switching chats', () => {
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(<MobileBrowserPane sessionId="desk-a" />);
      });
      const first = FakeSocket.instances[0];
      act(() => first.open());
      const viewportView = renderer.root
        .findAllByType('View' as any)
        .find((n) => typeof n.props.onLayout === 'function')!;
      act(() =>
        viewportView.props.onLayout({ nativeEvent: { layout: { width: 320, height: 300 } } }),
      );
      act(() => {
        first.receive(liveState);
        first.receive(pngFrame('T1JHLUE='));
      });
      expect(has(renderer, 'mobile-browser-frame')).toBe(true);

      act(() => renderer.update(<MobileBrowserPane sessionId="desk-b" />));
      expect(first.closed).toBeGreaterThan(0);
      const second = FakeSocket.instances[1];
      expect(second.url).toBe('wss://hub.test/api/sessions/desk-b/browser/ws');
      expect(has(renderer, 'mobile-browser-frame')).toBe(false);
      act(() => first.receive(pngFrame('T1JHLUE=')));
      expect(has(renderer, 'mobile-browser-frame')).toBe(false);
    });

    it('reattaches to the same session when the chat is reopened', () => {
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(<MobileBrowserPane sessionId="desk-a" />);
      });
      act(() => renderer.unmount());
      act(() => {
        renderer = TestRenderer.create(<MobileBrowserPane sessionId="desk-a" />);
      });
      const [a, b] = FakeSocket.instances;
      expect(b.url).toBe(a.url);
      act(() => b.open());
      expect(b.sent[0]).toMatchObject({ type: 'attach' });
    });
  });
});

it('shows the native dialog until it is answered', async () => {
  const { renderer, socket } = await mount();
  const state = { type: 'state', status: 'live', surface: 'preview' };
  act(() =>
    socket.receive({ ...state, dialog: { type: 'confirm', message: 'Run the guarded action?' } }),
  );
  expect(
    JSON.stringify(
      renderer.root.findByProps({ testID: 'mobile-browser-dialog' }).props.children.props.children,
    ),
  ).toContain('Page has a confirm dialog open: Run the guarded action?');
  act(() => socket.receive({ ...state, dialog: null }));
  expect(renderer.root.findAllByProps({ testID: 'mobile-browser-dialog' })).toHaveLength(0);
});
