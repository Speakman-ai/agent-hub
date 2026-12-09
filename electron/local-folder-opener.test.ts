import { describe, expect, it, vi } from 'vitest';
import {
  createLocalFolderOpener,
  keepHubListed,
  type LocalFolderOpenerDeps,
} from './local-folder-opener.js';

const LOCAL = 'http://localhost:3051';
const HUB = 'https://hub.example.com';

function fakeWindow(opts: { failLoad?: boolean; destroyed?: boolean } = {}) {
  return {
    id: 7,
    isDestroyed: () => !!opts.destroyed,
    loadURL: vi.fn(async () => {
      if (opts.failLoad) throw new Error('down');
    }),
  };
}

function setup(overrides: Partial<LocalFolderOpenerDeps> = {}) {
  const switchToLocal = vi.fn(async () => {});
  const deps: LocalFolderOpenerDeps = {
    localUiUrl: () => LOCAL,
    switchToLocal,
    pickFolder: vi.fn(async () => '/Users/me/code/app'),
    localServerUnavailable: () => null,
    ...overrides,
  };
  return { opener: createLocalFolderOpener(deps), switchToLocal };
}

describe('createLocalFolderOpener', () => {
  it('switches the asking window to the local UI and hands it the folder once', async () => {
    const win = fakeWindow();
    const { opener, switchToLocal } = setup();
    await expect(opener.pickAndOpen(win)).resolves.toEqual({
      ok: true,
      path: '/Users/me/code/app',
    });
    expect(switchToLocal).toHaveBeenCalledTimes(1);
    expect(win.loadURL).toHaveBeenCalledWith(LOCAL);
    expect(opener.takePending(win.id)).toBe('/Users/me/code/app');
    expect(opener.takePending(win.id)).toBeNull();
  });

  it('does not hand the folder to another page', async () => {
    const { opener } = setup();
    await opener.pickAndOpen(fakeWindow());
    expect(opener.takePending(8)).toBeNull();
  });

  it('leaves the Hub connection alone when the pick is cancelled', async () => {
    const win = fakeWindow();
    const { opener, switchToLocal } = setup({ pickFolder: async () => null });
    await expect(opener.pickAndOpen(win)).resolves.toMatchObject({ ok: false, cancelled: true });
    expect(switchToLocal).not.toHaveBeenCalled();
    expect(win.loadURL).not.toHaveBeenCalled();
  });

  it('refuses while the local server is down, before asking for a folder', async () => {
    const pickFolder = vi.fn(async () => '/a');
    const { opener, switchToLocal } = setup({
      pickFolder,
      localServerUnavailable: () => 'restarting',
    });
    await expect(opener.pickAndOpen(fakeWindow())).resolves.toEqual({
      ok: false,
      error: 'restarting',
    });
    expect(pickFolder).not.toHaveBeenCalled();
    expect(switchToLocal).not.toHaveBeenCalled();
  });

  it('does not switch when the window closed while the picker was open', async () => {
    const { opener, switchToLocal } = setup();
    await expect(opener.pickAndOpen(fakeWindow({ destroyed: true }))).resolves.toMatchObject({
      ok: false,
    });
    expect(switchToLocal).not.toHaveBeenCalled();
  });

  it('reports a local UI that failed to load and drops its folder', async () => {
    const win = fakeWindow({ failLoad: true });
    const { opener } = setup();
    await expect(opener.pickAndOpen(win)).resolves.toMatchObject({ ok: false });
    expect(opener.takePending(win.id)).toBeNull();
  });
});

describe('keepHubListed', () => {
  const now = () => '2026-12-09T00:00:00.000Z';

  it('adds a Hub only the connection config knew, so the person can switch back', () => {
    const servers = keepHubListed([], { remoteUrl: `${HUB}/`, apiKey: 'k' }, () => 'abc', now);
    expect(servers).toEqual([
      {
        id: 'abc',
        name: 'hub.example.com',
        mode: 'remote',
        color: '#6366f1',
        remote_url: HUB,
        api_key: 'k',
        created_at: now(),
      },
    ]);
  });

  it('leaves the list alone when the Hub is already saved', () => {
    const saved = [{ id: 'x', mode: 'remote', remote_url: `${HUB}/` }];
    expect(keepHubListed(saved, { remoteUrl: HUB }, () => 'abc', now)).toBe(saved);
  });
});
