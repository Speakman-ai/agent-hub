import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/react';
import AppUpdatesCard from './AppUpdatesCard';
import { describeAppUpdateState, selfUpdating } from '../utils/appUpdatesBridge';
import type { AppUpdatesSnapshot } from '../utils/appUpdatesBridge';

function stub(snapshot: AppUpdatesSnapshot, withControls: boolean) {
  const controls = {
    setAutomatic: vi.fn(async (on: boolean) => ({ ...snapshot, automatic: on })),
    restart: vi.fn(async () => true),
    cancelWait: vi.fn(async () => true),
  };
  window.electronAPI = {
    isElectron: true,
    appUpdates: {
      get: vi.fn(async () => snapshot),
      check: vi.fn(async () => ({ ...snapshot, state: { status: 'up-to-date', checkedAt: 1 } })),
      onChange: vi.fn(() => () => {}),
    },
    ...(withControls ? { appUpdateControls: controls } : {}),
  } as any;
  return controls;
}

describe('AppUpdatesCard', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
  });

  it('renders nothing outside a desktop app with auto-update', () => {
    const { container } = render(<AppUpdatesCard />);
    expect(container.innerHTML).toBe('');
  });

  it('shows the version and state, checks on demand and offers Restart', async () => {
    const controls = stub(
      {
        version: '1.4.2',
        automatic: true,
        state: { status: 'ready', version: '1.5.0', note: null },
      },
      true,
    );
    const { getByTestId } = render(<AppUpdatesCard />);
    await waitFor(() => getByTestId('app-updates-card'));
    expect(getByTestId('app-updates-card').textContent).toContain('1.4.2');
    expect(getByTestId('app-updates-state').textContent).toMatch(/1\.5\.0 is ready/);
    fireEvent.click(getByTestId('app-updates-restart'));
    expect(controls.restart).toHaveBeenCalled();
    fireEvent.click(getByTestId('app-updates-automatic'));
    await waitFor(() => expect(controls.setAutomatic).toHaveBeenCalledWith(false));
    fireEvent.click(getByTestId('app-updates-check'));
    await waitFor(() => expect(getByTestId('app-updates-state').textContent).toBe('Up to date.'));
  });

  it('hides the switch and Restart on pages without the controls', async () => {
    stub(
      {
        version: '1.4.2',
        automatic: true,
        state: { status: 'ready', version: '1.5.0', note: null },
      },
      false,
    );
    const { getByTestId, queryByTestId } = render(<AppUpdatesCard />);
    await waitFor(() => getByTestId('app-updates-card'));
    expect(queryByTestId('app-updates-restart')).toBeNull();
    expect(queryByTestId('app-updates-automatic')).toBeNull();
  });

  it('explains why a build does not update itself', async () => {
    stub(
      {
        version: '1.4.2',
        automatic: true,
        state: { status: 'disabled', reason: 'adhoc', message: 'This build is ad hoc signed.' },
      },
      true,
    );
    const { getByTestId, queryByTestId } = render(<AppUpdatesCard />);
    await waitFor(() => getByTestId('app-updates-card'));
    expect(getByTestId('app-updates-state').textContent).toBe('This build is ad hoc signed.');
    expect(queryByTestId('app-updates-check')).toBeNull();
  });
});

describe('AppUpdatesCard across settings pages', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
  });

  it('every open card shows the setting main broadcasts, including a change made elsewhere', async () => {
    let current: AppUpdatesSnapshot = {
      version: '1.4.2',
      automatic: true,
      state: { status: 'up-to-date', checkedAt: 1 },
    };
    const listeners = new Set<(s: AppUpdatesSnapshot) => void>();
    const broadcast = () => listeners.forEach((l) => l(current));
    window.electronAPI = {
      isElectron: true,
      appUpdates: {
        get: vi.fn(async () => current),
        check: vi.fn(async () => current),
        onChange: vi.fn((cb: (s: AppUpdatesSnapshot) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
      },
      appUpdateControls: {
        // Like main: save, broadcast to every page, return the snapshot.
        setAutomatic: vi.fn(async (on: boolean) => {
          current = { ...current, automatic: on };
          broadcast();
          return current;
        }),
        restart: vi.fn(),
        cancelWait: vi.fn(),
      },
    } as any;
    const a = render(<AppUpdatesCard />);
    const b = render(<AppUpdatesCard />);
    const switchOf = (r: typeof a) =>
      r.container.querySelector('[data-testid="app-updates-automatic"]') as HTMLElement;
    await waitFor(() => expect(listeners.size).toBe(2));
    await waitFor(() => expect(switchOf(a)).toBeTruthy());
    await waitFor(() => expect(switchOf(b)).toBeTruthy());
    fireEvent.click(switchOf(a));
    await waitFor(() => expect(switchOf(b).getAttribute('aria-pressed')).toBe('false'));
    expect(switchOf(a).getAttribute('aria-pressed')).toBe('false');
    // Changed from the other page: the first page follows, and its next click turns it back on.
    fireEvent.click(switchOf(b));
    await waitFor(() => expect(switchOf(a).getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(switchOf(a));
    await waitFor(() =>
      expect(window.electronAPI!.appUpdateControls!.setAutomatic).toHaveBeenLastCalledWith(false),
    );
  });
});

describe('app update state copy', () => {
  it('describes each state without dashes', () => {
    const states = [
      { status: 'idle' },
      { status: 'checking' },
      { status: 'up-to-date', checkedAt: 1 },
      { status: 'downloading', version: '2.0.0', percent: 41.6 },
      { status: 'downloading', version: '2.0.0', percent: null },
      { status: 'ready', version: '2.0.0', note: null },
      { status: 'ready', version: '2.0.0', note: null, waitingForTurns: true },
      { status: 'error', message: 'offline', at: 1 },
    ] as const;
    for (const s of states) expect(describeAppUpdateState(s)).not.toMatch(/[–—]/);
    expect(describeAppUpdateState(states[3])).toBe('Downloading 2.0.0 (42%)...');
    expect(describeAppUpdateState(states[6])).toMatch(/when the running turns finish/);
  });

  it('says whether the check or the download failed, and when it retries', () => {
    expect(describeAppUpdateState({ status: 'error', message: 'offline', at: 1 })).toBe(
      'The last check failed: offline',
    );
    expect(
      describeAppUpdateState({
        status: 'error',
        message: 'net::ERR_CONNECTION_RESET',
        at: 1,
        during: 'download',
        retryAt: new Date(2026, 11, 14, 16, 5).getTime(),
      }),
    ).toMatch(/^The download failed: net::ERR_CONNECTION_RESET\. Trying again at .*4.*05.*\.$/);
  });

  it('counts an install as self-updating unless the updater skipped it', () => {
    expect(selfUpdating(null)).toBe(false);
    expect(selfUpdating({ version: '1', automatic: false, state: { status: 'idle' } })).toBe(true);
    expect(
      selfUpdating({
        version: '1',
        automatic: true,
        state: { status: 'disabled', reason: 'x', message: 'x' },
      }),
    ).toBe(false);
  });
});
