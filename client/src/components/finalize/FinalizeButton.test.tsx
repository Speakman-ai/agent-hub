import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useRef } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

(vi as any).mock('../../utils/api.js', () => ({
  api: {
    startFinalizeRun: vi.fn(),
    startFinalizeRunForSession: vi.fn(),
    pushFinalizeRun: vi.fn(),
    pushSessionToGithub: vi.fn(),
    cancelFinalizeRun: vi.fn(),
    getSessionWorktreeChanges: vi.fn().mockResolvedValue({ committable: true }),
    moveSessionToHub: vi.fn(),
  },
}));

(vi as any).mock('../../utils/connection.js', () => ({
  getApiBase: () => '/api',
  getAuthHeaders: () => ({}),
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

(vi as any).mock('../../hooks/useFinalizeRun.js', async () => {
  const actual = await vi.importActual('../../hooks/useFinalizeRun.js');
  return {
    ...actual,
    useFinalizeRun: vi.fn(),
  };
});

import FinalizeButton, {
  MOVE_TO_HUB_LABEL,
  MOVE_TO_HUB_TOOLTIP,
  moveSessionToHubWithPrompts,
  pushConfirmMessage,
  PUSH_NEEDS_FINALIZE_HINT,
} from './FinalizeButton';
import { OPEN_SESSION_EVENT } from '@shared/utils/correctionCheck';
import { api } from '../../utils/api';
import { useFinalizeRun } from '../../hooks/useFinalizeRun';
import { useCodeViewHeld } from '../codeview/useWorkbenchRect';
import { useWorkbenchOverlays } from '../codeview/workbenchOverlay';

function WorkbenchHoldProbe() {
  const slot = useRef<HTMLDivElement>(null);
  useWorkbenchOverlays(true, slot);
  return (
    <div ref={slot} data-testid="workbench-held">
      {String(useCodeViewHeld())}
    </div>
  );
}

const setHookState = (state: any) => {
  (useFinalizeRun as any).mockReturnValue({
    run: null,
    steps: [],
    phases: null,
    phase: null,
    status: null,
    isActive: false,
    isPaused: false,
    isTerminal: false,
    activeSeconds: null,
    wallSeconds: null,
    loadError: null,
    ...state,
  });
};

const baseProps = {
  projectId: 'proj-1',
  cardId: 'card-1',
  sessionId: 'session-1',
  branchLabel: 'feature/x',
  pendingChanges: { branch: 'feature/x', hasUncommitted: false, hasUnpushed: true },
};

describe('FinalizeButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (fetchMock as any).mockResolvedValue({
      ok: true,
      json: async () => ({ connected: true }) as any,
    });
    setHookState({});
    // Re-establish the default worktree response — `clearAllMocks` wipes
    // call history but NOT implementations, so a per-test override (e.g. the
    // staleness specs that inject a `headSha`) would otherwise leak forward.
    (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: true });
    (api.startFinalizeRun as any).mockResolvedValue({
      run_id: 'run-1',
      status: 'queued',
      reused: false,
    });
    (api.cancelFinalizeRun as any).mockResolvedValue({ ok: true, status: 'cancelled' } as any);
  });

  it('does not render Discard on the Finalize strip (it lives in the Actions menu)', () => {
    render(<FinalizeButton {...baseProps} />);
    expect(screen.queryByTestId('discard-changes-button')).not.toBeInTheDocument();
  });

  it('renders a single enabled "Finalize" button when idle', () => {
    render(<FinalizeButton {...baseProps} />);
    const finalize = screen.getByTestId('finalize-button');
    expect(finalize!).toBeInTheDocument();
    expect(finalize!).not.toBeDisabled();
    expect(finalize!).toHaveTextContent('Finalize');
    // The split "Run Tests" / "Reviewer" buttons are gone.
    expect(screen.queryByTestId('finalize-run-tests-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('finalize-reviewer-button')).not.toBeInTheDocument();
  });

  it('starts a full run when "Finalize" is clicked', async () => {
    render(<FinalizeButton {...baseProps} />);
    fireEvent.click(screen.getByTestId('finalize-button' as any) as any);
    await waitFor(() => {
      expect(api.startFinalizeRun).toHaveBeenCalledWith('proj-1', 'card-1', { mode: 'full' });
    });
  });

  it('calls startFinalizeRunForSession with mode=full when cardId is missing', async () => {
    (api.startFinalizeRunForSession as any).mockResolvedValue({
      run_id: 'run-1',
      status: 'queued',
      reused: false,
      card_id: 'card-new',
      card_created: true,
    });
    render(<FinalizeButton {...baseProps} cardId={null} />);
    fireEvent.click(screen.getByTestId('finalize-button' as any) as any);
    await waitFor(() => {
      expect(api.startFinalizeRunForSession).toHaveBeenCalledWith('proj-1', 'session-1', {
        mode: 'full',
      });
    });
    expect(api.startFinalizeRun).not.toHaveBeenCalled();
  });

  it('disables the trigger optimistically as soon as a click fires', async () => {
    let resolveStart: any;
    (api.startFinalizeRun as any).mockImplementation(
      () =>
        new Promise((resolve: any) => {
          resolveStart = resolve;
        }),
    );
    render(<FinalizeButton {...baseProps} />);
    const finalize = screen.getByTestId('finalize-button');
    expect(finalize!).not.toBeDisabled();
    fireEvent.click(finalize as any);
    await waitFor(() => {
      expect(finalize!).toBeDisabled();
    });
    // It flips to its Stop label during the optimistic window, but stays
    // disabled until the run row (with an id) lands.
    expect(finalize!).toHaveTextContent('Stop Finalize');
    resolveStart?.({ run_id: 'run-1', status: 'queued', reused: false });
  });

  it('turns the button into an enabled "Stop Finalize" while a run is in flight', () => {
    setHookState({
      run: { id: 'run-99', status: 'running', phase: 'tasks', mode: 'full' },
      status: 'running',
      phase: 'tasks',
      isActive: true,
      isTerminal: false,
      activeSeconds: 42,
    });
    render(<FinalizeButton {...baseProps} />);
    const finalize = screen.getByTestId('finalize-button');
    expect(finalize!).toHaveTextContent('Stop Finalize');
    expect(finalize!).not.toBeDisabled();
    expect(screen.queryByTestId('finalize-code-changes-cancel')).not.toBeInTheDocument();
  });

  it('lights up Stop for a review-phase full run too', () => {
    setHookState({
      run: { id: 'run-99', status: 'reviewing', phase: 'review', mode: 'full' },
      status: 'reviewing',
      phase: 'review',
      isActive: true,
      isTerminal: false,
    });
    render(<FinalizeButton {...baseProps} />);
    const finalize = screen.getByTestId('finalize-button');
    expect(finalize!).toHaveTextContent('Stop Finalize');
    expect(finalize!).not.toBeDisabled();
  });

  it('does NOT show "Finalized" when only checks passed (one phase)', () => {
    setHookState({
      phases: {
        checks: {
          run_id: 'r1',
          status: 'ready_to_push',
          mode: 'checks',
          validated_head_sha: 'sha1',
        },
        review: null,
      },
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-button')).toHaveTextContent('Finalize');
    expect(screen.getByTestId('finalize-button')).not.toHaveTextContent('Finalized');
  });

  it('shows "Finalized" when both phases passed on the same commit', () => {
    setHookState({
      phases: {
        checks: { run_id: 'r1', status: 'ready_to_push', mode: 'full', validated_head_sha: 'sha1' },
        review: { run_id: 'r1', status: 'ready_to_push', mode: 'full', validated_head_sha: 'sha1' },
      },
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-button')).toHaveTextContent('Finalized');
  });

  it('shows "Finalized" for a ready_to_push full run even when per-phase summaries are absent (pre-poll)', () => {
    // Regression: the prefetch path can deliver a completed `full` run with
    // no `phases`. The button must trust the same fallback `handlePush` uses
    // (readyToPush && mode === 'full'), so it renders "Finalized" instead of
    // an un-finalized "Finalize" while Push would silently skip its confirm.
    // The default worktree mock has no `headSha`, so the poll has not pinned a
    // HEAD yet — the fallback trusts the server's status (no freshness gate).
    setHookState({
      run: { id: 'run-ready', status: 'ready_to_push', phase: null, mode: 'full' },
      status: 'ready_to_push',
      phases: null,
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-button')).toHaveTextContent('Finalized');
  });

  it('does NOT show "Finalized" for a ready_to_push run that is not a full run (no phases)', () => {
    setHookState({
      run: { id: 'run-checks', status: 'ready_to_push', phase: null, mode: 'checks' },
      status: 'ready_to_push',
      phases: null,
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-button')).not.toHaveTextContent('Finalized');
  });

  it('expires the no-phases fallback once HEAD moves past the run-validated commit', async () => {
    // The `phases`-absent fallback must be freshness-gated too: once the
    // worktree poll resolves with a HEAD that does not match the run's
    // validated commit, a new commit has landed — "Finalized" is stale and
    // Push must warn again.
    window.confirm = vi.fn(() => false);
    (api.getSessionWorktreeChanges as any).mockResolvedValue({
      committable: true,
      headSha: 'sha-NEW',
    });
    setHookState({
      run: {
        id: 'run-ready',
        status: 'ready_to_push',
        phase: null,
        mode: 'full',
        validated_head_sha: 'sha-OLD',
      },
      status: 'ready_to_push',
      phases: null,
    });
    render(<FinalizeButton {...baseProps} />);
    // Done-state reverts to "Finalize" after the stale HEAD is detected.
    await waitFor(() => {
      const finalize = screen.getByTestId('finalize-button');
      expect(finalize!).toHaveTextContent('Finalize');
      expect(finalize!).not.toHaveTextContent('Finalized');
    });
    // And Push now demands confirmation instead of a silent confirm-free push.
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => expect(window.confirm).toHaveBeenCalled());
    expect(api.pushFinalizeRun).not.toHaveBeenCalled();
  });

  it('keeps the no-phases fallback Finalized + confirm-free while HEAD matches the run commit', async () => {
    window.confirm = vi.fn(() => true);
    (api.getSessionWorktreeChanges as any).mockResolvedValue({
      committable: true,
      headSha: 'sha-OLD',
    });
    (api.pushFinalizeRun as any).mockResolvedValue({
      ok: true,
      pr_url: 'https://github.com/x/y/pull/1',
    } as any);
    setHookState({
      run: {
        id: 'run-ready',
        status: 'ready_to_push',
        phase: null,
        mode: 'full',
        validated_head_sha: 'sha-OLD',
      },
      status: 'ready_to_push',
      phases: null,
    });
    render(<FinalizeButton {...baseProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('finalize-button')).toHaveTextContent('Finalized');
    });
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => {
      expect(api.pushFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-ready');
    });
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('resets the Finalized state once a new commit moves HEAD past the validated commit', async () => {
    (api.getSessionWorktreeChanges as any).mockResolvedValue({
      committable: true,
      headSha: 'sha-NEW',
    });
    setHookState({
      run: { id: 'r1', mode: 'full', status: 'ready_to_push' },
      status: 'ready_to_push',
      phases: {
        checks: {
          run_id: 'r1',
          status: 'ready_to_push',
          mode: 'full',
          validated_head_sha: 'sha-OLD',
        },
        review: {
          run_id: 'r1',
          status: 'ready_to_push',
          mode: 'full',
          validated_head_sha: 'sha-OLD',
        },
      },
    });
    render(<FinalizeButton {...baseProps} />);
    // Once the worktree poll resolves, HEAD (sha-NEW) no longer matches the
    // validated commit (sha-OLD), so the stale pass reverts to "Finalize".
    await waitFor(() => {
      const finalize = screen.getByTestId('finalize-button');
      expect(finalize!).toHaveTextContent('Finalize');
      expect(finalize!).not.toHaveTextContent('Finalized');
    });
  });

  it('keeps the Finalized state while HEAD still matches the validated commit', async () => {
    (api.getSessionWorktreeChanges as any).mockResolvedValue({
      committable: true,
      headSha: 'sha-OLD',
    });
    setHookState({
      run: { id: 'r1', mode: 'full', status: 'ready_to_push' },
      status: 'ready_to_push',
      phases: {
        checks: {
          run_id: 'r1',
          status: 'ready_to_push',
          mode: 'full',
          validated_head_sha: 'sha-OLD',
        },
        review: {
          run_id: 'r1',
          status: 'ready_to_push',
          mode: 'full',
          validated_head_sha: 'sha-OLD',
        },
      },
    });
    render(<FinalizeButton {...baseProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('finalize-button')).toHaveTextContent('Finalized');
    });
  });

  it('calls api.cancelFinalizeRun(projectId, runId) when "Stop Finalize" is clicked', async () => {
    setHookState({
      run: { id: 'run-99', status: 'running', phase: 'tasks', mode: 'full' },
      status: 'running',
      phase: 'tasks',
      isActive: true,
      isTerminal: false,
    });
    render(<FinalizeButton {...baseProps} />);
    fireEvent.click(screen.getByTestId('finalize-button' as any) as any);
    await waitFor(() => {
      expect(api.cancelFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-99');
    });
  });

  it('re-enables the trigger once the run reaches a terminal status', () => {
    setHookState({
      run: { id: 'run-99', status: 'pushed', phase: null, mode: 'full' },
      status: 'pushed',
      phase: null,
      isActive: false,
      isTerminal: true,
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-button')).not.toBeDisabled();
    expect(screen.queryByTestId('finalize-code-changes-cancel')).not.toBeInTheDocument();
  });

  it('forwards api errors to onError', async () => {
    (api.startFinalizeRun as any).mockRejectedValue(new Error('boom'));
    const onError = vi.fn();
    render(<FinalizeButton {...baseProps} onError={onError} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('finalize-button' as any) as any);
    });
    await waitFor(() => {
      expect(onError!).toHaveBeenCalledWith('boom');
    });
  });

  it('forwards stop errors to onError', async () => {
    (api.cancelFinalizeRun as any).mockRejectedValue(new Error('cant cancel'));
    const onError = vi.fn();
    setHookState({
      run: { id: 'run-99', status: 'running', phase: 'tasks', mode: 'full' },
      status: 'running',
      phase: 'tasks',
      isActive: true,
      isTerminal: false,
    });
    render(<FinalizeButton {...baseProps} onError={onError} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('finalize-button' as any) as any);
    });
    await waitFor(() => {
      expect(onError!).toHaveBeenCalledWith('cant cancel');
    });
  });

  it('shows Push changes when GitHub is connected', async () => {
    render(<FinalizeButton {...baseProps} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    expect(pushBtn).toHaveTextContent('Push changes');
  });

  it('disables push anyway outside Build sessions until Finalize passes', async () => {
    window.confirm = vi.fn(() => true);
    render(<FinalizeButton {...baseProps} ungatedPushAllowed={false} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    await waitFor(() => expect(pushBtn).toBeDisabled());
    expect(pushBtn).toHaveAttribute('title', PUSH_NEEDS_FINALIZE_HINT);
    fireEvent.click(pushBtn as any);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(api.pushSessionToGithub).not.toHaveBeenCalled();
  });

  it('hides Push changes for a desktop-run session, which ships through Finalize', async () => {
    render(<FinalizeButton {...baseProps} desktopRun={{ machineId: 'mac-1', block: null }} />);
    await screen.findByTestId('finalize-button');
    // Wait for the GitHub connection check that would otherwise show Push.
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('finalize-push-to-github-button')).toBeNull();
  });

  it("hides Push changes for a linked project's local session", async () => {
    render(<FinalizeButton {...baseProps} hosted allowPush={false} />);
    await screen.findByTestId('finalize-button');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('finalize-push-to-github-button')).toBeNull();
  });

  it('shows Push changes for hosted projects even without GitHub OAuth', async () => {
    (fetchMock as any).mockResolvedValue({
      ok: true,
      json: async () => ({ connected: false }) as any,
    });
    render(<FinalizeButton {...baseProps} hosted />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    expect(pushBtn).toBeInTheDocument();
    expect(pushBtn).toHaveTextContent('Push changes');
  });

  it('hides Push for GitHub-backed projects when GitHub is not connected', async () => {
    (fetchMock as any).mockResolvedValue({
      ok: true,
      json: async () => ({ connected: false }) as any,
    });
    render(<FinalizeButton {...baseProps} hosted={false} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('finalize-push-to-github-button')).not.toBeInTheDocument();
  });

  it.each(['default', 'titlebar'])(
    'pushes from %s without a confirm when both phases passed on the same commit',
    async (variant) => {
      window.confirm = vi.fn(() => true);
      setHookState({
        run: { id: 'run-ready', status: 'ready_to_push', phase: null, mode: 'full' },
        status: 'ready_to_push',
        phase: null,
        isActive: false,
        isTerminal: false,
        phases: {
          checks: {
            run_id: 'run-ready',
            status: 'ready_to_push',
            mode: 'full',
            validated_head_sha: 'sha1',
          },
          review: {
            run_id: 'run-ready',
            status: 'ready_to_push',
            mode: 'full',
            validated_head_sha: 'sha1',
          },
        },
      });
      (api.pushFinalizeRun as any).mockResolvedValue({
        ok: true,
        pr_url: 'https://github.com/x/y/pull/1',
      } as any);
      render(<FinalizeButton {...baseProps} variant={variant} />);
      if (variant === 'titlebar')
        fireEvent.click(screen.getByRole('button', { name: 'Finalize options' }));
      const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
      fireEvent.click(pushBtn as any);
      await waitFor(() => {
        expect(api.pushFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-ready');
      });
      expect(window.confirm).not.toHaveBeenCalled();
    },
  );

  it('treats push-step infra_error with validated_head_sha as still finalized', async () => {
    // Auto-push can fail after gates (stale lease, etc.) and leave the run at
    // infra_error while validated_head_sha remains — Push must not warn that
    // Finalize never ran.
    window.confirm = vi.fn(() => true);
    setHookState({
      run: {
        id: 'run-push-fail',
        status: 'infra_error',
        phase: 'push',
        mode: 'full',
        validated_head_sha: 'sha1',
      },
      status: 'infra_error',
      phase: 'push',
      isActive: false,
      isTerminal: true,
      phases: {
        checks: {
          run_id: 'run-push-fail',
          status: 'infra_error',
          mode: 'full',
          validated_head_sha: 'sha1',
        },
        review: {
          run_id: 'run-push-fail',
          status: 'infra_error',
          mode: 'full',
          validated_head_sha: 'sha1',
        },
      },
    });
    (api.pushFinalizeRun as any).mockResolvedValue({
      ok: true,
      pr_url: '/projects/proj-1/pulls/1',
    } as any);
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-button').textContent).toMatch(/Finalized/);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => {
      expect(api.pushFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-push-fail');
    });
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('pushes without a confirm for a ready_to_push full run with no per-phase summaries', async () => {
    // Same fallback as the button's "Finalized" state: a completed full run
    // delivered without `phases` is still treated as fully validated, so Push
    // does not warn.
    window.confirm = vi.fn(() => true);
    setHookState({
      run: { id: 'run-ready', status: 'ready_to_push', phase: null, mode: 'full' },
      status: 'ready_to_push',
      phase: null,
      isActive: false,
      isTerminal: false,
      phases: null,
    });
    (api.pushFinalizeRun as any).mockResolvedValue({
      ok: true,
      pr_url: 'https://github.com/x/y/pull/1',
    } as any);
    render(<FinalizeButton {...baseProps} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => {
      expect(api.pushFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-ready');
    });
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('confirms and force-pushes when only checks passed', async () => {
    window.confirm = vi.fn(() => true);
    setHookState({
      run: { id: 'run-checks', status: 'ready_to_push', phase: null, mode: 'checks' },
      status: 'ready_to_push',
      phase: null,
      isActive: false,
      isTerminal: false,
      phases: {
        checks: {
          run_id: 'run-checks',
          status: 'ready_to_push',
          mode: 'checks',
          validated_head_sha: 'sha1',
        },
        review: null,
      },
    });
    (api.pushFinalizeRun as any).mockResolvedValue({
      ok: true,
      pr_url: 'https://github.com/x/y/pull/1',
    } as any);
    render(<FinalizeButton {...baseProps} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => {
      expect(window.confirm).toHaveBeenCalled();
    });
    expect(api.pushFinalizeRun).toHaveBeenCalledWith('proj-1', 'run-checks', { force: true });
  });

  it('confirms before pushing when the two phases validated different commits', async () => {
    window.confirm = vi.fn(() => true);
    setHookState({
      run: { id: 'run-review', status: 'ready_to_push', phase: null, mode: 'full' },
      status: 'ready_to_push',
      phase: null,
      isActive: false,
      isTerminal: false,
      phases: {
        checks: {
          run_id: 'run-checks',
          status: 'ready_to_push',
          mode: 'full',
          validated_head_sha: 'sha1',
        },
        review: {
          run_id: 'run-review',
          status: 'ready_to_push',
          mode: 'full',
          validated_head_sha: 'sha2',
        },
      },
    });
    (api.pushFinalizeRun as any).mockResolvedValue({
      ok: true,
      pr_url: 'https://github.com/x/y/pull/1',
    } as any);
    render(<FinalizeButton {...baseProps} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => {
      expect(window.confirm).toHaveBeenCalled();
    });
  });

  it('aborts the push when the confirm is dismissed', async () => {
    window.confirm = vi.fn(() => false);
    setHookState({
      run: { id: 'run-checks', status: 'ready_to_push', phase: null, mode: 'checks' },
      status: 'ready_to_push',
      phase: null,
      isActive: false,
      isTerminal: false,
      phases: {
        checks: {
          run_id: 'run-checks',
          status: 'ready_to_push',
          mode: 'checks',
          validated_head_sha: 'sha1',
        },
        review: null,
      },
    });
    render(<FinalizeButton {...baseProps} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    fireEvent.click(pushBtn as any);
    await waitFor(() => {
      expect(window.confirm).toHaveBeenCalled();
    });
    expect(api.pushFinalizeRun).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps Finalize actions in a downward menu and holds only on overlap (overlaps=%s)',
    async (overlaps) => {
      // JSDOM has no layout. Supply slot/menu geometry and mount the same
      // overlap observer as CodeViewFrame, rather than expecting a global hold.
      const measure = vi
        .spyOn(Element.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: Element) {
          const x = this.getAttribute('role') === 'dialog' && !overlaps ? 200 : 0;
          return {
            x,
            y: 0,
            left: x,
            top: 0,
            right: x + 100,
            bottom: 100,
            width: 100,
            height: 100,
          } as DOMRect;
        });
      try {
        render(
          <>
            <FinalizeButton {...baseProps} variant="titlebar" />
            <WorkbenchHoldProbe />
          </>,
        );
        expect(screen.getByTestId('finalize-button')).toHaveAttribute(
          'title',
          expect.stringContaining('Rebase'),
        );
        expect(screen.queryByTestId('finalize-push-to-github-button')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Finalize options' }));
        expect(screen.getByRole('dialog', { name: 'Finalize options' })).toHaveClass('top-full');
        expect(await screen.findByTestId('finalize-push-to-github-button')).toBeEnabled();
        await waitFor(() =>
          expect(screen.getByTestId('workbench-held')).toHaveTextContent(String(overlaps)),
        );
        fireEvent.keyDown(document, { key: 'Escape' });
        await waitFor(() =>
          expect(screen.getByTestId('workbench-held')).toHaveTextContent('false'),
        );
        expect(screen.queryByTestId('finalize-push-to-github-button')).toBeNull();
        fireEvent.click(screen.getByTestId('finalize-button'));
        await waitFor(() =>
          expect(api.startFinalizeRun).toHaveBeenCalledWith('proj-1', 'card-1', { mode: 'full' }),
        );
      } finally {
        measure.mockRestore();
      }
    },
  );

  it('honors the compact variant by applying tighter padding classes', () => {
    render(<FinalizeButton {...baseProps} variant="compact" />);
    const btn = screen.getByTestId('finalize-button');
    expect(btn!.className).toMatch(/px-2 py-1/);
    expect(btn!.className).toMatch(/text-\[11px\]/);
    // Compact variant suppresses the tooltip wrapper.
    expect(btn!.getAttribute('title')).toBeNull();
  });

  it('disables the trigger and Push when the worktree has no committable changes', async () => {
    (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: false });
    render(<FinalizeButton {...baseProps} pendingChanges={null} />);
    const finalize = await screen.findByTestId('finalize-button');
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    await waitFor(() => {
      expect(finalize!).toBeDisabled();
      expect(pushBtn!).toBeDisabled();
    });
  });

  it('enables the trigger when pendingChanges reports committable work', async () => {
    (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: false });
    render(
      <FinalizeButton
        {...baseProps}
        pendingChanges={{ branch: 'feature/x', hasUncommitted: false, hasUnpushed: true }}
      />,
    );
    const finalize = await screen.findByTestId('finalize-button');
    await waitFor(() => expect(finalize!).not.toBeDisabled());
  });

  // Regression: an agent that edited files but never committed left the trigger
  // enabled, so Finalize ran a full review + CI cycle and ended at "no commits
  // on this branch, so nothing would ship" beside a Changes badge counting
  // those files. Refuse up front, and say why.
  it('disables the trigger for uncommitted-only work and explains it in the hint', async () => {
    (api.getSessionWorktreeChanges as any).mockResolvedValue({
      committable: false,
      hasUncommitted: true,
      hasUnpushed: false,
      branch: 'feature/x',
    });
    render(
      <FinalizeButton
        {...baseProps}
        pendingChanges={{ branch: 'feature/x', hasUncommitted: true, hasUnpushed: false }}
      />,
    );
    const finalize = await screen.findByTestId('finalize-button');
    await waitFor(() => expect(finalize!).toBeDisabled());
    expect(finalize!.getAttribute('title')).toMatch(/uncommitted changes but no commits/i);
  });

  it('disables Push when there are no code changes, even at ready_to_push', async () => {
    // A validated-but-already-pushed branch has nothing left to push.
    (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: false });
    setHookState({
      run: { id: 'r1', mode: 'full', status: 'ready_to_push' },
      status: 'ready_to_push',
    });
    render(<FinalizeButton {...baseProps} pendingChanges={null} />);
    const pushBtn = await screen.findByTestId('finalize-push-to-github-button');
    await waitFor(() => expect(pushBtn!).toBeDisabled());
  });
});

describe('pushConfirmMessage', () => {
  it('warns about opening a new PR for a normal session', () => {
    const msg = pushConfirmMessage(false);
    expect(msg!).toContain('open PR on GitHub');
    expect(msg!).not.toContain('existing pull request');
  });

  it('warns about pushing to the existing PR for a resolve session', () => {
    const msg = pushConfirmMessage(true);
    expect(msg!).toContain('existing pull request');
    expect(msg!).not.toContain('open PR on GitHub');
  });
});

describe('FinalizeButton test selection badge', () => {
  const manifest = (forcedFullReason: string | null) =>
    JSON.stringify({
      mode: 'dynamic',
      forcedFullReason,
      inventorySha: 'abc',
      instances: [
        {
          jobId: 'lint',
          matrixKey: '',
          selected: true,
          sources: ['always'],
          files: [],
          reasons: [],
        },
        {
          jobId: 'server',
          matrixKey: 'shard=1',
          selected: !!forcedFullReason,
          sources: [],
          files: [],
          reasons: [],
        },
        {
          jobId: 'client',
          matrixKey: '',
          selected: !!forcedFullReason,
          sources: [],
          files: [],
          reasons: [],
        },
      ],
    });

  beforeEach(() => {
    vi.clearAllMocks();
    (fetchMock as any).mockResolvedValue({ ok: true, json: async () => ({ connected: true }) });
    (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: true });
  });

  it('reads Tested (selected: N of M jobs) on a passed selected run', () => {
    setHookState({
      run: { id: 'r1', status: 'ready_to_push', test_selection: manifest(null) },
      status: 'ready_to_push',
      isTerminal: true,
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.getByTestId('finalize-selected-run')).toHaveTextContent(
      'Tested (selected: 1 of 3 jobs)',
    );
    expect(screen.queryByTestId('finalize-forced-full')).not.toBeInTheDocument();
  });

  it('shows the reason instead on a forced-full dynamic run', () => {
    setHookState({
      run: {
        id: 'r1',
        status: 'ready_to_push',
        test_selection: manifest('test inventory missing'),
      },
      status: 'ready_to_push',
      isTerminal: true,
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.queryByTestId('finalize-selected-run')).not.toBeInTheDocument();
    expect(screen.getByTestId('finalize-forced-full')).toHaveTextContent(
      'Full run: test inventory missing',
    );
  });

  it('shows nothing for a failed run or a full-mode run', () => {
    setHookState({
      run: { id: 'r1', status: 'failed', test_selection: manifest(null) },
      status: 'failed',
      isTerminal: true,
    });
    const { unmount } = render(<FinalizeButton {...baseProps} />);
    expect(screen.queryByTestId('finalize-selected-run')).not.toBeInTheDocument();
    unmount();
    setHookState({
      run: { id: 'r1', status: 'ready_to_push', test_selection: null },
      status: 'ready_to_push',
      isTerminal: true,
    });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.queryByTestId('finalize-selected-run')).not.toBeInTheDocument();
  });

  describe('desktop-run sessions', () => {
    const desktopProps = {
      ...baseProps,
      cardId: null,
      pendingChanges: null,
    };

    it('is disabled with the reason when this client is not the owning machine', async () => {
      // The Hub cannot see the machine's code, so no committable changes show.
      (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: false });
      render(
        <FinalizeButton
          {...desktopProps}
          desktopRun={{
            block: 'Runs on Ana Mac. Start Finalize from the desktop app there.',
            machineId: null,
          }}
        />,
      );
      const finalize = screen.getByTestId('finalize-button');
      expect(finalize).toBeDisabled();
      expect(finalize).toHaveAttribute(
        'title',
        'Runs on Ana Mac. Start Finalize from the desktop app there.',
      );
    });

    it('starts the hand-off from the owning machine and sends its machine id', async () => {
      (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: false });
      (api.startFinalizeRunForSession as any).mockResolvedValue({
        ok: true,
        run_id: null,
        status: 'handing_off',
      });
      render(<FinalizeButton {...desktopProps} desktopRun={{ block: null, machineId: 'mac-1' }} />);
      const finalize = screen.getByTestId('finalize-button');
      await waitFor(() => expect(finalize).not.toBeDisabled());
      fireEvent.click(finalize);
      await waitFor(() =>
        expect(api.startFinalizeRunForSession).toHaveBeenCalledWith('proj-1', 'session-1', {
          mode: 'full',
          machineId: 'mac-1',
        }),
      );
    });
  });
});

describe('FinalizeButton: review engine could not start on the machine', () => {
  const failedRun = (usableEngines: string[]) => ({
    id: 'run-9',
    status: 'failed',
    phase_detail: JSON.stringify({
      kind: 'review_engine_unavailable',
      machine: 'Ryans-MBP',
      engine: 'codex-cli',
      failure: 'broken_install',
      usableEngines,
      ref: null,
    }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (fetchMock as any).mockResolvedValue({ ok: true, json: async () => ({ connected: false }) });
    (api.getSessionWorktreeChanges as any).mockResolvedValue({ committable: true });
    (api.startFinalizeRun as any).mockResolvedValue({ run_id: null, status: 'handing_off' });
  });

  it('lists the usable engines and restarts Finalize with the picked one', async () => {
    setHookState({ run: failedRun(['claude-code', 'cursor-agent']), status: 'failed' });
    render(<FinalizeButton {...baseProps} desktopRun={{ machineId: 'mac-1', block: null }} />);
    fireEvent.click(screen.getByTestId('finalize-strip-review-engine-toggle'));
    const panel = screen.getByTestId('finalize-strip-review-engine');
    expect(panel.textContent).toContain('Codex could not start on Ryans-MBP');
    expect(screen.getByTestId('finalize-review-engine-cursor-agent')).toBeTruthy();
    expect(screen.queryByTestId('finalize-review-remember-engine')).toBeNull();
    fireEvent.click(screen.getByTestId('finalize-review-engine-claude-code'));
    await waitFor(() =>
      expect(api.startFinalizeRun).toHaveBeenCalledWith('proj-1', 'card-1', {
        mode: 'full',
        machineId: 'mac-1',
        reviewerEngine: 'claude-code',
      }),
    );
  });

  it('says what to install when no engine can start there', () => {
    setHookState({ run: failedRun([]), status: 'failed' });
    render(<FinalizeButton {...baseProps} desktopRun={{ machineId: 'mac-1', block: null }} />);
    fireEvent.click(screen.getByTestId('finalize-strip-review-engine-toggle'));
    expect(screen.queryByTestId('finalize-review-engine-claude-code')).toBeNull();
    expect(screen.getByTestId('finalize-review-no-engines').textContent).toContain(
      'Install or sign in to',
    );
  });

  it('shows nothing for a run that failed another way', () => {
    setHookState({ run: { id: 'run-1', status: 'failed', phase_detail: null }, status: 'failed' });
    render(<FinalizeButton {...baseProps} />);
    expect(screen.queryByTestId('finalize-strip-review-engine-toggle')).toBeNull();
  });

  describe('on a Local session of a linked project', () => {
    const refusal = (body: Record<string, unknown>) =>
      Object.assign(new Error(String(body.message)), { status: 409, body });
    const acceptLevel = async () => {
      await screen.findByTestId('move-to-hub-levels');
      fireEvent.click(screen.getByTestId('move-to-hub-ok'));
    };

    it('says it moves the session to the Hub and finalizes it there', async () => {
      render(
        <FinalizeButton {...baseProps} allowPush={false} moveToHub={{ machineId: 'mac-1' }} />,
      );
      const btn = await screen.findByTestId('finalize-button');
      expect(btn).toHaveTextContent(MOVE_TO_HUB_LABEL);
      expect(btn).toHaveAttribute('title', MOVE_TO_HUB_TOOLTIP);
      expect(MOVE_TO_HUB_TOOLTIP).toMatch(/moves this session to the Hub and finalizes it there/i);
      expect(MOVE_TO_HUB_TOOLTIP).not.toMatch(/[\u2013\u2014]/);
    });

    it('moves it instead of starting a run here, then opens the Hub session', async () => {
      (api as any).moveSessionToHub.mockResolvedValue({
        ok: true,
        sessionId: 'hub-1',
        agentId: 'hub~abc~dev',
        relinkFailed: [],
      });
      const opened = vi.fn();
      window.addEventListener(OPEN_SESSION_EVENT, opened);
      render(
        <FinalizeButton
          {...baseProps}
          allowPush={false}
          moveToHub={{ machineId: 'mac-1', automation: 'push' }}
        />,
      );
      fireEvent.click(await screen.findByTestId('finalize-button'));
      expect(
        ((await screen.findByTestId('move-to-hub-level-push')) as HTMLInputElement).checked,
      ).toBe(true);
      expect((api as any).moveSessionToHub).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('move-to-hub-level-merge'));
      fireEvent.click(screen.getByTestId('move-to-hub-ok'));
      await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
      window.removeEventListener(OPEN_SESSION_EVENT, opened);
      expect((api as any).moveSessionToHub).toHaveBeenCalledWith('session-1', {
        machineId: 'mac-1',
        automation: 'merge',
      });
      expect(api.startFinalizeRun).not.toHaveBeenCalled();
      expect(api.startFinalizeRunForSession).not.toHaveBeenCalled();
      expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({
        agentId: 'hub~abc~dev',
        sessionId: 'hub-1',
      });
    });

    it('shows the reason when the move fails and leaves the session where it is', async () => {
      (api as any).moveSessionToHub.mockRejectedValue(
        refusal({ error: 'hub_refused', message: 'The Hub is offline.' }),
      );
      const onError = vi.fn();
      render(
        <FinalizeButton
          {...baseProps}
          allowPush={false}
          moveToHub={{ machineId: 'mac-1' }}
          onError={onError}
        />,
      );
      fireEvent.click(await screen.findByTestId('finalize-button'));
      await acceptLevel();
      await waitFor(() => expect(onError).toHaveBeenCalledWith('The Hub is offline.'));
    });

    it('offers all four levels and moves nothing when the level question is cancelled', async () => {
      render(
        <FinalizeButton {...baseProps} allowPush={false} moveToHub={{ machineId: 'mac-1' }} />,
      );
      fireEvent.click(await screen.findByTestId('finalize-button'));
      const levels = await screen.findByTestId('move-to-hub-levels');
      expect(levels).toHaveTextContent('Build');
      expect(levels).toHaveTextContent('Build and Review');
      expect(levels).toHaveTextContent('Build and Push');
      expect(levels).toHaveTextContent('Auto Merge');
      fireEvent.click(screen.getByTestId('move-to-hub-cancel'));
      await waitFor(() => expect(screen.queryByTestId('move-to-hub-dialog')).toBeNull());
      expect((api as any).moveSessionToHub).not.toHaveBeenCalled();
      expect(screen.getByTestId('finalize-button')).not.toBeDisabled();
    });
  });
});

describe('moveSessionToHubWithPrompts', () => {
  const refusal = (body: Record<string, unknown>) =>
    Object.assign(new Error(String(body.message)), { status: 409, body });
  const asking = (confirm: boolean, branch: string | null, level: string | null = 'merge') => ({
    chooseLevel: vi.fn(async (_current: string) => level),
    confirm: vi.fn(async (_message: string) => confirm),
    prompt: vi.fn(async (_message: string, _value: string) => branch),
  });

  beforeEach(() => vi.clearAllMocks());

  it('commits all with the generated message once the person agrees', async () => {
    (api as any).moveSessionToHub
      .mockRejectedValueOnce(
        refusal({ error: 'uncommitted', message: '2 changes', commitMessage: 'Fix login\n\nbody' }),
      )
      .mockResolvedValueOnce({ sessionId: 'hub-1', agentId: 'a' });
    const ask = asking(true, null);
    const out = await moveSessionToHubWithPrompts('s1', 'mac-1', ask, 'review');
    expect(out).toEqual({ sessionId: 'hub-1', agentId: 'a' });
    expect(ask.chooseLevel).toHaveBeenCalledWith('review');
    expect(ask.confirm.mock.calls[0][0]).toContain('Commit message: Fix login');
    expect((api as any).moveSessionToHub).toHaveBeenLastCalledWith('s1', {
      machineId: 'mac-1',
      automation: 'merge',
      commitAll: true,
      commitMessage: 'Fix login\n\nbody',
    });
  });

  it('cancels without moving when the person declines the commit', async () => {
    (api as any).moveSessionToHub.mockRejectedValueOnce(
      refusal({ error: 'uncommitted', message: '2 changes', commitMessage: 'm' }),
    );
    const out = await moveSessionToHubWithPrompts('s1', 'mac-1', asking(false, null));
    expect(out).toBeNull();
    expect((api as any).moveSessionToHub).toHaveBeenCalledTimes(1);
  });

  it('offers to finish at the level an unconfirmed move sent instead of the one picked', async () => {
    (api as any).moveSessionToHub
      .mockRejectedValueOnce(
        refusal({
          error: 'level_locked',
          message: 'Already sent at Auto Merge.',
          automation: 'merge',
        }),
      )
      .mockResolvedValueOnce({ sessionId: 'hub-1', agentId: 'a' });
    const ask = asking(true, null, 'manual');
    const out = await moveSessionToHubWithPrompts('s1', 'mac-1', ask);
    expect(out).toEqual({ sessionId: 'hub-1', agentId: 'a' });
    expect(ask.confirm).toHaveBeenCalledWith('Already sent at Auto Merge.');
    expect((api as any).moveSessionToHub).toHaveBeenLastCalledWith('s1', {
      machineId: 'mac-1',
      automation: 'merge',
    });
  });

  it('moves nothing when the person declines the level an unconfirmed move sent', async () => {
    (api as any).moveSessionToHub.mockRejectedValueOnce(
      refusal({ error: 'level_locked', message: 'Already sent.', automation: 'merge' }),
    );
    const out = await moveSessionToHubWithPrompts('s1', 'mac-1', asking(false, null, 'manual'));
    expect(out).toBeNull();
    expect((api as any).moveSessionToHub).toHaveBeenCalledTimes(1);
  });

  it('asks nothing else and sends nothing when no level is chosen', async () => {
    const ask = asking(true, null, null);
    const out = await moveSessionToHubWithPrompts('s1', 'mac-1', ask);
    expect(out).toBeNull();
    expect(ask.chooseLevel).toHaveBeenCalledWith('manual');
    expect((api as any).moveSessionToHub).not.toHaveBeenCalled();
  });
});

describe('Finalize on Hub dialogs (no window.prompt in the desktop app)', () => {
  const refusal = (body: Record<string, unknown>) =>
    Object.assign(new Error(String(body.message)), { status: 409, body });

  beforeEach(() => {
    vi.clearAllMocks();
    (fetchMock as any).mockResolvedValue({ ok: true, json: async () => ({ connected: true }) });
    setHookState({});
  });

  it('asks for a branch name in the app and sends the one typed', async () => {
    const prompt = vi.spyOn(window, 'prompt');
    (api as any).moveSessionToHub
      .mockRejectedValueOnce(
        refusal({ error: 'needs_branch', message: 'On main.', suggestedBranch: 'agent-hub/dev/s' }),
      )
      .mockResolvedValueOnce({ sessionId: 'hub-1', agentId: 'a', relinkFailed: [] });
    render(<FinalizeButton {...baseProps} allowPush={false} moveToHub={{ machineId: 'mac-1' }} />);
    fireEvent.click(await screen.findByTestId('finalize-button'));
    await screen.findByTestId('move-to-hub-levels');
    fireEvent.click(screen.getByTestId('move-to-hub-ok'));
    const input = (await screen.findByTestId('move-to-hub-branch')) as HTMLInputElement;
    expect(input.value).toBe('agent-hub/dev/s');
    fireEvent.change(input, { target: { value: 'feat/mine' } });
    fireEvent.click(screen.getByTestId('move-to-hub-ok'));
    await waitFor(() =>
      expect((api as any).moveSessionToHub).toHaveBeenLastCalledWith('session-1', {
        machineId: 'mac-1',
        automation: 'manual',
        branchName: 'feat/mine',
      }),
    );
    expect(prompt).not.toHaveBeenCalled();
    prompt.mockRestore();
  });

  it('asks before committing everything and stops on Cancel', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    (api as any).moveSessionToHub.mockRejectedValueOnce(
      refusal({ error: 'uncommitted', message: '3 uncommitted changes.', commitMessage: 'Fix' }),
    );
    render(<FinalizeButton {...baseProps} allowPush={false} moveToHub={{ machineId: 'mac-1' }} />);
    fireEvent.click(await screen.findByTestId('finalize-button'));
    await screen.findByTestId('move-to-hub-levels');
    fireEvent.click(screen.getByTestId('move-to-hub-ok'));
    await waitFor(() =>
      expect(screen.getByTestId('move-to-hub-dialog')).toHaveTextContent('3 uncommitted changes.'),
    );
    fireEvent.click(screen.getByTestId('move-to-hub-cancel'));
    await waitFor(() => expect(screen.queryByTestId('move-to-hub-dialog')).toBeNull());
    expect((api as any).moveSessionToHub).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});
