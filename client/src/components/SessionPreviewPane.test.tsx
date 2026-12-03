import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import SessionPreviewPane from './SessionPreviewPane';

const readyEvent = {
  type: 'agenthub_preview',
  kind: 'preview',
  sessionId: 's-1',
  previewId: 'p-1',
  previewUrl: 'http://localhost:4101',
  fullUrl: 'http://localhost:4101/board',
  port: 4101,
  route: '/board',
  target: 'web',
};

/** Wait until preview config fetch resolves and the ready iframe URL is wired. */
async function waitForReadyPreviewUrl() {
  await waitFor(() => {
    expect(screen.getByTestId('session-preview-pane-url')).toHaveValue(
      'http://localhost:4101/board',
    );
  });
}

async function renderReady(props: any = {}) {
  const view = render(
    <SessionPreviewPane sessionId="s-1" event={readyEvent} onClose={() => {}} {...props} />,
  );
  await waitForReadyPreviewUrl();
  return view;
}

describe('SessionPreviewPane', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: any) => {
        const u = String(input);
        if (u.includes('/config')) {
          return { ok: true, json: async () => ({ previewSubdomainBase: null }) };
        }
        if (u.includes('/preview/ticket')) {
          return { ok: true, json: async () => ({ ticket: 'test-ticket' }) };
        }
        throw new Error(`unexpected fetch: ${u}`);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('renders the URL and iframe when a `ready` event arrives', async () => {
    await renderReady();
    expect(screen.getByTestId('session-preview-pane-status')).toHaveTextContent(/ready/i);
    const iframe = screen.getByTestId('session-preview-pane-iframe');
    expect(iframe!.getAttribute('src')).toBe('http://localhost:4101/board?_ah=0');
  });

  it('does not render a port selector for a single-port preview', async () => {
    await renderReady();
    expect(screen.queryByTestId('session-preview-pane-port-select')).toBeNull();
  });

  it('renders a port selector and switches the iframe to the chosen port', async () => {
    const multiPortEvent = {
      ...readyEvent,
      fullUrl: 'http://localhost:4500',
      previewUrl: 'http://localhost:4500',
      port: 4500,
      ports: [
        { internalPort: 5173, label: 'web', primary: true, url: 'http://localhost:4500' },
        { internalPort: 8787, label: 'api', primary: false, url: 'http://localhost:8787' },
      ],
    };
    render(<SessionPreviewPane sessionId="s-1" event={multiPortEvent} onClose={() => {}} />);
    // Defaults to the primary port's URL.
    await waitFor(() => {
      expect(screen.getByTestId('session-preview-pane-url')).toHaveValue('http://localhost:4500');
    });
    const select = screen.getByTestId('session-preview-pane-port-select') as HTMLSelectElement;
    expect(select.value).toBe('5173');

    fireEvent.change(select, { target: { value: '8787' } });

    await waitFor(() => {
      expect(screen.getByTestId('session-preview-pane-url')).toHaveValue('http://localhost:8787');
    });
    const iframe = screen.getByTestId('session-preview-pane-iframe');
    expect(iframe.getAttribute('src')).toBe('http://localhost:8787/?_ah=0');
  });

  it('clicking refresh bumps the iframe key (forcing a reload)', async () => {
    await renderReady();
    const iframe = screen.getByTestId('session-preview-pane-iframe');
    const before = Number(iframe.getAttribute('data-iframe-key'));
    fireEvent.click(screen.getByTestId('session-preview-pane-refresh' as any) as any);
    // After the click React re-renders; the same DOM element stays mounted
    // (same React key prefix from previewId) but iframeKey increments,
    // which is reflected in data-iframe-key and forces the browser to
    // re-navigate the iframe's src.
    const after = Number(
      screen.getByTestId('session-preview-pane-iframe').getAttribute('data-iframe-key'),
    );
    expect(after!).toBe(before + 1);
  });

  it('reloads iframe when event.refreshAt changes', async () => {
    const { rerender } = await renderReady();
    const before = Number(
      screen.getByTestId('session-preview-pane-iframe').getAttribute('data-iframe-key'),
    );
    rerender(
      <SessionPreviewPane
        sessionId="s-1"
        event={{ ...readyEvent, refreshAt: 1_700_000_000_000 }}
        onClose={() => {}}
      />,
    );
    const after = Number(
      screen.getByTestId('session-preview-pane-iframe').getAttribute('data-iframe-key'),
    );
    expect(after!).toBeGreaterThan(before);
  });

  it('renders idle placeholder when no event is supplied', () => {
    render(<SessionPreviewPane sessionId="s-1" event={null} onClose={() => {}} />);
    expect(screen.getByTestId('session-preview-pane-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('session-preview-pane-iframe')).toBeNull();
  });

  it('renders the live log tail during `starting` so users see boot progress', () => {
    const event = {
      kind: 'preview_starting',
      previewId: 'p-3',
      previewUrl: 'http://localhost:4102',
      port: 4102,
      logTail: ['vite v5.0.0 starting', 'optimizing deps…'],
    };
    render(<SessionPreviewPane sessionId="s-1" event={event} onClose={() => {}} />);
    expect(screen.getByTestId('session-preview-pane-starting')).toBeInTheDocument();
    const log = screen.getByTestId('session-preview-pane-starting-log');
    expect(log!).toHaveTextContent('vite v5.0.0 starting');
    expect(log!).toHaveTextContent('optimizing deps…');
    // Port hint surfaces so the user can verify which port the runtime
    // picked while it's still booting.
    expect(screen.getByText(/port 4102/i)).toBeInTheDocument();
  });

  it('shows a placeholder line in `starting` when no log output has arrived yet', () => {
    const event = {
      kind: 'preview_starting',
      previewId: 'p-3',
      logTail: [],
    };
    render(<SessionPreviewPane sessionId="s-1" event={event} onClose={() => {}} />);
    expect(screen.getByTestId('session-preview-pane-starting-log')).toHaveTextContent(
      /waiting for first log line/i,
    );
  });

  it('enables Stop while preview is still starting', () => {
    const onStop = vi.fn();
    const event = {
      kind: 'preview_starting',
      previewId: 'p-boot',
      logTail: ['==> [preview] Waiting for postgres'],
    };
    render(<SessionPreviewPane sessionId="s-1" event={event} onClose={() => {}} onStop={onStop} />);
    const stopBtn = screen.getByTestId('session-preview-pane-stop');
    expect(stopBtn!).not.toBeDisabled();
    fireEvent.click(stopBtn as any);
    expect(onStop!).toHaveBeenCalledWith({ sessionId: 's-1', previewId: 'p-boot' });
  });

  it('renders failed state with the error message and log tail', () => {
    const event = {
      kind: 'preview_failed',
      previewId: 'p-2',
      error: 'health check timed out',
      logTail: ['vite starting', 'EADDRINUSE'],
    };
    render(<SessionPreviewPane sessionId="s-1" event={event} onClose={() => {}} />);
    expect(screen.getByTestId('session-preview-pane-failed')).toBeInTheDocument();
    expect(screen.getByText(/health check timed out/i)).toBeInTheDocument();
    expect(screen.getByText(/EADDRINUSE/)).toBeInTheDocument();
  });

  it('renders unavailable state with a Configure button wired to onConfigure', () => {
    const onConfigure = vi.fn();
    const event = {
      kind: 'preview_unavailable',
      unavailableReason: 'preview-disabled',
      wizard: { view: 'settings:preview', projectId: 'agent-hub' },
    };
    render(
      <SessionPreviewPane
        sessionId="s-1"
        event={event}
        onClose={() => {}}
        onConfigure={onConfigure}
      />,
    );
    expect(screen.getByTestId('session-preview-pane-unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('session-preview-pane-configure' as any) as any);
    expect(onConfigure!).toHaveBeenCalledTimes(1);
    expect(onConfigure!).toHaveBeenCalledWith(event);
  });

  it('pop-out opens a window with the expected URL and switches to reattach placeholder', async () => {
    const popOut = vi.fn(() => ({ closed: false, close: vi.fn() }));
    await renderReady({ popOut, electronApi: null });
    fireEvent.click(screen.getByTestId('session-preview-pane-popout' as any) as any);
    expect(popOut!).toHaveBeenCalledTimes(1);
    expect((popOut as any).mock.calls[0][0]).toBe('http://localhost:4101/board');
    expect((popOut as any).mock.calls[0][1]).toBe('agent-hub-preview-s-1');
    expect((popOut as any).mock.calls[0][2]).toMatch(/width=1280/);
    expect(screen.getByTestId('session-preview-pane-popped')).toBeInTheDocument();
    expect(screen.queryByTestId('session-preview-pane-iframe')).toBeNull();
  });

  it('pop-out uses the Electron IPC bridge when available', async () => {
    const electronApi = { popOutPreview: vi.fn(), isElectron: true };
    const popOut = vi.fn();
    await renderReady({ popOut, electronApi });
    fireEvent.click(screen.getByTestId('session-preview-pane-popout' as any) as any);
    expect(electronApi.popOutPreview).toHaveBeenCalledTimes(1);
    expect(electronApi.popOutPreview).toHaveBeenCalledWith({
      sessionId: 's-1',
      url: 'http://localhost:4101/board',
    });
    // Browser fallback must NOT be invoked when Electron IPC handled it.
    expect(popOut!).not.toHaveBeenCalled();
    expect(screen.getByTestId('session-preview-pane-popped')).toBeInTheDocument();
  });

  it('Electron pop-out does not snap back to inline after 1s (no window handle to poll)', async () => {
    const electronApi = { popOutPreview: vi.fn(), isElectron: true };
    await renderReady({ electronApi });
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('session-preview-pane-popout' as any) as any);
      expect(screen.getByTestId('session-preview-pane-popped')).toBeInTheDocument();
      // Advance past the 1s poll tick — the Electron path must NOT reset the
      // pane back to inline mode because there is no JS window handle to check.
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      // Still in popped state, not reverted to iframe.
      expect(screen.getByTestId('session-preview-pane-popped')).toBeInTheDocument();
      expect(screen.queryByTestId('session-preview-pane-iframe')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('browser pop-out auto-reattaches when the window closes', async () => {
    const fakeWindow: Record<string, any> = { closed: false, close: vi.fn() };
    const popOut = vi.fn(() => fakeWindow);
    await renderReady({ popOut, electronApi: null });
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByTestId('session-preview-pane-popout' as any) as any);
      expect(screen.getByTestId('session-preview-pane-popped')).toBeInTheDocument();
      // Simulate the user closing the detached window.
      fakeWindow.closed = true;
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      // Poll loop should have detected closed=true and auto-reattached.
      expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();
      expect(screen.queryByTestId('session-preview-pane-popped')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reattach restores the iframe view', async () => {
    const fakeWindow = { closed: false, close: vi.fn() };
    const popOut = vi.fn(() => fakeWindow);
    await renderReady({ popOut, electronApi: null });
    fireEvent.click(screen.getByTestId('session-preview-pane-popout' as any) as any);
    expect(screen.getByTestId('session-preview-pane-popped')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('session-preview-pane-reattach' as any) as any);
    expect(fakeWindow.close).toHaveBeenCalled();
    expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();
  });

  it('touch handler is throttled to at most once per 30 s under rapid activity', async () => {
    const onTouch = vi.fn();
    const dateNow = vi.spyOn(Date, 'now');
    let t = 1_000_000;
    (dateNow as any).mockImplementation(() => t);
    try {
      await renderReady({ onTouch });
      const iframe = screen.getByTestId('session-preview-pane-iframe');
      // Burst of mousemoves inside the same 30s window.
      for (let i = 0; i < 20; i++) {
        t += 100;
        fireEvent.mouseMove(iframe);
      }
      expect(onTouch!).toHaveBeenCalledTimes(1);
      // Past the 30s mark — next mousemove fires.
      t += 31_000;
      fireEvent.mouseMove(iframe);
      expect(onTouch!).toHaveBeenCalledTimes(2);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('Close button invokes onClose', async () => {
    const onClose = vi.fn();
    await renderReady({ onClose });
    fireEvent.click(screen.getByTestId('session-preview-pane-close' as any) as any);
    expect(onClose!).toHaveBeenCalledTimes(1);
  });

  it('persists pane width to localStorage under the per-session key', async () => {
    await renderReady();
    // Default width persists on first render.
    expect(window.localStorage.getItem('previewPaneWidth:s-1')).toBe('560');
  });

  it('reads pane width from localStorage on mount', async () => {
    window.localStorage.setItem('previewPaneWidth:s-1', '800');
    const { container } = await renderReady();
    const aside = container.querySelector('aside[data-testid="session-preview-pane"]');
    expect((aside as any).style.width).toBe('800px');
  });

  it('widens the pane when the resize handle is dragged left', async () => {
    const { container } = await renderReady();
    const aside = container.querySelector('aside[data-testid="session-preview-pane"]');
    const handle = screen.getByTestId('session-preview-pane-resize-handle');
    expect((aside as any).style.width).toBe('560px');

    fireEvent.pointerDown(handle, { clientX: 600, button: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 500, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });

    expect((aside as any).style.width).toBe('660px');
    expect(window.localStorage.getItem('previewPaneWidth:s-1')).toBe('660');
  });

  it('snaps the pane to a device width when a preset button is clicked', async () => {
    const { container } = await renderReady();
    const aside = container.querySelector('aside[data-testid="session-preview-pane"]');
    expect((aside as any).style.width).toBe('560px');

    fireEvent.click(screen.getByTestId('session-preview-pane-device-iphone'));
    expect((aside as any).style.width).toBe('390px');
    expect(window.localStorage.getItem('previewPaneWidth:s-1')).toBe('390');
    expect(screen.getByTestId('session-preview-pane-device-iphone')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    fireEvent.click(screen.getByTestId('session-preview-pane-device-ipad'));
    expect((aside as any).style.width).toBe('820px');
    expect(window.localStorage.getItem('previewPaneWidth:s-1')).toBe('820');
    // Only the active preset is pressed.
    expect(screen.getByTestId('session-preview-pane-device-iphone')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByTestId('session-preview-pane-device-ipad')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('drag-resize still works after using a device preset', async () => {
    const { container } = await renderReady();
    const aside = container.querySelector('aside[data-testid="session-preview-pane"]');
    fireEvent.click(screen.getByTestId('session-preview-pane-device-ipad-mini'));
    expect((aside as any).style.width).toBe('768px');

    const handle = screen.getByTestId('session-preview-pane-resize-handle');
    fireEvent.pointerDown(handle, { clientX: 600, button: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 550, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect((aside as any).style.width).toBe('818px');
    // Dragging off a preset clears the pressed state on all presets.
    expect(screen.getByTestId('session-preview-pane-device-ipad-mini')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('shows a boot-log-only footer when ready with log lines and no terminal slot', async () => {
    await renderReady({ event: { ...readyEvent, logTail: ['vite ready'] } });
    expect(screen.getByTestId('session-preview-pane-footer-toggle')).toHaveTextContent(
      /boot log \(1 lines\)/i,
    );
    expect(screen.queryByTestId('session-preview-pane-footer-tab-boot')).toBeNull();
    expect(screen.queryByTestId('session-preview-pane-footer-tab-terminal')).toBeNull();
    expect(screen.getByTestId('session-preview-pane-log')).toHaveTextContent('vite ready');
  });

  it('tabs between boot log and terminal without unmounting the iframe', async () => {
    const onFooterTabChange = vi.fn();
    await renderReady({
      event: { ...readyEvent, logTail: ['listening on :4101'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      onFooterTabChange,
    });

    expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();
    expect(screen.getByTestId('session-preview-pane-footer-tab-boot')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByTestId('session-preview-pane-log')).toHaveTextContent('listening on :4101');
    expect(screen.getByTestId('session-preview-pane-terminal')).toHaveAttribute('hidden');
    expect(screen.queryByTestId('embedded-terminal')).toBeNull();

    fireEvent.click(screen.getByTestId('session-preview-pane-footer-tab-terminal'));
    expect(onFooterTabChange).toHaveBeenCalledWith('terminal');
    expect(screen.getByTestId('session-preview-pane-footer-tab-terminal')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByTestId('session-preview-pane-boot-panel')).toHaveAttribute('hidden');
    expect(screen.getByTestId('session-preview-pane-terminal')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('embedded-terminal')).toHaveTextContent('pty');
    expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('session-preview-pane-footer-tab-boot'));
    expect(onFooterTabChange).toHaveBeenCalledWith('boot');
    expect(screen.getByTestId('session-preview-pane-boot-panel')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('session-preview-pane-terminal')).toHaveAttribute('hidden');
    expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();
  });

  it('wraps the embedded terminal in a full-height box so its h-full root can resolve', async () => {
    // Regression: the embedded SessionTerminalPane root is `h-full`. If the
    // wrapper here is auto-height, that percentage collapses and the xterm
    // (absolutely positioned) renders into a ~zero-height box — the "strange"
    // one-row terminal reported on the preview pane. The wrapper must forward
    // the footer panel's definite height.
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    const embedded = screen.getByTestId('embedded-terminal');
    const wrapper = embedded.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveClass('h-full');
    // And that wrapper must sit directly inside the fixed-height footer panel.
    expect(wrapper?.parentElement).toBe(screen.getByTestId('session-preview-pane-terminal'));
  });

  it('resizes the embedded terminal height by dragging its top edge and persists it', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    const panel = screen.getByTestId('session-preview-pane-terminal');
    expect(panel.style.height).toBe('352px');
    const handle = screen.getByTestId('session-preview-pane-terminal-resize-handle');
    fireEvent.pointerDown(handle, { button: 0, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(panel.style.height).toBe('452px');
    expect(window.localStorage.getItem('previewTerminalHeight')).toBe('452');

    // Dragging far down stops at the minimum.
    fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 900, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(panel.style.height).toBe('160px');

    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(panel.style.height).toBe('176px');
    fireEvent.doubleClick(handle);
    expect(panel.style.height).toBe('352px');
  });

  it('re-clamps the terminal height when the window shrinks and restores it when it grows', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    const panel = screen.getByTestId('session-preview-pane-terminal');
    const handle = screen.getByTestId('session-preview-pane-terminal-resize-handle');
    fireEvent.pointerDown(handle, { button: 0, clientY: 900, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 0, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(panel.style.height).toBe('850px');

    act(() => {
      Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    expect(panel.style.height).toBe('510px');

    act(() => {
      Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    expect(panel.style.height).toBe('850px');
  });

  it('keeps the saved terminal height when loaded in a smaller window', async () => {
    window.localStorage.setItem('previewTerminalHeight', '850');
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    const panel = screen.getByTestId('session-preview-pane-terminal');
    expect(panel.style.height).toBe('510px');
    expect(window.localStorage.getItem('previewTerminalHeight')).toBe('850');

    act(() => {
      Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    expect(panel.style.height).toBe('850px');
  });

  it('resets to the default preference on double-click even in a short window', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 300, configurable: true });
    window.localStorage.setItem('previewTerminalHeight', '200');
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    fireEvent.doubleClick(screen.getByTestId('session-preview-pane-terminal-resize-handle'));
    expect(window.localStorage.getItem('previewTerminalHeight')).toBe('352');
    expect(screen.getByTestId('session-preview-pane-terminal').style.height).toBe('255px');
  });

  it('restores the saved terminal height on mount', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
    window.localStorage.setItem('previewTerminalHeight', '600');
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    expect(screen.getByTestId('session-preview-pane-terminal').style.height).toBe('600px');
  });

  it('selects the terminal tab when footerTab is controlled', async () => {
    await renderReady({
      event: { ...readyEvent, logTail: ['boot'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
      footerTab: 'terminal',
    });
    expect(screen.getByTestId('session-preview-pane-footer-tab-terminal')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByTestId('session-preview-pane-terminal')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('embedded-terminal')).toBeInTheDocument();
  });

  it('shows footer tabs with an empty boot log when a terminal slot is provided', async () => {
    await renderReady({
      terminal: <div data-testid="embedded-terminal">pty</div>,
    });
    expect(screen.getByTestId('session-preview-pane-footer')).toBeInTheDocument();
    expect(screen.getByTestId('session-preview-pane-footer-tab-boot')).toBeInTheDocument();
    expect(screen.getByTestId('session-preview-pane-footer-tab-terminal')).toBeInTheDocument();
    expect(screen.getByTestId('session-preview-pane-log')).toHaveTextContent(
      /waiting for first log line/i,
    );
  });

  it('collapses footer content while leaving the tab bar visible', async () => {
    await renderReady({
      event: { ...readyEvent, logTail: ['line'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
    });
    fireEvent.click(screen.getByTestId('session-preview-pane-footer-toggle'));
    expect(screen.getByTestId('session-preview-pane-boot-panel')).toHaveAttribute('hidden');
    expect(screen.getByTestId('session-preview-pane-footer-tab-boot')).toBeInTheDocument();
    expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();
  });

  it('exposes tabpanels and moves between footer tabs with arrow keys', async () => {
    await renderReady({
      event: { ...readyEvent, logTail: ['line'] },
      terminal: <div data-testid="embedded-terminal">pty</div>,
    });
    const bootTab = screen.getByTestId('session-preview-pane-footer-tab-boot');
    const terminalTab = screen.getByTestId('session-preview-pane-footer-tab-terminal');
    const bootPanel = screen.getByTestId('session-preview-pane-boot-panel');
    const terminalPanel = screen.getByTestId('session-preview-pane-terminal');

    expect(bootTab).toHaveAttribute('aria-controls', 'session-preview-pane-boot-panel');
    expect(terminalTab).toHaveAttribute('aria-controls', 'session-preview-pane-terminal');
    expect(bootTab).toHaveAttribute('tabindex', '0');
    expect(terminalTab).toHaveAttribute('tabindex', '-1');
    expect(bootPanel).toHaveAttribute('role', 'tabpanel');
    expect(bootPanel).toHaveAttribute('aria-labelledby', 'session-preview-pane-footer-tab-boot');
    expect(terminalPanel).toHaveAttribute('role', 'tabpanel');
    expect(terminalPanel).toHaveAttribute(
      'aria-labelledby',
      'session-preview-pane-footer-tab-terminal',
    );

    bootTab.focus();
    fireEvent.keyDown(bootTab, { key: 'ArrowRight' });
    expect(terminalTab).toHaveAttribute('aria-selected', 'true');
    expect(terminalTab).toHaveAttribute('tabindex', '0');
    expect(bootTab).toHaveAttribute('tabindex', '-1');
    expect(terminalPanel).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('embedded-terminal')).toBeInTheDocument();

    fireEvent.keyDown(terminalTab, { key: 'Home' });
    expect(bootTab).toHaveAttribute('aria-selected', 'true');
    expect(bootPanel).not.toHaveAttribute('hidden');
  });

  it('does not keep a hidden footer terminal mounted after sessionId changes', async () => {
    const { rerender } = await renderReady({
      sessionId: 's-a',
      event: { ...readyEvent, sessionId: 's-a', logTail: ['session-a'] },
      terminal: <div data-testid="embedded-terminal-a">pty-a</div>,
    });
    fireEvent.click(screen.getByTestId('session-preview-pane-footer-tab-terminal'));
    expect(screen.getByTestId('embedded-terminal-a')).toBeInTheDocument();

    rerender(
      <SessionPreviewPane
        sessionId="s-b"
        event={{ ...readyEvent, sessionId: 's-b', logTail: ['session-b'] }}
        onClose={() => {}}
        footerTab="boot"
        terminal={<div data-testid="embedded-terminal-b">pty-b</div>}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('session-preview-pane-log')).toHaveTextContent('session-b');
    });
    expect(screen.getByTestId('session-preview-pane-footer-tab-boot')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByTestId('embedded-terminal-a')).toBeNull();
    expect(screen.queryByTestId('embedded-terminal-b')).toBeNull();
    expect(screen.getByTestId('session-preview-pane-iframe')).toBeInTheDocument();
  });

  it('loads per-session width when sessionId changes', async () => {
    window.localStorage.setItem('previewPaneWidth:s-a', '420');
    window.localStorage.setItem('previewPaneWidth:s-b', '900');
    const { container, rerender } = render(
      <SessionPreviewPane sessionId="s-a" event={readyEvent} onClose={() => {}} />,
    );
    await waitForReadyPreviewUrl();
    let aside = container.querySelector('aside[data-testid="session-preview-pane"]');
    expect((aside as any).style.width).toBe('420px');

    rerender(<SessionPreviewPane sessionId="s-b" event={readyEvent} onClose={() => {}} />);
    aside = container.querySelector('aside[data-testid="session-preview-pane"]');
    expect((aside as any).style.width).toBe('900px');
  });

  describe('desktop-run session previews', () => {
    const localEvent = {
      type: 'agenthub_preview',
      kind: 'preview',
      sessionId: 's-1',
      previewId: 'local:s-1',
      fullUrl: 'http://localhost:5173',
      previewUrl: 'http://localhost:5173',
      port: 5173,
      ports: [
        { internalPort: 3000, label: 'localhost', primary: false, url: 'http://localhost:3000' },
        { internalPort: 5173, label: 'localhost', primary: true, url: 'http://localhost:5173' },
      ],
      route: '/',
      runsOn: { machineId: 'm-1', machineName: 'Ana Mac' },
    };

    it("loads the owner's localhost directly inside the desktop app on that machine", async () => {
      render(
        <SessionPreviewPane
          sessionId="s-1"
          event={localEvent}
          onClose={() => {}}
          electronApi={{ desktopRunnerMachineId: 'm-1' }}
        />,
      );
      const iframe = screen.getByTestId('session-preview-pane-iframe');
      expect(iframe.getAttribute('src')).toMatch(/^http:\/\/localhost:5173\/?/);
      expect(screen.getByTestId('session-preview-pane-port-select')).toBeInTheDocument();
      expect(screen.queryByTestId('session-preview-pane-elsewhere')).toBeNull();
    });

    it('says where the preview runs anywhere else', () => {
      render(
        <SessionPreviewPane
          sessionId="s-1"
          event={localEvent}
          onClose={() => {}}
          electronApi={{ desktopRunnerMachineId: 'other-machine' }}
        />,
      );
      expect(screen.queryByTestId('session-preview-pane-iframe')).toBeNull();
      expect(screen.getByTestId('session-preview-pane-elsewhere')).toHaveTextContent(
        'Preview runs on Ana Mac',
      );
      expect(screen.getByTestId('session-preview-pane-url')).toHaveValue('http://localhost:5173');
    });
  });
});
