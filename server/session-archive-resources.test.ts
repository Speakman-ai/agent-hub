import { describe, expect, it, vi } from 'vitest';

vi.mock('./browser.js', () => ({ closeBrowserSession: vi.fn(async () => undefined) }));
const sidebars = vi.hoisted(() => ({ closeSidebars: vi.fn((_args: unknown) => [] as string[]) }));
vi.mock('./session-sidebar.js', () => sidebars);
const bash = vi.hoisted(() => ({
  clearEphemeralBackgroundBash: vi.fn((_id: string) => undefined),
}));
vi.mock('./ephemeral-background-bash.js', () => bash);

const { closeSessionBrowsers, releaseArchivedSessionResources } =
  await import('./session-archive-resources.js');
const { scriptBrowserRegistryId } = await import('./browser-screencast-target.js');

function deps() {
  return {
    stmts: {} as never,
    activeProcesses: new Map() as never,
    backgroundShellRuntime: { stopBySessionId: vi.fn(async (_id: string) => undefined) },
    backgroundShellWatcher: { forgetSession: vi.fn((_id: string) => undefined) },
    disposeSessionEnv: vi.fn(async (_id: string) => undefined),
    closeBrowser: vi.fn(async (_id: string) => undefined),
  };
}

describe('releaseArchivedSessionResources', () => {
  it('closes both browsers, stops shells, disposes the environment and archives the SideBar', async () => {
    const d = deps();
    await releaseArchivedSessionResources(d, 's1');
    expect(d.closeBrowser.mock.calls.map((c) => c[0])).toEqual([
      's1',
      scriptBrowserRegistryId('s1'),
    ]);
    expect(bash.clearEphemeralBackgroundBash).toHaveBeenCalledWith('s1');
    expect(d.backgroundShellWatcher.forgetSession).toHaveBeenCalledWith('s1');
    expect(d.backgroundShellRuntime.stopBySessionId).toHaveBeenCalledWith('s1');
    expect(d.disposeSessionEnv).toHaveBeenCalledWith('s1');
    expect(sidebars.closeSidebars).toHaveBeenCalledWith(
      expect.objectContaining({ parentId: 's1' }),
    );
  });

  it('keeps going when one part fails', async () => {
    const d = deps();
    d.closeBrowser.mockRejectedValue(new Error('chromium gone'));
    d.backgroundShellRuntime.stopBySessionId.mockRejectedValue(new Error('no such shell'));
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(releaseArchivedSessionResources(d, 's2')).resolves.toBeUndefined();
    expect(d.disposeSessionEnv).toHaveBeenCalledWith('s2');
    expect(sidebars.closeSidebars).toHaveBeenCalledWith(
      expect.objectContaining({ parentId: 's2' }),
    );
    quiet.mockRestore();
  });

  it('closeSessionBrowsers never rejects', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      closeSessionBrowsers('s3', async () => {
        throw new Error('boom');
      }),
    ).resolves.toBeUndefined();
    quiet.mockRestore();
  });
});
