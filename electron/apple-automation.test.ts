import { describe, expect, it, vi } from 'vitest';
import {
  APPLE_AUTOMATION_CHANNELS,
  checkAppleAppAccess,
  listAppleAppStatus,
  registerAppleAutomationIpc,
  type AppleAutomationDeps,
  type OsascriptResult,
} from './apple-automation.js';

function makeDeps(over: Partial<AppleAutomationDeps> = {}) {
  let state: Record<string, unknown> | null = null;
  const deps: AppleAutomationDeps = {
    platform: 'darwin',
    runOsascript: vi.fn(
      async (): Promise<OsascriptResult> => ({
        code: 0,
        stdout: '3\n',
        stderr: '',
        timedOut: false,
      }),
    ),
    exists: vi.fn((p: string) => p.startsWith('/System/Applications/')),
    readState: () => state,
    writeState: (s) => {
      state = s;
    },
    now: () => new Date('2026-12-12T00:00:00Z'),
    ...over,
  };
  return deps;
}

function fakeIpc() {
  const handlers = new Map<string, (event: any, ...args: unknown[]) => unknown>();
  return {
    ipcMain: { handle: (ch: string, fn: any) => handlers.set(ch, fn) },
    call: (ch: string, payload?: unknown) => handlers.get(ch)!({ sender: { id: 1 } }, payload),
  };
}

describe('Apple app access', () => {
  it('reports installed apps with unknown permission before any check', () => {
    const deps = makeDeps();
    expect(listAppleAppStatus(deps)).toEqual([
      { app: 'notes', installed: true, permission: 'unknown', checkedAt: null, error: null },
      { app: 'calendar', installed: true, permission: 'unknown', checkedAt: null, error: null },
      { app: 'mail', installed: true, permission: 'unknown', checkedAt: null, error: null },
    ]);
    expect(deps.runOsascript).not.toHaveBeenCalled();
  });

  it('runs the harmless probe and remembers a grant', async () => {
    const deps = makeDeps();
    const status = await checkAppleAppAccess(deps, 'notes');
    expect(deps.runOsascript).toHaveBeenCalledWith(
      'tell application "Notes" to count folders',
      expect.any(Number),
    );
    expect(status).toMatchObject({ permission: 'granted', error: null });
    expect(listAppleAppStatus(deps)[0].permission).toBe('granted');
  });

  it('explains how to re-enable Automation when macOS denied it', async () => {
    const deps = makeDeps({
      runOsascript: vi.fn(async () => ({
        code: 1,
        stdout: '',
        stderr: 'execution error: Not authorized to send Apple events to Mail. (-1743)',
        timedOut: false,
      })),
    });
    const status = await checkAppleAppAccess(deps, 'mail');
    expect(status.permission).toBe('denied');
    expect(status.error).toContain('System Settings > Privacy & Security > Automation');
    expect(status.error).toContain('turn on Mail');
  });

  it('keeps the last known permission when the check times out', async () => {
    const deps = makeDeps();
    await checkAppleAppAccess(deps, 'calendar');
    (deps.runOsascript as any).mockResolvedValueOnce({
      code: null,
      stdout: '',
      stderr: '',
      timedOut: true,
    });
    const status = await checkAppleAppAccess(deps, 'calendar');
    expect(status.permission).toBe('granted');
    expect(status.error).toMatch(/did not answer in time/);
  });

  it('does not call osascript for an app that is not installed', async () => {
    const deps = makeDeps({ exists: () => false });
    const status = await checkAppleAppAccess(deps, 'notes');
    expect(status.installed).toBe(false);
    expect(status.error).toMatch(/not installed/);
    expect(deps.runOsascript).not.toHaveBeenCalled();
  });
});

describe('registerAppleAutomationIpc', () => {
  it('refuses pages other than the local UI', async () => {
    const ipc = fakeIpc();
    const deps = makeDeps();
    registerAppleAutomationIpc({ ipcMain: ipc.ipcMain, isAllowedSender: () => false, deps });
    expect(await ipc.call(APPLE_AUTOMATION_CHANNELS.check, { app: 'notes' })).toMatchObject({
      ok: false,
    });
    expect(deps.runOsascript).not.toHaveBeenCalled();
  });

  it('refuses off macOS and rejects unknown apps', async () => {
    const ipc = fakeIpc();
    const linux = makeDeps({ platform: 'linux' });
    registerAppleAutomationIpc({ ipcMain: ipc.ipcMain, isAllowedSender: () => true, deps: linux });
    expect(await ipc.call(APPLE_AUTOMATION_CHANNELS.status)).toMatchObject({ ok: false });

    const mac = fakeIpc();
    registerAppleAutomationIpc({
      ipcMain: mac.ipcMain,
      isAllowedSender: () => true,
      deps: makeDeps(),
    });
    expect(await mac.call(APPLE_AUTOMATION_CHANNELS.check, { app: 'finder' })).toEqual({
      ok: false,
      error: 'Unknown app.',
    });
  });

  it('shares one in-flight check per app', async () => {
    let release: (r: OsascriptResult) => void = () => {};
    const deps = makeDeps({
      runOsascript: vi.fn(() => new Promise<OsascriptResult>((r) => (release = r))),
    });
    const ipc = fakeIpc();
    registerAppleAutomationIpc({ ipcMain: ipc.ipcMain, isAllowedSender: () => true, deps });
    const a = ipc.call(APPLE_AUTOMATION_CHANNELS.check, { app: 'notes' });
    const b = ipc.call(APPLE_AUTOMATION_CHANNELS.check, { app: 'notes' });
    release({ code: 0, stdout: '', stderr: '', timedOut: false });
    expect(await a).toEqual(await b);
    expect(deps.runOsascript).toHaveBeenCalledTimes(1);
  });
});
