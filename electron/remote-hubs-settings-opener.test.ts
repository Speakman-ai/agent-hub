import { describe, expect, it, vi } from 'vitest';
import {
  createRemoteHubsSettingsOpener,
  OPEN_REMOTE_HUBS_RETRY_MS,
  OPEN_REMOTE_HUBS_SCRIPT,
  openViewScript,
  type SettingsWindowLike,
} from './remote-hubs-settings-opener.js';

const LOCAL = 'http://localhost:3051';

function fakeWindow(url: string) {
  let current = url;
  const win = {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    getURL: () => current,
    executeJavaScript: vi.fn(async () => undefined),
    loadURL: vi.fn(async (u: string) => {
      current = u;
    }),
  } satisfies SettingsWindowLike;
  return win;
}

function setup(mainUrl: string | null, failLoad = false) {
  const main = mainUrl ? fakeWindow(mainUrl) : null;
  const created: Array<ReturnType<typeof fakeWindow>> = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const open = createRemoteHubsSettingsOpener({
    mainWindow: () => main,
    isLocalUi: (url) => url.startsWith(LOCAL),
    localUiUrl: () => LOCAL,
    createLocalWindow: () => {
      const w = fakeWindow('');
      if (failLoad) w.loadURL.mockRejectedValueOnce(new Error('down'));
      created.push(w);
      return w;
    },
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  const fire = () => timers.splice(0).forEach((t) => t.fn());
  return { main, created, timers, open, fire };
}

describe('Remote Hubs settings from the Automation menu', () => {
  it('opens the tab in place when the main window shows the local UI', async () => {
    const t = setup(`${LOCAL}/#/chat`);
    expect(await t.open()).toBe('in-place');
    t.fire();
    expect(t.main!.executeJavaScript).toHaveBeenCalledWith(OPEN_REMOTE_HUBS_SCRIPT);
    expect(t.created).toHaveLength(0);
  });

  it('opens the local UI in its own window from a remote Hub page, after it loads', async () => {
    const t = setup('https://hub.example.com/#/chat?session=s1');
    expect(await t.open()).toBe('local-window');
    // The Hub page is left alone.
    expect(t.main!.loadURL).not.toHaveBeenCalled();
    expect(t.main!.executeJavaScript).not.toHaveBeenCalled();
    const win = t.created[0]!;
    expect(win.loadURL).toHaveBeenCalledWith(LOCAL);
    expect(t.timers.map((x) => x.ms)).toEqual(OPEN_REMOTE_HUBS_RETRY_MS);
    t.fire();
    expect(win.executeJavaScript).toHaveBeenCalledTimes(OPEN_REMOTE_HUBS_RETRY_MS.length);

    // A second press reuses that window.
    expect(await t.open()).toBe('local-window');
    expect(t.created).toHaveLength(1);
  });

  it('dispatches nothing when the local UI does not load', async () => {
    const t = setup('https://hub.example.com/', true);
    expect(await t.open()).toBe('none');
    expect(t.timers).toHaveLength(0);
  });

  it('opens the AI providers tab when asked for it', async () => {
    const t = setup(`${LOCAL}/#/chat`);
    expect(await t.open('settings:ai-providers')).toBe('in-place');
    t.fire();
    expect(t.main!.executeJavaScript).toHaveBeenCalledWith(openViewScript('settings:ai-providers'));
  });
});
