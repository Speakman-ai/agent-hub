import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  codeModeAvailable,
  isDesktopLocalUi,
  openLocalSessionInCodeMode,
  opensLocalSessionsInCodeMode,
  prepareLocalSessionFolder,
  routeNewLocalSession,
} from './codeMode';

const SESSION = { id: 's-1', project_id: 'acme', runner_kind: 'desktop' };

function deps(overrides: Partial<Parameters<typeof routeNewLocalSession>[1]> = {}) {
  return {
    codeMode: true,
    showInSidebar: vi.fn(),
    openCodeMode: vi.fn(async () => null as string | null),
    openChat: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  delete (window as any).electronAPI;
});

describe('routeNewLocalSession', () => {
  it('opens Code mode and keeps the main window off the chat view', async () => {
    const d = deps();
    await expect(routeNewLocalSession(SESSION, d)).resolves.toBe('code-mode');
    expect(d.showInSidebar).toHaveBeenCalledWith(SESSION);
    expect(d.openCodeMode).toHaveBeenCalledWith(SESSION);
    expect(d.openChat).not.toHaveBeenCalled();
  });

  it('falls back to the chat view with the reason when Code mode cannot start', async () => {
    const d = deps({ openCodeMode: vi.fn(async () => 'Could not download the code editor') });
    await expect(routeNewLocalSession(SESSION, d)).resolves.toBe('chat');
    expect(d.openChat).toHaveBeenCalledWith(SESSION, 'Could not download the code editor');
  });

  it('prepares the session folder first, then opens Code mode on the prepared session', async () => {
    const ready = { ...SESSION, worktree_path: '/ws/s-1' };
    const d = deps({ prepare: vi.fn(async () => ({ session: ready })) });
    await expect(routeNewLocalSession(SESSION, d)).resolves.toBe('code-mode');
    expect(d.showInSidebar).toHaveBeenCalledWith(SESSION);
    expect(d.openCodeMode).toHaveBeenCalledWith(ready);
  });

  it('falls back to the chat view when the folder cannot be prepared', async () => {
    const d = deps({ prepare: vi.fn(async () => ({ error: 'clone failed' })) });
    await expect(routeNewLocalSession(SESSION, d)).resolves.toBe('chat');
    expect(d.openCodeMode).not.toHaveBeenCalled();
    expect(d.openChat).toHaveBeenCalledWith(SESSION, 'clone failed');
    const thrown = deps({ prepare: vi.fn(async () => Promise.reject(new Error('offline'))) });
    await routeNewLocalSession(SESSION, thrown);
    expect(thrown.openChat).toHaveBeenCalledWith(SESSION, 'offline');
  });

  it('opens the chat view as before when this desktop app has no Code mode', async () => {
    const d = deps({ codeMode: false });
    await expect(routeNewLocalSession(SESSION, d)).resolves.toBe('chat');
    expect(d.openChat).toHaveBeenCalledWith(SESSION);
    expect(d.openCodeMode).not.toHaveBeenCalled();
    expect(d.showInSidebar).not.toHaveBeenCalled();
  });
});

describe('opensLocalSessionsInCodeMode', () => {
  it('is true only when the desktop bridge offers openCodeMode', () => {
    expect(opensLocalSessionsInCodeMode()).toBe(false);
    (window as any).electronAPI = { prepareLocalSession: vi.fn() };
    expect(opensLocalSessionsInCodeMode()).toBe(false);
    (window as any).electronAPI = { openCodeMode: vi.fn() };
    expect(opensLocalSessionsInCodeMode()).toBe(true);
  });

  it('on the local UI, is true for every new session of a code project', () => {
    (window as any).electronAPI = { openCodeMode: vi.fn(), codeModeLocalUi: true };
    const inPlace = { id: 'l1', project_id: 'notes', use_worktree: 0, worktree_path: null };
    expect(opensLocalSessionsInCodeMode(inPlace)).toBe(true);
    // A worktree session still waiting for its worktree opens too; it is prepared first.
    expect(opensLocalSessionsInCodeMode({ ...inPlace, use_worktree: 1 })).toBe(true);
    expect(opensLocalSessionsInCodeMode({ ...inPlace, worktree_path: '/ws/l1' })).toBe(true);
    expect(opensLocalSessionsInCodeMode(inPlace, { workflowProject: true })).toBe(false);
    expect(opensLocalSessionsInCodeMode({ ...inPlace, sidebar_parent_id: 'p' })).toBe(false);
    expect(opensLocalSessionsInCodeMode()).toBe(false);
  });

  it('is false in a plain browser, even for a session that works in place', () => {
    expect(opensLocalSessionsInCodeMode({ id: 'l1', use_worktree: 0 })).toBe(false);
  });
});

describe('openLocalSessionInCodeMode', () => {
  it('asks for the chat tab and waits for the editor; a retry asks again', async () => {
    const openCodeMode = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'offline' })
      .mockResolvedValueOnce({ ok: true });
    (window as any).electronAPI = { openCodeMode };
    await expect(openLocalSessionInCodeMode(SESSION, 'acme')).resolves.toBe('offline');
    await expect(openLocalSessionInCodeMode(SESSION, 'acme')).resolves.toBeNull();
    expect(openCodeMode).toHaveBeenCalledTimes(2);
    expect(openCodeMode.mock.calls[0][0]).toMatchObject({
      projectId: 'acme',
      sessionId: 's-1',
      tab: 'chat',
      waitForEditor: true,
    });
  });
});

describe('codeModeAvailable', () => {
  const local = { id: 'l1', project_id: 'acme', runner_kind: null, worktree_path: '/ws/l1' };
  const desktop = {
    id: 'd1',
    project_id: 'acme',
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
  };

  it('shows the action for a local-server worktree session on the local UI', () => {
    (window as any).electronAPI = { openCodeMode: vi.fn(), codeModeLocalUi: true };
    expect(isDesktopLocalUi()).toBe(true);
    expect(codeModeAvailable(local)).toBe(true);
    expect(codeModeAvailable({ ...local, worktree_path: null })).toBe(false);
    expect(codeModeAvailable(desktop)).toBe(false);
  });

  it('shows the action for a desktop-run session on this machine', () => {
    (window as any).electronAPI = { openCodeMode: vi.fn(), desktopRunnerMachineId: 'mac-1' };
    expect(codeModeAvailable(desktop)).toBe(true);
    expect(codeModeAvailable({ ...desktop, runner_machine_id: 'mac-2' })).toBe(false);
    expect(codeModeAvailable(local)).toBe(false);
  });

  it('hides it in a plain browser', () => {
    expect(codeModeAvailable(local)).toBe(false);
    expect(codeModeAvailable(desktop)).toBe(false);
  });
});

describe('prepareLocalSessionFolder', () => {
  const pending = {
    id: 'w1',
    project_id: 'app',
    use_worktree: 1,
    worktree_path: null as string | null,
  };

  it('creates the worktree of a session that needs one', async () => {
    const ensure = vi.fn(async () => ({ session: { worktree_path: '/ws/w1' } }));
    await expect(prepareLocalSessionFolder(pending, ensure)).resolves.toEqual({
      session: { ...pending, worktree_path: '/ws/w1' },
    });
    expect(ensure).toHaveBeenCalledWith('w1');
  });

  it('leaves sessions that work in place or have a worktree alone', async () => {
    const ensure = vi.fn();
    const inPlace = { ...pending, use_worktree: 0 };
    await expect(prepareLocalSessionFolder(inPlace, ensure)).resolves.toEqual({ session: inPlace });
    const ready = { ...pending, worktree_path: '/ws/w1' };
    await expect(prepareLocalSessionFolder(ready, ensure)).resolves.toEqual({ session: ready });
    expect(ensure).not.toHaveBeenCalled();
  });

  it('reports a failed or empty ensure', async () => {
    await expect(
      prepareLocalSessionFolder(pending, async () => {
        throw new Error('clone failed');
      }),
    ).resolves.toEqual({ error: 'The session worktree could not be prepared: clone failed' });
    await expect(
      prepareLocalSessionFolder(pending, async () => ({ session: {} })),
    ).resolves.toEqual({ error: 'The session worktree could not be prepared.' });
  });
});
