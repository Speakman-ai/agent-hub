import { StrictMode, useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  resetPendingLocalFolderForTests,
  startupView,
  takePendingLocalFolder,
} from './pendingLocalFolder';

/** Main's handoff: the folder is handed out once, then null. */
function oneShotBridge(folder: string) {
  let left: string | null = folder;
  return {
    takePendingLocalFolder: vi.fn(async () => {
      const out = left;
      left = null;
      return out;
    }),
  };
}

function Probe({ api }: { api: any }) {
  const [folder, setFolder] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void takePendingLocalFolder(api).then((f) => {
      if (!cancelled && f) setFolder(f);
    });
    return () => {
      cancelled = true;
    };
  }, [api]);
  return <div data-testid="folder">{folder ?? ''}</div>;
}

describe('takePendingLocalFolder', () => {
  afterEach(() => resetPendingLocalFolderForTests());

  it('survives a StrictMode effect replay: asks main once, the replay still gets the folder', async () => {
    const api = oneShotBridge('/Users/me/app');
    render(
      <StrictMode>
        <Probe api={api} />
      </StrictMode>,
    );
    expect((await screen.findByText('/Users/me/app')).textContent).toBe('/Users/me/app');
    expect(api.takePendingLocalFolder).toHaveBeenCalledTimes(1);
  });

  it('is null without the desktop bridge or when nothing is waiting', async () => {
    await expect(takePendingLocalFolder(undefined)).resolves.toBeNull();
    resetPendingLocalFolderForTests();
    await expect(
      takePendingLocalFolder({ takePendingLocalFolder: async () => null } as any),
    ).resolves.toBeNull();
    resetPendingLocalFolderForTests();
    await expect(
      takePendingLocalFolder({
        takePendingLocalFolder: async () => {
          throw new Error('ipc');
        },
      } as any),
    ).resolves.toBeNull();
  });
});

describe('startupView', () => {
  it('imports the pending folder on an empty local server instead of setup or the first-run wizard', () => {
    expect(
      startupView({
        pendingFolder: '/Users/me/app',
        desktopSetupFirst: true,
        firstRun: true,
        hasAnyAiCredentials: true,
      }),
    ).toBe('import-folder');
  });

  it('keeps the usual startup without a pending folder', () => {
    const base = { pendingFolder: null, hasAnyAiCredentials: true };
    expect(startupView({ ...base, desktopSetupFirst: true, firstRun: true })).toBe('desktop-setup');
    expect(startupView({ ...base, desktopSetupFirst: false, firstRun: true })).toBe(
      'adaptive-wizard',
    );
    expect(
      startupView({
        ...base,
        desktopSetupFirst: false,
        firstRun: true,
        hasAnyAiCredentials: false,
      }),
    ).toBeNull();
    expect(startupView({ ...base, desktopSetupFirst: false, firstRun: false })).toBeNull();
  });
});
