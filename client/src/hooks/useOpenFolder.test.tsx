import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useOpenFolder, type UseOpenFolderDeps } from './useOpenFolder';

vi.mock('../utils/connection', () => ({
  getApiBase: () => 'http://localhost:3051/api',
  getAuthHeaders: () => ({}),
}));

const project = { id: 'notes', agents: [{ id: 'notes-dev', role: 'dev' }] };

function setup(overrides: Partial<UseOpenFolderDeps> = {}) {
  const deps = {
    refreshAgents: vi.fn(),
    startSession: vi.fn().mockResolvedValue(undefined),
    beforeNavigate: vi.fn(),
    showToast: vi.fn(),
    isAvailable: () => true,
    pick: vi.fn().mockResolvedValue('/Users/me/notes'),
    open: vi.fn().mockResolvedValue({ project, created: true }),
    electronAPI: {},
    ...overrides,
  };
  const { result } = renderHook(() => useOpenFolder(deps));
  return { deps, openFolder: () => result.current };
}

describe('useOpenFolder', () => {
  it.each([true, false])('starts a new dev session when created=%s', async (created) => {
    const { deps, openFolder } = setup({
      open: vi.fn().mockResolvedValue({ project, created }),
    });
    let ok = false;
    await act(async () => {
      ok = await openFolder()();
    });
    expect(ok).toBe(true);
    expect(deps.open).toHaveBeenCalledWith(expect.objectContaining({ path: '/Users/me/notes' }));
    expect(deps.refreshAgents).toHaveBeenCalled();
    expect(deps.beforeNavigate).toHaveBeenCalled();
    expect(deps.startSession).toHaveBeenCalledWith('notes-dev');
  });

  it('does nothing when the picker is cancelled', async () => {
    const { deps, openFolder } = setup({ pick: vi.fn().mockResolvedValue(null) });
    await act(async () => {
      await openFolder()();
    });
    expect(deps.open).not.toHaveBeenCalled();
    expect(deps.startSession).not.toHaveBeenCalled();
    expect(deps.showToast).not.toHaveBeenCalled();
  });

  it('shows an error toast when opening fails', async () => {
    const { deps, openFolder } = setup({
      open: vi.fn().mockRejectedValue(new Error('Folder does not exist')),
    });
    let ok = true;
    await act(async () => {
      ok = await openFolder()();
    });
    expect(ok).toBe(false);
    expect(deps.showToast).toHaveBeenCalledWith('Folder does not exist', 'error');
    expect(deps.startSession).not.toHaveBeenCalled();
  });

  it('dedupes concurrent clicks', async () => {
    let release!: (v: string) => void;
    const pick = vi.fn(() => new Promise<string>((r) => (release = r)));
    const { deps, openFolder } = setup({ pick });
    await act(async () => {
      const first = openFolder()();
      const second = openFolder()();
      expect(await second).toBe(false);
      release('/Users/me/notes');
      expect(await first).toBe(true);
    });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(deps.startSession).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when Open Folder is unavailable', async () => {
    const { deps, openFolder } = setup({ isAvailable: () => false });
    await act(async () => {
      await openFolder()();
    });
    expect(deps.pick).not.toHaveBeenCalled();
  });

  it('uses a typed path without the picker, only where Open Folder is available', async () => {
    const { deps, openFolder } = setup();
    await act(async () => {
      await openFolder()({ path: ' /srv/app ', name: 'App' });
    });
    expect(deps.pick).not.toHaveBeenCalled();
    expect(deps.open).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/srv/app', name: 'App' }),
    );

    const browser = setup({ isAvailable: () => false });
    await act(async () => {
      await browser.openFolder()({ path: '/srv/app' });
    });
    expect(browser.deps.open).not.toHaveBeenCalled();
  });

  it('runs the flow when Electron sends File > Open Folder', async () => {
    let fire: () => void = () => {};
    const unsubscribe = vi.fn();
    const electronAPI = {
      onOpenFolderRequest: vi.fn((cb: () => void) => {
        fire = cb;
        return unsubscribe;
      }),
    };
    const deps = {
      refreshAgents: vi.fn(),
      startSession: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn(),
      isAvailable: () => true,
      pick: vi.fn().mockResolvedValue('/Users/me/notes'),
      open: vi.fn().mockResolvedValue({ project, created: false }),
      electronAPI,
    };
    const { unmount } = renderHook(() => useOpenFolder(deps));
    await act(async () => {
      fire();
    });
    expect(deps.startSession).toHaveBeenCalledWith('notes-dev');
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('opens the started session itself when given openSession, and records the folder', async () => {
    const session = { id: 's-new', project_id: 'notes' };
    const addRecentFolder = vi.fn().mockResolvedValue(true);
    const { deps, openFolder } = setup({
      startSession: vi.fn().mockResolvedValue(session),
      openSession: vi.fn(),
      electronAPI: { addRecentFolder },
    });
    await act(async () => {
      await openFolder()();
    });
    expect(deps.openSession).toHaveBeenCalledWith(session, project, { created: true });
    expect(addRecentFolder).toHaveBeenCalledWith('/Users/me/notes');
  });

  it('reopens the last session for Open Recent, reusing the known project', async () => {
    const last = { id: 's-old', project_id: 'notes' };
    const { deps, openFolder } = setup({
      open: vi.fn().mockResolvedValue({ project, created: false }),
      lastSession: vi.fn().mockResolvedValue(last),
      openSession: vi.fn(),
    });
    await act(async () => {
      await openFolder()({ path: '/Users/me/notes', reopenLast: true });
    });
    expect(deps.open).toHaveBeenCalledWith(expect.objectContaining({ path: '/Users/me/notes' }));
    expect(deps.lastSession).toHaveBeenCalledWith(project);
    expect(deps.openSession).toHaveBeenCalledWith(last, project, { created: false });
    expect(deps.startSession).not.toHaveBeenCalled();
  });

  it('starts a session for Open Recent when the project has none', async () => {
    const fresh = { id: 's-new' };
    const { deps, openFolder } = setup({
      startSession: vi.fn().mockResolvedValue(fresh),
      lastSession: vi.fn().mockResolvedValue(null),
      openSession: vi.fn(),
    });
    await act(async () => {
      await openFolder()({ path: '/Users/me/notes', reopenLast: true });
    });
    expect(deps.startSession).toHaveBeenCalledWith('notes-dev');
    expect(deps.openSession).toHaveBeenCalledWith(fresh, project, { created: true });
  });

  it('runs Open Recent when Electron sends a recent folder', async () => {
    let fire: (folder: string) => void = () => {};
    const electronAPI = {
      onOpenRecentFolderRequest: vi.fn((cb: (folder: string) => void) => {
        fire = cb;
        return vi.fn();
      }),
    };
    const last = { id: 's-old' };
    const { deps } = setup({
      electronAPI,
      lastSession: vi.fn().mockResolvedValue(last),
      openSession: vi.fn(),
    });
    await act(async () => {
      fire('/Users/me/notes');
    });
    expect(deps.pick).not.toHaveBeenCalled();
    expect(deps.openSession).toHaveBeenCalledWith(last, project, { created: false });
  });
});
