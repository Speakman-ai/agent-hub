import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  LOCAL_SESSION_LABEL,
  LOCAL_SESSION_PICK_LABEL,
  currentHubUrl,
  RUNNER_CREATE_ATTEMPTS,
  localSessionBridge,
  openRunnerSessionWithRetry,
  useLocalSessionLauncher,
} from './LocalSessionAction';
import { isLocalBundledDeployment } from '../utils/auth';

(vi as any).mock('../utils/auth.js', () => ({
  isLocalBundledDeployment: vi.fn(() => false),
}));

const PROJECT = { id: 'acme', name: 'Acme' };

function Harness({ bridge }: { bridge: any }) {
  const launcher = useLocalSessionLauncher(bridge);
  if (!launcher) return <div data-testid="no-launcher" />;
  return (
    <div>
      {launcher.renderAction('acme-dev', PROJECT)}
      {launcher.renderFeedback('acme-dev')}
    </div>
  );
}

function makeBridge(over: Record<string, unknown> = {}) {
  return {
    startLocalSession: vi.fn(async () => ({ ok: true, sessionId: 's1', windowReused: false })),
    localSessionStatus: vi.fn(
      async (): Promise<{ linked: boolean; folderName?: string }> => ({
        linked: false,
      }),
    ),
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  delete (window as any).electronAPI;
  (isLocalBundledDeployment as any).mockReturnValue(false);
});

describe('localSessionBridge', () => {
  it('is null in a plain browser and when the bridge lacks startLocalSession', () => {
    expect(localSessionBridge()).toBeNull();
    (window as any).electronAPI = { isElectron: true };
    expect(localSessionBridge()).toBeNull();
  });

  it('returns the bridge on a remote Hub page in Electron', () => {
    const bridge = makeBridge();
    (window as any).electronAPI = bridge;
    expect(localSessionBridge()).toBe(bridge);
  });

  it('is null in the local UI even if a bridge is present', () => {
    (window as any).electronAPI = makeBridge();
    (isLocalBundledDeployment as any).mockReturnValue(true);
    expect(localSessionBridge()).toBeNull();
  });
});

describe('currentHubUrl', () => {
  it('is the page origin for a same-origin API', () => {
    expect(currentHubUrl()).toBe(window.location.origin);
  });
});

describe('useLocalSessionLauncher', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('renders nothing without a bridge', () => {
    render(<Harness bridge={null} />);
    expect(screen.getByTestId('no-launcher')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('labels the button for an unlinked project, asking once per project', async () => {
    const bridge = makeBridge();
    render(<Harness bridge={bridge} />);
    await waitFor(() => expect(bridge.localSessionStatus).toHaveBeenCalledTimes(1));
    expect(bridge.localSessionStatus).toHaveBeenCalledWith({
      hubUrl: window.location.origin,
      projectId: 'acme',
    });
    expect(screen.getByRole('button', { name: LOCAL_SESSION_PICK_LABEL })).toBeInTheDocument();
  });

  it('labels the button for a linked project', async () => {
    const bridge = makeBridge({
      localSessionStatus: vi.fn(async () => ({ linked: true, folderName: 'acme' })),
    });
    render(<Harness bridge={bridge} />);
    expect(await screen.findByRole('button', { name: LOCAL_SESSION_LABEL })).toBeInTheDocument();
  });

  it('shows a busy state, then refreshes the link status after a start', async () => {
    const pending = deferred<any>();
    const bridge = makeBridge({ startLocalSession: vi.fn(() => pending.promise) });
    render(<Harness bridge={bridge} />);
    const button = await screen.findByRole('button', { name: LOCAL_SESSION_PICK_LABEL });
    fireEvent.click(button);
    expect(bridge.startLocalSession).toHaveBeenCalledWith({
      hubUrl: window.location.origin,
      projectId: 'acme',
      agentId: 'acme-dev',
      projectName: 'Acme',
    });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');

    bridge.localSessionStatus.mockResolvedValue({ linked: true, folderName: 'acme' });
    await act(async () => pending.resolve({ ok: true, sessionId: 's1', windowReused: false }));
    expect(await screen.findByRole('button', { name: LOCAL_SESSION_LABEL })).not.toBeDisabled();
    expect(bridge.localSessionStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an error inline until dismissed, and clears it on the next attempt', async () => {
    const bridge = makeBridge({
      startLocalSession: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, error: 'This app is not signed in.' })
        .mockResolvedValueOnce({ ok: false, error: 'Still not signed in.' })
        .mockImplementationOnce(() => new Promise(() => {})),
    });
    render(<Harness bridge={bridge} />);
    const button = await screen.findByRole('button', { name: LOCAL_SESSION_PICK_LABEL });

    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toContain('This app is not signed in.');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toContain('Still not signed in.');
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('shows clone progress for the starting project while busy, then clears it', async () => {
    const pending = deferred<any>();
    let emit: (data: { projectId: string; message: string }) => void = () => {};
    const off = vi.fn();
    const bridge = makeBridge({
      startLocalSession: vi.fn(() => pending.promise),
      onLocalSessionProgress: vi.fn((cb: typeof emit) => {
        emit = cb;
        return off;
      }),
    });
    const { unmount } = render(<Harness bridge={bridge} />);
    fireEvent.click(await screen.findByRole('button', { name: LOCAL_SESSION_PICK_LABEL }));

    act(() => emit({ projectId: 'other', message: 'Receiving objects: 10%' }));
    expect(screen.queryByTestId('session-new-local-progress-acme-dev')).toBeNull();
    act(() => emit({ projectId: 'acme', message: 'Receiving objects: 42%' }));
    expect(screen.getByRole('status').textContent).toContain('Receiving objects: 42%');

    await act(async () =>
      pending.resolve({ ok: false, error: 'Could not clone: repository not found' }),
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect((await screen.findByRole('alert')).textContent).toContain('repository not found');
    unmount();
    expect(off).toHaveBeenCalled();
  });

  it('stays quiet when the user cancels the folder picker', async () => {
    const bridge = makeBridge({
      startLocalSession: vi.fn(async () => ({
        ok: false,
        cancelled: true,
        error: 'No folder was chosen.',
      })),
    });
    render(<Harness bridge={bridge} />);
    fireEvent.click(await screen.findByRole('button', { name: LOCAL_SESSION_PICK_LABEL }));
    await waitFor(() => expect(bridge.startLocalSession).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: LOCAL_SESSION_PICK_LABEL })).not.toBeDisabled(),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('same-window desktop-run sessions', () => {
  function RunnerHarness({ bridge, open }: { bridge: any; open: any }) {
    const launcher = useLocalSessionLauncher(bridge, { openRunnerSession: open });
    if (!launcher) return null;
    return (
      <div>
        {launcher.renderAction('acme-dev', PROJECT)}
        {launcher.renderFeedback('acme-dev')}
      </div>
    );
  }

  it('links a folder through the bridge, then opens a cloud session on this machine', async () => {
    const bridge: any = makeBridge({
      prepareLocalSession: vi.fn(async () => ({
        ok: true,
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        folderName: 'acme',
      })),
    });
    const open = vi.fn(async () => undefined);
    render(<RunnerHarness bridge={bridge} open={open} />);
    fireEvent.click(await screen.findByTestId('session-new-local-acme-dev'));
    await waitFor(() => expect(open).toHaveBeenCalledWith('acme-dev', 'mac-1'));
    expect(bridge.prepareLocalSession).toHaveBeenCalledWith({
      hubUrl: currentHubUrl(),
      projectId: 'acme',
      agentId: 'acme-dev',
      projectName: 'Acme',
    });
    expect(bridge.startLocalSession).not.toHaveBeenCalled();
  });

  it('shows the error when the Hub refuses the session', async () => {
    const bridge = makeBridge({
      prepareLocalSession: vi.fn(async () => ({
        ok: true,
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        folderName: 'acme',
      })),
    });
    const open = vi.fn(async () => {
      throw Object.assign(new Error('Only a signed-in user can start a session'), { status: 403 });
    });
    render(<RunnerHarness bridge={bridge} open={open} />);
    fireEvent.click(await screen.findByTestId('session-new-local-acme-dev'));
    expect((await screen.findByTestId('session-new-local-error-acme-dev')).textContent).toMatch(
      /signed-in user/,
    );
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('openRunnerSessionWithRetry', () => {
  it('retries a 409 while the Hub learns about the folder, and gives up after the limit', async () => {
    const wait = vi.fn(async () => {});
    const conflict = () => Object.assign(new Error('not connected'), { status: 409 });
    const open = vi.fn().mockRejectedValueOnce(conflict()).mockResolvedValueOnce(undefined);
    await openRunnerSessionWithRetry(open, 'a', 'm', wait);
    expect(open).toHaveBeenCalledTimes(2);

    const never = vi.fn().mockRejectedValue(conflict());
    await expect(openRunnerSessionWithRetry(never, 'a', 'm', wait)).rejects.toThrow(
      'not connected',
    );
    expect(never).toHaveBeenCalledTimes(RUNNER_CREATE_ATTEMPTS);
  });
});
