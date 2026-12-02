import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import CloudFinalizeDialog from './CloudFinalizeDialog';
import CloudFinalizeCard from './CloudFinalizeCard';
import { api } from '../../utils/api';
import {
  cloudFinalizeSurfaces,
  cloudRunUrl,
  findFinalizeRunMessageId,
  CLOUD_POLL_INITIAL_MS,
  CLOUD_POLL_MAX_MS,
  nextCloudPollDelay,
} from '../../utils/cloudFinalize';

(vi as any).mock('../../utils/api.js', () => ({
  api: {
    getCloudFinalize: vi.fn(),
    startCloudFinalize: vi.fn(),
    retryCloudRelink: vi.fn(),
    getCloudFinalizeStatus: vi.fn(),
  },
}));

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const handoff = {
  localSessionId: 's1',
  hubUrl: 'https://hub.example.com',
  remoteProjectId: 'acme',
  remoteProjectName: 'Acme',
  branch: 'feature',
  baseBranch: 'main',
  pushedSha: 'a'.repeat(40),
  automation: 'merge',
  status: 'handed_off',
  handoffId: 'h-1',
  cloudSessionId: 'cloud-1',
  sessionUrl: 'https://hub.example.com/sessions/cloud-1',
  finalizeRunId: null,
  remoteStatus: 'provisioning',
  remoteError: null,
  failedRelinks: [] as Array<{ cardId: string; error: string }>,
  createdAt: '',
  updatedAt: '',
};

function state(overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    target: {
      hubUrl: 'https://hub.example.com',
      host: 'hub.example.com',
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: 'agenthub',
    },
    hub: { state: 'ok', message: null },
    isRepo: true,
    branch: 'feature',
    headSha: 'b'.repeat(40),
    defaultBranch: 'main',
    needsBranch: false,
    suggestedBranch: 'local/work-s1',
    dirty: false,
    changedFiles: [],
    suggestedCommitMessage: null,
    handoff: null,
    ...overrides,
  };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('CloudFinalizeDialog', () => {
  it('shows the target, defaults to Auto Merge, and hands off with the chosen level', async () => {
    mocked.getCloudFinalize.mockResolvedValue(state());
    mocked.startCloudFinalize.mockResolvedValue({ handoff, relink: {}, created: true });
    const onHandedOff = vi.fn();
    render(<CloudFinalizeDialog sessionId="s1" onClose={vi.fn()} onHandedOff={onHandedOff} />);

    expect(await screen.findByTestId('cloud-finalize-target')).toHaveTextContent(
      'Acme on hub.example.com',
    );
    expect(screen.getByDisplayValue('merge')).toBeChecked();
    fireEvent.click(screen.getByDisplayValue('review'));
    fireEvent.click(screen.getByTestId('cloud-finalize-submit'));

    await waitFor(() => expect(onHandedOff).toHaveBeenCalledWith(handoff));
    expect(mocked.startCloudFinalize).toHaveBeenCalledWith('s1', { automation: 'review' });
  });

  it("says a GitHub-linked branch is pushed to GitHub with the person's own credentials", async () => {
    const base = state();
    mocked.getCloudFinalize.mockResolvedValue({
      ...base,
      target: { ...base.target, githubRepo: 'acme/web' },
    });
    render(<CloudFinalizeDialog sessionId="s1" onClose={vi.fn()} onHandedOff={vi.fn()} />);
    const target = await screen.findByTestId('cloud-finalize-target');
    expect(target).toHaveTextContent('GitHub (acme/web)');
    expect(target).toHaveTextContent('with your own git credentials');
    expect(target).toHaveTextContent('Acme on hub.example.com');
  });

  it('asks for a commit message and a branch name when needed', async () => {
    mocked.getCloudFinalize.mockResolvedValue(
      state({
        branch: 'main',
        needsBranch: true,
        dirty: true,
        changedFiles: ['a.txt', 'b.txt'],
        suggestedCommitMessage: 'Fix login\n\n- a.txt',
      }),
    );
    mocked.startCloudFinalize.mockResolvedValue({ handoff, relink: {}, created: true });
    render(<CloudFinalizeDialog sessionId="s1" onClose={vi.fn()} onHandedOff={vi.fn()} />);

    expect(await screen.findByTestId('cloud-finalize-commit')).toHaveTextContent(
      '2 uncommitted changes',
    );
    expect(screen.getByTestId('cloud-finalize-branch')).toHaveTextContent('default branch');
    const submit = screen.getByTestId('cloud-finalize-submit');
    expect(submit).toHaveTextContent('Commit all and finalize');

    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: '' } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: 'fix-login' } });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mocked.startCloudFinalize).toHaveBeenCalledWith('s1', {
        automation: 'merge',
        commitMessage: 'Fix login\n\n- a.txt',
        branchName: 'fix-login',
      }),
    );
  });

  it('blocks a signed-out Hub and points at Remote Hubs settings', async () => {
    mocked.getCloudFinalize.mockResolvedValue(
      state({
        hub: { state: 'signed_out', message: 'Signed out of the remote Hub hub.example.com.' },
      }),
    );
    const events: string[] = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail.view);
    window.addEventListener('agenthub:open-view', listener);
    render(<CloudFinalizeDialog sessionId="s1" onClose={vi.fn()} onHandedOff={vi.fn()} />);

    expect(await screen.findByTestId('cloud-finalize-hub-blocked')).toHaveTextContent('Signed out');
    expect(screen.getByTestId('cloud-finalize-submit')).toBeDisabled();
    fireEvent.click(screen.getByText('Open Remote Hubs settings'));
    expect(events).toEqual(['settings:remote-hubs']);
    window.removeEventListener('agenthub:open-view', listener);
  });

  it('resumes an unconfirmed handoff without asking to commit or branch', async () => {
    mocked.getCloudFinalize.mockResolvedValue(
      state({
        branch: 'main',
        needsBranch: true,
        dirty: true,
        changedFiles: ['x.txt'],
        suggestedCommitMessage: 'x',
        handoff: { ...handoff, status: 'pushed', cloudSessionId: null },
      }),
    );
    mocked.startCloudFinalize.mockResolvedValue({ handoff, relink: {}, created: true });
    render(<CloudFinalizeDialog sessionId="s1" onClose={vi.fn()} onHandedOff={vi.fn()} />);

    expect(await screen.findByTestId('cloud-finalize-resume')).toHaveTextContent('aaaaaaaaaa');
    expect(screen.queryByTestId('cloud-finalize-commit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cloud-finalize-branch')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('cloud-finalize-submit'));
    await waitFor(() =>
      expect(mocked.startCloudFinalize).toHaveBeenCalledWith('s1', { automation: 'merge' }),
    );
  });

  it('shows a push failure verbatim', async () => {
    mocked.getCloudFinalize.mockResolvedValue(state());
    mocked.startCloudFinalize.mockRejectedValue(
      Object.assign(new Error('! [rejected] feature -> feature (non-fast-forward)'), {
        code: 'push_failed',
      }),
    );
    render(<CloudFinalizeDialog sessionId="s1" onClose={vi.fn()} onHandedOff={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('cloud-finalize-submit'));
    expect(await screen.findByTestId('cloud-finalize-error')).toHaveTextContent(
      '! [rejected] feature -> feature (non-fast-forward)',
    );
  });
});

describe('CloudFinalizeCard', () => {
  it('renders nothing for a session that was not handed off', async () => {
    mocked.getCloudFinalizeStatus.mockRejectedValue(
      Object.assign(new Error('not'), { status: 404, code: 'not_handed_off' }),
    );
    const onChange = vi.fn();
    const { container } = render(<CloudFinalizeCard sessionId="s1" onHandoffChange={onChange} />);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(null));
    expect(container).toBeEmptyDOMElement();
  });

  it('polls until Finalize ends, then stops', async () => {
    vi.useFakeTimers();
    mocked.getCloudFinalizeStatus
      .mockResolvedValueOnce({ handoff, runStatus: 'running', terminal: false, error: null })
      .mockResolvedValueOnce({ handoff, runStatus: 'pushed', terminal: true, error: null });
    const onNewSession = vi.fn();
    render(<CloudFinalizeCard sessionId="s1" onNewSession={onNewSession} />);

    await act(async () => {});
    expect(screen.getByTestId('cloud-finalize-status')).toHaveTextContent('Running checks');
    expect(screen.getByTestId('cloud-finalize-link')).toHaveAttribute('href', handoff.sessionUrl);
    expect(screen.getByTestId('cloud-finalize-lock')).toHaveTextContent(
      'Handed off to the cloud. Start a new local session for more work.',
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_POLL_INITIAL_MS);
    });
    expect(screen.getByTestId('cloud-finalize-status')).toHaveTextContent('Pushed');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_POLL_MAX_MS * 3);
    });
    expect(mocked.getCloudFinalizeStatus).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByText('New local session'));
    expect(onNewSession).toHaveBeenCalled();
  });

  it('keeps showing the stored handoff and the lock when the Hub is unreachable', async () => {
    const failed = { ...handoff, failedRelinks: [{ cardId: 'card-9', error: 'HTTP 500' }] };
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: failed,
      runStatus: 'running',
      terminal: false,
      error: null,
      pollError: 'remote Hub unreachable: hub.example.com',
    });
    const onChange = vi.fn();
    render(<CloudFinalizeCard sessionId="s1" onHandoffChange={onChange} />);

    expect(await screen.findByTestId('cloud-finalize-poll-error')).toHaveTextContent(
      'remote Hub unreachable',
    );
    expect(screen.getByTestId('cloud-finalize-link')).toHaveAttribute('href', handoff.sessionUrl);
    expect(screen.getByTestId('cloud-finalize-failed-relinks')).toHaveTextContent('card-9');
    expect(screen.getByTestId('cloud-finalize-lock')).toHaveTextContent('Handed off to the cloud');
    expect(onChange).toHaveBeenCalledWith(failed);
  });

  it('shows an unconfirmed handoff as pending, without a new-session escape', async () => {
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: { ...handoff, status: 'pushed', cloudSessionId: null, sessionUrl: null },
      runStatus: null,
      terminal: false,
      error: null,
      pollError: null,
    });
    render(<CloudFinalizeCard sessionId="s1" onNewSession={vi.fn()} />);
    expect(await screen.findByTestId('cloud-finalize-lock')).toHaveTextContent(
      'not confirmed yet. Click Finalize to finish it.',
    );
    expect(screen.queryByTestId('cloud-finalize-link')).not.toBeInTheDocument();
    expect(screen.queryByText('New local session')).not.toBeInTheDocument();
  });

  it('shows the error instead of nothing when the first status load fails', async () => {
    mocked.getCloudFinalizeStatus.mockRejectedValue(
      Object.assign(new Error('Local server error'), { status: 500 }),
    );
    render(<CloudFinalizeCard sessionId="s1" />);
    expect(await screen.findByTestId('cloud-finalize-poll-error')).toHaveTextContent(
      'Local server error',
    );
  });

  it('offers Retry for card moves that did not finish', async () => {
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: { ...handoff, relinkPending: true },
      runStatus: 'pushed',
      terminal: true,
      error: null,
    });
    mocked.retryCloudRelink.mockResolvedValue({ handoff, relink: { relinked: ['card-1'] } });
    render(<CloudFinalizeCard sessionId="s1" />);
    expect(await screen.findByTestId('cloud-finalize-failed-relinks')).toHaveTextContent(
      'did not finish',
    );
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() =>
      expect(screen.queryByTestId('cloud-finalize-failed-relinks')).not.toBeInTheDocument(),
    );
  });

  it('lists failed relinks and retries them', async () => {
    const failed = { ...handoff, failedRelinks: [{ cardId: 'card-9', error: 'HTTP 500' }] };
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: failed,
      runStatus: 'pushed',
      terminal: true,
      error: null,
    });
    mocked.retryCloudRelink.mockResolvedValue({ handoff, relink: { relinked: ['card-9'] } });
    render(<CloudFinalizeCard sessionId="s1" />);

    expect(await screen.findByTestId('cloud-finalize-failed-relinks')).toHaveTextContent(
      'card-9: HTTP 500',
    );
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() =>
      expect(screen.queryByTestId('cloud-finalize-failed-relinks')).not.toBeInTheDocument(),
    );
    expect(mocked.retryCloudRelink).toHaveBeenCalledWith('s1');
  });
});

/** The dialog and card wired the way App wires them. */
function SessionWithCloudFinalize() {
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Finalize
      </button>
      <CloudFinalizeCard sessionId="s1" refreshKey={refresh} />
      {open ? (
        <CloudFinalizeDialog
          sessionId="s1"
          onClose={() => setOpen(false)}
          onHandedOff={vi.fn()}
          onAttempted={() => setRefresh((n) => n + 1)}
        />
      ) : null}
    </>
  );
}

describe('dialog and card together', () => {
  it('shows the pending lock after a failed attempt that left the branch pushed', async () => {
    mocked.getCloudFinalizeStatus.mockRejectedValueOnce(
      Object.assign(new Error('not'), { status: 404, code: 'not_handed_off' }),
    );
    mocked.getCloudFinalize.mockResolvedValue(state());
    mocked.startCloudFinalize.mockRejectedValue(
      Object.assign(new Error('Pushed feature, but the handoff did not go through'), {
        code: 'remote_unreachable',
      }),
    );
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: { ...handoff, status: 'pushed', cloudSessionId: null, sessionUrl: null },
      runStatus: null,
      terminal: false,
      error: null,
      pollError: null,
    });
    render(<SessionWithCloudFinalize />);
    await waitFor(() => expect(mocked.getCloudFinalizeStatus).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('cloud-finalize-card')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Finalize'));
    fireEvent.click(await screen.findByTestId('cloud-finalize-submit'));
    expect(await screen.findByTestId('cloud-finalize-error')).toHaveTextContent(
      'handoff did not go through',
    );
    expect(await screen.findByTestId('cloud-finalize-lock')).toHaveTextContent('not confirmed yet');
  });
});

describe('nextCloudPollDelay', () => {
  it('backs off while nothing changes and resets on a change', () => {
    expect(nextCloudPollDelay(CLOUD_POLL_INITIAL_MS, false)).toBe(7_500);
    expect(nextCloudPollDelay(50_000, false)).toBe(CLOUD_POLL_MAX_MS);
    expect(nextCloudPollDelay(30_000, true)).toBe(CLOUD_POLL_INITIAL_MS);
    expect(nextCloudPollDelay(30_000, true, true)).toBe(45_000);
  });
});

describe('cloudFinalizeSurfaces', () => {
  const session = { id: 's1', use_worktree: 0 };
  const link = { hubId: 'h1', projectId: 'acme' };

  it('keeps the card after the project is unlinked; only Finalize needs the link', () => {
    expect(cloudFinalizeSurfaces(session, { id: 'p', remoteLink: link }, true)).toEqual({
      card: true,
      finalizeButton: true,
    });
    expect(cloudFinalizeSurfaces(session, { id: 'p' }, true)).toEqual({
      card: true,
      finalizeButton: false,
    });
  });

  it('offers no Finalize button for a GitHub-linked project; old links read as Hub', () => {
    expect(
      cloudFinalizeSurfaces(
        session,
        { id: 'p', remoteLink: { ...link, source: 'github', githubRepo: 'acme/web' } },
        true,
      ),
    ).toEqual({ card: true, finalizeButton: false });
    expect(
      cloudFinalizeSurfaces(session, { id: 'p', remoteLink: { ...link, source: 'hub' } }, true)
        .finalizeButton,
    ).toBe(true);
  });

  it('offers neither for worktree sessions or a hosted Hub', () => {
    const none = { card: false, finalizeButton: false };
    expect(
      cloudFinalizeSurfaces({ ...session, use_worktree: 1 }, { remoteLink: link }, true),
    ).toEqual(none);
    expect(cloudFinalizeSurfaces(session, { remoteLink: link }, false)).toEqual(none);
  });
});

describe('CloudFinalizeCard failures and retry', () => {
  const gitOutput = ' ! [rejected]        feature -> feature (non-fast-forward)';
  const pushFailure = {
    code: 'push_failed',
    step: 'push',
    reason: 'diverged',
    message: `The remote feature has commits that your branch does not. In the terminal, bring them in (git pull --rebase agenthub feature), then Retry. Finalize never force-pushes.\n\n${gitOutput}`,
    gitOutput,
    branch: 'feature',
    automation: 'push',
    retry: 'retry',
    createdAt: '',
  };

  it('shows a rejected push with the git error and retries with the same level', async () => {
    mocked.getCloudFinalizeStatus
      .mockResolvedValueOnce({
        handoff: null,
        failure: pushFailure,
        runStatus: null,
        terminal: false,
        error: null,
        pollError: null,
      })
      .mockResolvedValue({
        handoff,
        failure: null,
        runStatus: 'queued',
        terminal: false,
        error: null,
      });
    mocked.startCloudFinalize.mockResolvedValue({ handoff, relink: {}, created: true });
    const onChange = vi.fn();
    render(<CloudFinalizeCard sessionId="s1" onHandoffChange={onChange} />);

    const panel = await screen.findByTestId('cloud-finalize-failure');
    expect(panel).toHaveTextContent('Push rejected: the remote branch has other commits');
    expect(panel).toHaveTextContent('git pull --rebase agenthub feature');
    expect(screen.getByTestId('cloud-finalize-git-output')).toHaveTextContent('non-fast-forward');
    expect(panel.textContent).not.toMatch(/[–—]/);

    fireEvent.click(screen.getByTestId('cloud-finalize-retry'));
    await waitFor(() =>
      expect(mocked.startCloudFinalize).toHaveBeenCalledWith('s1', { automation: 'push' }),
    );
    expect(onChange).toHaveBeenCalledWith(handoff);
    expect(await screen.findByTestId('cloud-finalize-status')).toHaveTextContent('Queued');
    expect(screen.queryByTestId('cloud-finalize-failure')).not.toBeInTheDocument();
  });

  it('offers a re-push of HEAD when the remote branch moved', async () => {
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: null,
      failure: {
        ...pushFailure,
        code: 'head_mismatch',
        step: 'handoff',
        reason: null,
        gitOutput: null,
        retry: 'repush',
        message: 'Someone else pushed to feature after your push.',
      },
      runStatus: null,
      terminal: false,
      error: null,
    });
    render(<CloudFinalizeCard sessionId="s1" />);
    expect(await screen.findByTestId('cloud-finalize-retry')).toHaveTextContent(
      'Re-push current HEAD',
    );
    expect(screen.getByTestId('cloud-finalize-failure')).toHaveTextContent(
      'The remote branch moved after your push',
    );
  });

  it('keeps a pushed handoff pending with the handoff error and Retry', async () => {
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: { ...handoff, status: 'pushed', cloudSessionId: null, sessionUrl: null },
      failure: {
        ...pushFailure,
        code: 'remote_unreachable',
        step: 'handoff',
        reason: null,
        gitOutput: null,
        message: 'Pushed feature, but the handoff did not go through: remote Hub unreachable.',
      },
      runStatus: null,
      terminal: false,
      error: null,
    });
    mocked.startCloudFinalize.mockRejectedValue(
      Object.assign(new Error('still down'), { code: 'remote_unreachable' }),
    );
    render(<CloudFinalizeCard sessionId="s1" />);
    expect(await screen.findByTestId('cloud-finalize-failure')).toHaveTextContent(
      'Pushed, but the handoff did not go through',
    );
    expect(screen.getByTestId('cloud-finalize-lock')).toHaveTextContent('not confirmed yet');
    fireEvent.click(screen.getByTestId('cloud-finalize-retry'));
    await waitFor(() => expect(mocked.startCloudFinalize).toHaveBeenCalled());
    await waitFor(() => expect(mocked.getCloudFinalizeStatus).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['failed', 'cloud-finalize-run-failed', 'Open the failed cloud run'],
    ['cancelled', 'cloud-finalize-run-failed', 'Open the failed cloud run'],
    ['disputed', 'cloud-finalize-needs-person', 'Open the cloud run'],
    ['stalled_no_response', 'cloud-finalize-needs-person', 'Open the cloud run'],
  ])('shows a %s cloud run with a link to it', async (runStatus, testId, linkText) => {
    mocked.getCloudFinalizeStatus.mockResolvedValue({
      handoff: { ...handoff, finalizeRunId: 'run-1', remoteError: 'Checks failed: unit' },
      failure: null,
      runStatus,
      terminal: true,
      error: 'Checks failed: unit',
    });
    render(<CloudFinalizeCard sessionId="s1" />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    const link = screen.getByTestId('cloud-finalize-link');
    expect(link).toHaveTextContent(linkText);
    // Opens the cloud session on the recorded run, not just the session.
    expect(link).toHaveAttribute('href', `${handoff.sessionUrl}#/chat?run=run-1`);
    expect(screen.getByTestId('cloud-finalize-run-id')).toHaveTextContent('Run run-1');
    expect(screen.getByText('Checks failed: unit')).toBeInTheDocument();
  });
});

describe('cloud run links', () => {
  const url = 'https://hub.example.com/#/chat?project=acme&session=c1&agent=dev';

  it('adds the run to the cloud session link', () => {
    expect(cloudRunUrl({ sessionUrl: url, finalizeRunId: 'run 1' })).toBe(`${url}&run=run%201`);
    expect(cloudRunUrl({ sessionUrl: url, finalizeRunId: null })).toBe(url);
    expect(cloudRunUrl({ sessionUrl: null, finalizeRunId: 'r' })).toBeNull();
  });

  it('finds the last message the run wrote', () => {
    const meta = (kind: string, runId: string) => JSON.stringify({ kind, runId });
    const messages = [
      { id: 'm1', metadata: meta('finalize_run_started', 'run-1') },
      { id: 'm2', metadata: meta('finalize_run_terminal', 'run-1') },
      { id: 'm3', metadata: meta('finalize_run_started', 'run-2') },
      { id: 'm4', metadata: null },
    ];
    expect(findFinalizeRunMessageId(messages, 'run-1')).toBe('m2');
    expect(findFinalizeRunMessageId(messages, 'run-2')).toBe('m3');
    expect(findFinalizeRunMessageId(messages, 'run-9')).toBeNull();
  });
});
