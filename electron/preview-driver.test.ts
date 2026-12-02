import { describe, expect, it, vi } from 'vitest';
import {
  closePreviewWindowsWhenUiGone,
  createPreviewDriver,
  handlePreviewOpMessage,
  isLoopbackPreviewOrigin,
  type DriverWebContents,
  type DriverWindow,
} from './preview-driver.js';

type Handler = (e: { preventDefault(): void; url?: string }, url?: string) => void;

function fakeWindow() {
  let url = 'about:blank';
  const nav: Record<string, Handler> = {};
  let beforeRequest:
    | ((d: { url: string; resourceType: string }, cb: (r: { cancel: boolean }) => void) => void)
    | null = null;
  const wc: DriverWebContents = {
    loadURL: vi.fn(async (u: string) => {
      url = u;
    }),
    getURL: () => url,
    executeJavaScript: vi.fn(async () => ({ ok: true, data: { tag: 'button' } })),
    capturePage: vi.fn(async () => ({
      toJPEG: () => Buffer.from('ABC'),
      isEmpty: () => false,
      getSize: () => ({ width: 1280, height: 800 }),
    })),
    on: (event, fn) => {
      nav[event] = fn;
    },
    setWindowOpenHandler: vi.fn(),
    session: {
      webRequest: {
        onBeforeRequest: (_f, fn) => {
          beforeRequest = fn;
        },
      },
    },
  };
  let destroyed = false;
  const win: DriverWindow = {
    webContents: wc,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
    },
  };
  return {
    win,
    wc,
    setUrl: (u: string) => (url = u),
    navigate: (event: 'will-navigate' | 'will-redirect', target: string) => {
      const preventDefault = vi.fn();
      nav[event]({ preventDefault }, target);
      return preventDefault.mock.calls.length > 0;
    },
    request: (u: string, resourceType = 'mainFrame') => {
      let cancel = false;
      beforeRequest!({ url: u, resourceType }, (r) => (cancel = r.cancel));
      return cancel;
    },
  };
}

const ORIGIN = 'http://localhost:5173';

describe('preview driver', () => {
  it('accepts only http loopback origins', () => {
    expect(isLoopbackPreviewOrigin('http://localhost:5173')).toBe(true);
    expect(isLoopbackPreviewOrigin('http://127.0.0.1:3000')).toBe(true);
    expect(isLoopbackPreviewOrigin('https://localhost:5173')).toBe(false);
    expect(isLoopbackPreviewOrigin('http://example.com')).toBe(false);
    expect(isLoopbackPreviewOrigin('http://localhost:5173/path')).toBe(false);
  });

  it('refuses non-loopback origins before opening a window', async () => {
    const createWindow = vi.fn();
    const driver = createPreviewDriver({ createWindow });
    const r = await driver.run({
      sessionId: 's1',
      origin: 'https://evil.example',
      op: 'screenshot',
      args: {},
    });
    expect(r.ok).toBe(false);
    expect(createWindow).not.toHaveBeenCalled();
  });

  it('pins the window to the origin: off-origin requests, navigations and redirects are blocked', async () => {
    const f = fakeWindow();
    const driver = createPreviewDriver({ createWindow: () => f.win });
    await driver.run({ sessionId: 's1', origin: ORIGIN, op: 'navigate', args: { route: '/a' } });
    expect(f.wc.loadURL).toHaveBeenCalledWith('http://localhost:5173/a');
    expect(f.request('https://evil.example/')).toBe(true);
    expect(f.request('https://cdn.example/app.js', 'script')).toBe(false);
    expect(f.request('http://localhost:5173/b')).toBe(false);
    expect(f.navigate('will-navigate', 'https://evil.example/')).toBe(true);
    expect(f.navigate('will-redirect', 'http://localhost:5173/login')).toBe(false);
    expect(f.wc.setWindowOpenHandler).toHaveBeenCalled();
  });

  it('opens the app before acting on a blank window and returns the page URL', async () => {
    const f = fakeWindow();
    const driver = createPreviewDriver({ createWindow: () => f.win });
    const r = await driver.run({
      sessionId: 's1',
      origin: ORIGIN,
      op: 'click',
      args: { target: 'Save' },
    });
    expect(f.wc.loadURL).toHaveBeenCalledWith('http://localhost:5173/');
    expect(r).toMatchObject({ ok: true, op: 'click', url: 'http://localhost:5173/' });
    const code = vi.mocked(f.wc.executeJavaScript).mock.calls[0][0];
    expect(code).toContain('"target":"Save"');
  });

  it('captures screenshots as JPEG base64', async () => {
    const f = fakeWindow();
    f.setUrl('http://localhost:5173/');
    const driver = createPreviewDriver({ createWindow: () => f.win });
    const r = await driver.run({ sessionId: 's1', origin: ORIGIN, op: 'screenshot', args: {} });
    expect(r).toMatchObject({
      ok: true,
      imageBase64: Buffer.from('ABC').toString('base64'),
      data: { mime: 'image/jpeg', width: 1280, height: 800 },
    });
  });

  it('refuses protocol-relative routes and reports failures from the page', async () => {
    const f = fakeWindow();
    f.setUrl('http://localhost:5173/');
    vi.mocked(f.wc.executeJavaScript).mockResolvedValueOnce({ ok: false, error: 'No element' });
    const driver = createPreviewDriver({ createWindow: () => f.win });
    expect(
      (
        await driver.run({
          sessionId: 's1',
          origin: ORIGIN,
          op: 'navigate',
          args: { route: '//evil.example' },
        })
      ).ok,
    ).toBe(false);
    expect(
      await driver.run({
        sessionId: 's1',
        origin: ORIGIN,
        op: 'type',
        args: { target: '#x', text: 'a' },
      }),
    ).toMatchObject({
      ok: false,
      error: 'No element',
    });
  });

  it('close destroys the window and the next op opens a new one', async () => {
    const first = fakeWindow();
    const second = fakeWindow();
    const createWindow = vi.fn().mockReturnValueOnce(first.win).mockReturnValueOnce(second.win);
    const driver = createPreviewDriver({ createWindow });
    await driver.run({
      sessionId: 's1',
      origin: ORIGIN,
      op: 'scroll',
      args: { direction: 'down' },
    });
    await driver.run({ sessionId: 's1', origin: ORIGIN, op: 'close', args: {} });
    expect(first.win.isDestroyed()).toBe(true);
    await driver.run({ sessionId: 's1', origin: ORIGIN, op: 'scroll', args: {} });
    expect(createWindow).toHaveBeenCalledTimes(2);
  });
});

describe('handlePreviewOpMessage', () => {
  it('runs preview ops and replies with the same id; ignores other messages', async () => {
    const run = vi.fn(async () => ({ ok: true, op: 'screenshot' }));
    const reply = vi.fn();
    const channels = { op: 'op', result: 'result' };
    expect(handlePreviewOpMessage({ type: 'other' }, { run }, reply, channels)).toBe(false);
    expect(
      handlePreviewOpMessage(
        { type: 'op', id: 'r1', sessionId: 's1', origin: ORIGIN, op: 'screenshot', args: [] },
        { run },
        reply,
        channels,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    expect(run).toHaveBeenCalledWith({
      sessionId: 's1',
      origin: ORIGIN,
      op: 'screenshot',
      args: {},
    });
    expect(reply).toHaveBeenCalledWith({
      type: 'result',
      id: 'r1',
      result: { ok: true, op: 'screenshot' },
    });
  });
});

describe('closePreviewWindowsWhenUiGone', () => {
  it('closes hidden preview windows once the main window was the last user window', async () => {
    const f = fakeWindow();
    const driver = createPreviewDriver({ createWindow: () => f.win });
    await driver.run({ sessionId: 's1', origin: ORIGIN, op: 'scroll', args: {} });
    const main = { id: 'main' };
    // Main window still open: nothing happens.
    expect(closePreviewWindowsWhenUiGone([main, f.win], driver)).toBe(false);
    expect(f.win.isDestroyed()).toBe(false);
    // Main window closed; only the hidden preview window remains.
    expect(closePreviewWindowsWhenUiGone([f.win], driver)).toBe(true);
    expect(f.win.isDestroyed()).toBe(true);
    expect(closePreviewWindowsWhenUiGone([], driver)).toBe(false);
  });

  describe('port 80 origin', () => {
    it('accepts the canonical port-80 origin and pins to it', async () => {
      expect(isLoopbackPreviewOrigin('http://localhost')).toBe(true);
      const f = fakeWindow();
      const driver = createPreviewDriver({ createWindow: () => f.win });
      const r = await driver.run({
        sessionId: 's1',
        origin: 'http://localhost',
        op: 'navigate',
        args: { route: '/a' },
      });
      expect(r.ok).toBe(true);
      expect(f.wc.loadURL).toHaveBeenCalledWith('http://localhost/a');
      expect(f.request('http://localhost/b')).toBe(false);
      expect(f.request('http://localhost:8080/')).toBe(true);
    });
  });
});
