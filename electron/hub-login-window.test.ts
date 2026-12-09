import { describe, it, expect, vi, afterEach } from 'vitest';
import { FakeLoginWindow, fakeLoginDeps } from './test/fake-login-window.js';
import {
  createHubLoginWindows,
  isAllowedLoginNavigation,
  HUB_LOGIN_TIMEOUT_MS,
  type LoginWindowLike,
} from './hub-login-window.js';

const HUB = 'https://hub.example.com';

function tokenEvent(win: FakeLoginWindow, origin = HUB, parent: unknown = null) {
  return { sender: { id: win.webContents.id }, senderFrame: { origin, parent } };
}

afterEach(() => vi.useRealTimers());

describe('hub login window', () => {
  it('opens the Hub on its own partition and resolves with the JWT it saves', async () => {
    const { deps, windows, clearPartition } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(`${HUB}/`);
    const win = windows[0];
    expect(win.loaded).toEqual([HUB]);
    expect(win.opts.partition).toMatch(/^hub-login:/);
    expect(win.opts.partition.startsWith('persist:')).toBe(false);

    expect(logins.receiveToken(tokenEvent(win), { token: 'jwt-1', user: {} })).toBe(true);
    await expect(p).resolves.toBe('jwt-1');
    expect(win.closed).toBe(true);
    expect(clearPartition).toHaveBeenCalledWith(win.opts.partition);
  });

  it('gives each sign-in a fresh partition', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const a = logins.signIn(HUB);
    logins.receiveToken(tokenEvent(windows[0]), { token: 't' });
    await a;
    const b = logins.signIn(HUB);
    expect(windows[1].opts.partition).not.toBe(windows[0].opts.partition);
    windows[1].close();
    await expect(b).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('ignores a token from another origin, a subframe, a clear, or another window', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    const win = windows[0];
    expect(
      logins.receiveToken(tokenEvent(win, 'https://accounts.google.com'), { token: 'x' }),
    ).toBe(false);
    expect(logins.receiveToken(tokenEvent(win, HUB, {}), { token: 'x' })).toBe(false);
    expect(logins.receiveToken(tokenEvent(win), null)).toBe(false);
    expect(
      logins.receiveToken(
        { sender: { id: 9999 }, senderFrame: { origin: HUB, parent: null } },
        { token: 'x' },
      ),
    ).toBe(false);
    expect(win.closed).toBe(false);
    win.close();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('closing the window without signing in rejects with cancelled', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    windows[0].close();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
    expect(logins.isOpen(HUB)).toBe(false);
  });

  it('times out, closes the window and forgets it', async () => {
    vi.useFakeTimers();
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    const assertion = expect(p).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(HUB_LOGIN_TIMEOUT_MS);
    await assertion;
    expect(windows[0].closed).toBe(true);
    // A late token after the deadline changes nothing.
    expect(logins.receiveToken(tokenEvent(windows[0]), { token: 'late' })).toBe(false);
  });

  it('refuses a second window for the same Hub and focuses the open one', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    await expect(logins.signIn(`${HUB}/`)).rejects.toMatchObject({ code: 'busy' });
    expect(windows).toHaveLength(1);
    expect(windows[0].focused).toBe(1);
    windows[0].close();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('keeps navigation on the Hub origin and opens every other site externally', async () => {
    const { deps, windows, openExternal } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    const win = windows[0];
    expect(win.navigate('will-navigate', `${HUB}/login?next=/`)).toBe(true);
    // Google refuses OAuth in embedded browsers; no identity provider loads here.
    expect(win.navigate('will-redirect', 'https://accounts.google.com/o/oauth2/auth')).toBe(false);
    expect(openExternal).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/auth');
    expect(win.navigate('will-navigate', 'https://evil.example.net/phish')).toBe(false);
    expect(win.navigate('will-redirect', 'http://hub.example.com/')).toBe(false);
    expect(openExternal).toHaveBeenCalledWith('https://evil.example.net/phish');
    expect(win.navigate('will-navigate', 'file:///etc/passwd')).toBe(false);
    expect(openExternal).not.toHaveBeenCalledWith('file:///etc/passwd');
    expect(win.openHandler?.({ url: 'https://docs.example.com' })).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledWith('https://docs.example.com');
    win.close();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('keeps the window open after an off-origin link so the person can still sign in', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    const win = windows[0];
    expect(win.navigate('will-navigate', 'https://help.example.org/reset')).toBe(false);
    expect(win.closed).toBe(false);
    expect(logins.receiveToken(tokenEvent(win), { token: 'jwt-after' })).toBe(true);
    await expect(p).resolves.toBe('jwt-after');
  });

  it('refuses an invalid URL without opening a window', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    await expect(logins.signIn('ftp://hub')).rejects.toMatchObject({ code: 'invalid_url' });
    expect(windows).toHaveLength(0);
  });

  it('ends the sign-in when the Hub page itself fails to load', async () => {
    const logins = createHubLoginWindows({
      createWindow: (opts) =>
        new FakeLoginWindow(
          opts,
          Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED')),
        ) as unknown as LoginWindowLike,
      openExternal: vi.fn(),
    });
    await expect(logins.signIn(HUB)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('closeAll cancels open sign-ins', async () => {
    const { deps, windows } = fakeLoginDeps();
    const logins = createHubLoginWindows(deps);
    const p = logins.signIn(HUB);
    logins.closeAll();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
    expect(windows[0].closed).toBe(true);
  });
});

describe('isAllowedLoginNavigation', () => {
  it('compares origins, not prefixes', () => {
    expect(isAllowedLoginNavigation('https://hub.example.com.evil.net/', HUB)).toBe(false);
    expect(isAllowedLoginNavigation('https://hub.example.com/x', HUB)).toBe(true);
  });
});
