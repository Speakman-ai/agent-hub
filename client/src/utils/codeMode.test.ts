import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  codeModeAvailable,
  isDesktopLocalUi,
  localSessionWorktreePending,
  openLocalSessionInCodeMode,
  openPressedLocalForward,
  opensLocalSessionsInCodeMode,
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

  it('opens a new worktree session with no worktree yet straight into Code mode', async () => {
    (window as any).electronAPI = { openCodeMode: vi.fn(), codeModeLocalUi: true };
    const pending = { id: 'w1', project_id: 'app', use_worktree: 1, worktree_path: null };
    const d = deps({ codeMode: opensLocalSessionsInCodeMode(pending) });
    await expect(routeNewLocalSession(pending, d)).resolves.toBe('code-mode');
    expect(d.openCodeMode).toHaveBeenCalledWith(pending);
    expect(d.openChat).not.toHaveBeenCalled();
  });

  it('falls back to the chat view with the reason when its worktree cannot be made', async () => {
    const pending = { id: 'w1', project_id: 'app', use_worktree: 1, worktree_path: null };
    const error = 'The session worktree could not be created: fatal: unable to access origin';
    const d = deps({ openCodeMode: vi.fn(async () => error) });
    await expect(routeNewLocalSession(pending, d)).resolves.toBe('chat');
    expect(d.openChat).toHaveBeenCalledWith(pending, error);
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
    // A worktree session still waiting for its worktree opens too; the local server makes it.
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
    // No worktree yet: opening Code mode makes it.
    expect(codeModeAvailable({ ...local, worktree_path: null })).toBe(true);
    expect(codeModeAvailable({ ...local, worktree_path: null, sidebar_parent_id: 'p' })).toBe(
      false,
    );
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

describe('localSessionWorktreePending', () => {
  it('is true only for a local session that still needs its worktree', () => {
    const pending = { id: 'w1', use_worktree: 1, worktree_path: null };
    expect(localSessionWorktreePending(pending)).toBe(true);
    expect(localSessionWorktreePending({ ...pending, worktree_path: '/ws/w1' })).toBe(false);
    expect(localSessionWorktreePending({ ...pending, use_worktree: 0 })).toBe(false);
    expect(localSessionWorktreePending({ ...pending, sidebar_parent_id: 'p' })).toBe(false);
    expect(localSessionWorktreePending({ ...pending, runner_kind: 'desktop' })).toBe(false);
    expect(localSessionWorktreePending(null)).toBe(false);
  });
});

describe('openPressedLocalForward', () => {
  const STARTED = { agentId: 'ada', sessionId: 's-9', projectId: 'acme', machineId: 'mac-1' };
  const SESSION_9 = {
    id: 's-9',
    project_id: 'acme',
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
  };

  it('opens the forwarded session through the New local session path', async () => {
    (window as any).electronAPI = { openCodeMode: vi.fn(), desktopRunnerMachineId: 'mac-1' };
    const d = deps();
    const result = openPressedLocalForward(STARTED, (_agentId, session) =>
      routeNewLocalSession(session, d),
    );
    await expect(result).resolves.toBe('code-mode');
    expect(d.openCodeMode).toHaveBeenCalledWith(SESSION_9);
    expect(d.showInSidebar).toHaveBeenCalledWith(SESSION_9);
    expect(d.openChat).not.toHaveBeenCalled();
  });

  it('falls back to the chat view with the reason when the editor cannot start', async () => {
    (window as any).electronAPI = { openCodeMode: vi.fn(), desktopRunnerMachineId: 'mac-1' };
    const d = deps({ openCodeMode: vi.fn(async () => 'Could not download the code editor') });
    const openLocal = vi.fn((_agentId: string, session: any) => routeNewLocalSession(session, d));
    await expect(openPressedLocalForward(STARTED, openLocal)).resolves.toBe('chat');
    expect(openLocal).toHaveBeenCalledWith('ada', SESSION_9);
    expect(d.openChat).toHaveBeenCalledWith(SESSION_9, 'Could not download the code editor');
  });

  it('does nothing in a plain browser', () => {
    const openLocal = vi.fn();
    expect(openPressedLocalForward(STARTED, openLocal)).toBeNull();
    expect(openLocal).not.toHaveBeenCalled();
  });

  it('does nothing in an older desktop app without the Code mode bridge', () => {
    (window as any).electronAPI = { desktopRunnerMachineId: 'mac-1' };
    const openLocal = vi.fn();
    expect(openPressedLocalForward(STARTED, openLocal)).toBeNull();
    expect(openLocal).not.toHaveBeenCalled();
  });
});
