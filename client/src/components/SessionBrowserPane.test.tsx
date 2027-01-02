import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionBrowserPane from './SessionBrowserPane';

vi.mock('../utils/connection', () => ({
  getBrowserWsUrl: (sessionId: string) => `wss://hub.test/api/sessions/${sessionId}/browser/ws`,
  getServerBase: () => 'https://hub.test',
}));

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readyState = 0;
  sent: any[] = [];
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  closed = 0;

  constructor(url: string) {
    this.url = url;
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

const factory = (url: string) => new FakeSocket(url) as unknown as WebSocket;

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', Object.assign(FakeSocket, { OPEN: 1, CLOSED: 3 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mountAndOpen() {
  const utils = render(<SessionBrowserPane sessionId="s1" webSocketFactory={factory} />);
  const socket = FakeSocket.instances[0];
  act(() => socket.open());
  return { ...utils, socket };
}

describe('SessionBrowserPane', () => {
  it('connects to the session browser channel, attaches, and shows the waiting placeholder', () => {
    const { socket } = mountAndOpen();
    expect(socket.url).toBe('wss://hub.test/api/sessions/s1/browser/ws');
    expect(socket.sent[0]).toMatchObject({ type: 'attach' });

    act(() => socket.receive({ type: 'state', status: 'waiting', url: null, viewport: null }));
    expect(screen.getByTestId('session-browser-status').textContent).toMatch(
      /Waiting for the agent/,
    );
    expect(screen.getByText(/goes live the moment the agent runs/)).toBeInTheDocument();
    expect(screen.queryByTestId('session-browser-surface')).toBeNull();
    expect(screen.queryByTestId('session-browser-frame')).toBeNull();
  });

  it('renders live frames, mirrors the URL bar, and is labelled as the public-web surface', () => {
    const { socket } = mountAndOpen();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'https://example.com/',
        viewport: { width: 1280, height: 720 },
        surface: 'web',
      }),
    );
    act(() =>
      socket.receive({
        type: 'frame',
        data: 'QUJD',
        width: 640,
        height: 360,
        viewportWidth: 1280,
        viewportHeight: 720,
        url: 'https://example.com/docs',
      }),
    );
    const img = screen.getByTestId('session-browser-frame') as HTMLImageElement;
    expect(img.src).toBe('data:image/jpeg;base64,QUJD');
    expect((screen.getByTestId('session-browser-url') as HTMLInputElement).value).toBe(
      'https://example.com/docs',
    );
    expect(screen.getByTestId('session-browser-surface').textContent).toMatch(/public web/i);
    expect(screen.getByText('Agent browser')).toBeInTheDocument();
  });

  it('labels the live surface as preview when the agent is driving the preview Chromium', () => {
    const { socket } = mountAndOpen();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'http://127.0.0.1:4123/',
        viewport: { width: 1280, height: 720 },
        surface: 'preview',
      }),
    );
    expect(screen.getByTestId('session-browser-surface').textContent).toMatch(/preview/i);
    expect(screen.queryByText('public web')).toBeNull();
  });

  it('drops the browser frame when the pane switches surface, before the next frame', () => {
    const { socket } = mountAndOpen();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'https://example.com/',
        viewport: { width: 1280, height: 720 },
        surface: 'web',
      }),
    );
    act(() =>
      socket.receive({
        type: 'frame',
        data: 'SlBFRw==',
        width: 1280,
        height: 720,
        viewportWidth: 1280,
        viewportHeight: 720,
        url: 'https://example.com/',
      }),
    );
    expect(screen.getByTestId('session-browser-frame').getAttribute('src')).toBe(
      'data:image/jpeg;base64,SlBFRw==',
    );
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: null,
        viewport: { width: 1280, height: 800 },
        surface: 'preview',
      }),
    );
    expect(screen.getByTestId('session-browser-surface').textContent).toBe('preview');
    expect(screen.queryByTestId('session-browser-frame')).toBeNull();
    expect(screen.getByText(/Waiting for the first frame/)).toBeInTheDocument();
  });

  it('keeps the frame across a state update on the same surface', () => {
    const { socket } = mountAndOpen();
    const webState = {
      type: 'state',
      status: 'live',
      url: 'https://example.com/',
      viewport: { width: 1280, height: 720 },
      surface: 'web',
    };
    act(() => socket.receive(webState));
    act(() =>
      socket.receive({
        type: 'frame',
        data: 'SlBFRw==',
        width: 1280,
        height: 720,
        viewportWidth: 1280,
        viewportHeight: 720,
        url: 'https://example.com/',
      }),
    );
    act(() => socket.receive({ ...webState, url: 'https://example.com/next' }));
    expect(screen.getByTestId('session-browser-frame')).toBeInTheDocument();
  });

  it('forwards URL-bar submissions as navigate frames and surfaces refusals', () => {
    const { socket } = mountAndOpen();
    act(() =>
      socket.receive({ type: 'state', status: 'live', url: 'about:blank', viewport: null }),
    );
    const input = screen.getByTestId('session-browser-url') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'localhost:3000' } });
    fireEvent.submit(input.closest('form')!);
    expect(socket.sent.at(-1)).toEqual({ type: 'navigate', url: 'https://localhost:3000' });

    act(() =>
      socket.receive({
        type: 'navigated',
        ok: false,
        code: 'refused',
        message: 'Navigation to localhost is not allowed',
      }),
    );
    expect(screen.getByTestId('session-browser-notice').textContent).toMatch(/localhost/);
  });

  it('forwards keyboard input from the viewport and shows agent-busy refusals', () => {
    const { socket } = mountAndOpen();
    act(() =>
      socket.receive({ type: 'state', status: 'live', url: 'about:blank', viewport: null }),
    );
    const viewport = screen.getByTestId('session-browser-viewport');
    fireEvent.keyDown(viewport, { key: 'Enter' });
    expect(socket.sent.at(-1)).toEqual({
      type: 'input',
      input: { kind: 'key', type: 'press', key: 'Enter' },
    });
    // Browser-owned chords are not forwarded.
    const before = socket.sent.length;
    fireEvent.keyDown(viewport, { key: 'l', ctrlKey: true });
    expect(socket.sent.length).toBe(before);

    act(() =>
      socket.receive({
        type: 'input_result',
        ok: false,
        code: 'agent_busy',
        message: 'The agent is driving the browser right now',
      }),
    );
    expect(screen.getByTestId('session-browser-notice').textContent).toMatch(/agent is driving/);
  });

  describe('sign-in card', () => {
    const openLogin = (socket: FakeSocket, chromeConnected: boolean) =>
      act(() =>
        socket.receive({
          type: 'login_request',
          request: { requestId: 'req-1', domain: 'github.com', reason: '', chromeConnected },
        }),
      );

    it('enables Use my Chrome instead while the owner has Chrome connected and sends the answer', () => {
      const { socket } = mountAndOpen();
      openLogin(socket, true);
      const button = screen.getByTestId('session-browser-login-use-chrome') as HTMLButtonElement;
      expect(button.textContent).toBe('Use my Chrome instead');
      expect(button.disabled).toBe(false);
      expect(screen.queryByTestId('session-browser-login-use-chrome-hint')).toBeNull();
      fireEvent.click(button);
      expect(socket.sent.at(-1)).toEqual({ type: 'login_use_chrome', requestId: 'req-1' });
      expect(button.disabled).toBe(true);
      act(() =>
        socket.receive({
          type: 'login_result',
          ok: true,
          requestId: 'req-1',
          outcome: 'use_chrome',
        }),
      );
      expect(screen.queryByTestId('session-browser-login-banner')).toBeNull();
    });

    it('disables it with connect steps when no Chrome is connected, and updates on connect', () => {
      const { socket } = mountAndOpen();
      openLogin(socket, false);
      const button = screen.getByTestId('session-browser-login-use-chrome') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      const hint = screen.getByTestId('session-browser-login-use-chrome-hint');
      expect(hint.textContent).toMatch(/Connect Agent Hub for Chrome/);
      expect(hint.textContent).toMatch(/https:\/\/hub\.test/);
      fireEvent.click(button);
      expect(socket.sent.some((f) => f.type === 'login_use_chrome')).toBe(false);

      openLogin(socket, true);
      expect(
        (screen.getByTestId('session-browser-login-use-chrome') as HTMLButtonElement).disabled,
      ).toBe(false);
    });

    it('keeps Done and Cancel, and keeps the card when Use my Chrome instead is refused', () => {
      const { socket } = mountAndOpen();
      openLogin(socket, true);
      fireEvent.click(screen.getByTestId('session-browser-login-done'));
      expect(socket.sent.at(-1)).toEqual({ type: 'login_done', requestId: 'req-1' });
      act(() =>
        socket.receive({ type: 'login_result', ok: false, requestId: 'req-1', message: 'gone' }),
      );
      fireEvent.click(screen.getByTestId('session-browser-login-cancel'));
      expect(socket.sent.at(-1)).toEqual({ type: 'login_cancel', requestId: 'req-1' });
      act(() =>
        socket.receive({
          type: 'login_result',
          ok: false,
          requestId: 'req-1',
          message: 'Your Chrome is not connected to this Hub.',
        }),
      );
      expect(screen.getByTestId('session-browser-login-banner')).toBeInTheDocument();
    });
  });

  it('closes the socket on unmount and calls onClose from the header', () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <SessionBrowserPane sessionId="s1" onClose={onClose} webSocketFactory={factory} />,
    );
    const socket = FakeSocket.instances[0];
    act(() => socket.open());
    fireEvent.click(screen.getByTestId('session-browser-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(socket.closed).toBe(1);
  });

  it('records a demo: Record on a live browser, Stop with countdown, saved notice', () => {
    const { socket } = mountAndOpen();
    expect(screen.queryByTestId('session-browser-record')).toBeNull();
    act(() =>
      socket.receive({
        type: 'state',
        status: 'live',
        url: 'https://example.com/',
        viewport: { width: 1280, height: 720 },
        surface: 'web',
      }),
    );
    fireEvent.click(screen.getByTestId('session-browser-record'));
    expect(socket.sent.at(-1)).toEqual({ type: 'record_start' });

    const now = Date.now();
    act(() =>
      socket.receive({
        type: 'recording',
        state: {
          active: true,
          startedAt: now,
          endsAt: now + 600_000,
          maxDurationMs: 600_000,
          steps: 2,
        },
      }),
    );
    expect(screen.getByTestId('session-browser-record-remaining').textContent).toMatch(
      /^(10:00|9:59)$/,
    );
    expect(
      screen.getByText(/Recording your clicks.*2 steps.*Password fields are masked/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('session-browser-record-stop'));
    expect(socket.sent.at(-1)).toEqual({ type: 'record_stop' });
    act(() => {
      socket.receive({ type: 'recording', state: { active: false, steps: 0 } });
      socket.receive({
        type: 'recording_saved',
        artifact: { id: 'a', filename: 'browser-demo.json', url: '/x' },
        steps: 2,
        stopReason: 'stopped',
      });
    });
    expect(screen.getByTestId('session-browser-notice').textContent).toBe(
      'Recording saved to Artifacts (2 steps).',
    );
    expect(screen.getByTestId('session-browser-record')).toBeInTheDocument();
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

    it('never shows the previous browser after switching chats', () => {
      const { rerender } = render(
        <SessionBrowserPane sessionId="chat-a" webSocketFactory={factory} />,
      );
      const first = FakeSocket.instances[0];
      act(() => first.open());
      act(() => {
        first.receive(liveState);
        first.receive(pngFrame('T1JHLUE='));
      });
      expect(screen.getByTestId('session-browser-frame')).toBeInTheDocument();

      rerender(<SessionBrowserPane sessionId="chat-b" webSocketFactory={factory} />);
      expect(first.closed).toBeGreaterThan(0);
      const second = FakeSocket.instances[1];
      expect(second.url).toBe('wss://hub.test/api/sessions/chat-b/browser/ws');
      expect(screen.queryByTestId('session-browser-frame')).toBeNull();

      // A late frame from the old socket is ignored.
      act(() => first.receive(pngFrame('T1JHLUE=')));
      expect(screen.queryByTestId('session-browser-frame')).toBeNull();

      act(() => second.open());
      act(() => {
        second.receive(liveState);
        second.receive(pngFrame('T1JHLUI='));
      });
      expect(
        (screen.getByTestId('session-browser-frame') as HTMLImageElement).getAttribute('src'),
      ).toBe('data:image/png;base64,T1JHLUI=');
    });

    it('reattaches to the same session when the chat is reopened', () => {
      const first = render(<SessionBrowserPane sessionId="chat-a" webSocketFactory={factory} />);
      first.unmount();
      render(<SessionBrowserPane sessionId="chat-a" webSocketFactory={factory} />);
      const [a, b] = FakeSocket.instances;
      expect(b.url).toBe(a.url);
      act(() => b.open());
      expect(b.sent[0]).toMatchObject({ type: 'attach' });
    });
  });
});

it('shows the open native dialog and clears the notice when answered', () => {
  const { socket } = mountAndOpen();
  const state = {
    type: 'state',
    status: 'live',
    surface: 'preview',
    url: 'http://localhost/sample',
    viewport: { width: 1280, height: 720 },
  };
  act(() =>
    socket.receive({ ...state, dialog: { type: 'confirm', message: 'Run the guarded action?' } }),
  );
  expect(screen.getByTestId('session-browser-dialog')).toHaveTextContent(
    'Page has a confirm dialog open: Run the guarded action?',
  );
  act(() => socket.receive({ ...state, dialog: null }));
  expect(screen.queryByTestId('session-browser-dialog')).toBeNull();
});
