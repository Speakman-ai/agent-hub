import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNNING_ENVIRONMENTS_POLL_MS,
  type RunningEnvironmentWire,
  type RunningEnvironmentsWire,
} from '@shared/utils/runningEnvironments';
import RunningEnvironmentsSection from './RunningEnvironmentsSection';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({
  api: {
    getRunningEnvironments: vi.fn(),
    stopRunningEnvironment: vi.fn(),
    stopAllQaEnvironments: vi.fn(),
  },
}));
const get = vi.mocked(api.getRunningEnvironments);
const NOW = 1_800_000_000_000;
const MIN = 60_000;

const env = (over: Partial<RunningEnvironmentWire> = {}): RunningEnvironmentWire => ({
  kind: 'qa',
  id: 'q1',
  project: { state: 'known', id: 'shop', name: 'Shop' },
  purpose: 'finalize',
  runId: 'run-12345',
  session: { id: 's1', agentId: 'dev' },
  prNumber: null,
  commit: 'abc1234',
  runsOn: 'fleet',
  runner: null,
  status: 'ready',
  waitingReason: null,
  createdAt: NOW - 5 * MIN,
  deadlineAt: NOW + 40 * MIN,
  cleanup: null,
  canStop: true,
  ...over,
});
const pr = env({ kind: 'pr', id: 'p1', runId: null, session: null, prNumber: 12 });
const answer = (
  environments: RunningEnvironmentWire[],
  over: Partial<RunningEnvironmentsWire> = {},
): RunningEnvironmentsWire => ({
  organization: 'Acme',
  now: NOW,
  environments,
  qaSlots: { used: 2, perHub: 20, perProject: 5 },
  sweep: { removed24h: 0, removed7d: 0, entries: [] },
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('RunningEnvironmentsSection', () => {
  it('says when nothing is running, and offers nothing to stop', async () => {
    get.mockResolvedValue(answer([]));
    render(<RunningEnvironmentsSection />);
    expect(await screen.findByText('Nothing is running.')).toBeInTheDocument();
    expect(screen.queryByTestId('stop-all-qa')).toBeNull();
    expect(screen.getByText(/Acme · 2 of 20 QA slots/)).toBeInTheDocument();
  });

  it('links each to its Finalize run or pull request, unless it is hidden', async () => {
    get.mockResolvedValue(
      answer([
        env(),
        pr,
        env({ id: 'h', project: { state: 'hidden' }, runId: null, session: null }),
      ]),
    );
    render(<RunningEnvironmentsSection />);
    expect(await screen.findByRole('link', { name: 'Finalize run run-1234' })).toHaveAttribute(
      'href',
      '#/chat?session=s1&agent=dev&run=run-12345',
    );
    expect(screen.getByRole('link', { name: 'PR #12' })).toHaveAttribute(
      'href',
      '#/pulls/shop?pr=12',
    );
    const hidden = screen.getByTestId('environment-h');
    expect(hidden).toHaveTextContent('Private or removed project');
    expect(within(hidden).queryByRole('link')).toBeNull();
  });

  it('shows why a cleanup fails and what the sweep did', async () => {
    const cleanup = {
      attempts: 4,
      since: 0,
      nextAt: NOW + 10 * MIN,
      error: 'docker is down',
      stuck: true,
    };
    get.mockResolvedValue(
      answer([env({ status: 'stopped', cleanup })], {
        sweep: {
          removed24h: 1,
          removed7d: 3,
          entries: [
            {
              outcome: 'removed',
              kind: 'local',
              owner: null,
              reason: 'no environment record names it',
              error: null,
              attempts: 1,
              at: NOW - MIN,
            },
          ],
        },
      }),
    );
    render(<RunningEnvironmentsSection />);
    const row = await screen.findByTestId('environment-q1');
    expect(row).toHaveTextContent('Cleanup failed 4 times, retrying in 10 minutes');
    expect(row).toHaveTextContent('docker is down');
    const sweep = screen.getByTestId('environment-sweep');
    expect(sweep).toHaveTextContent('1 removed in the last 24 hours, 3 in the last 7 days');
    expect(sweep).toHaveTextContent('Because no environment record names it');
  });

  it('stops one only after a confirm that says what happens', async () => {
    get.mockResolvedValue(answer([env(), pr]));
    vi.mocked(api.stopRunningEnvironment).mockResolvedValue({ stopped: true });
    render(<RunningEnvironmentsSection />);
    fireEvent.click(await screen.findByTestId('environment-stop-q1'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('recorded as not verified, not as a fault in the change');
    fireEvent.click(within(dialog).getByText('Cancel'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.stopRunningEnvironment).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('environment-stop-p1'));
    fireEvent.click(screen.getByTestId('stop-environment-confirm'));
    await waitFor(() => expect(api.stopRunningEnvironment).toHaveBeenCalledWith('pr', 'p1'));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it('stops all QA environments, and keeps the reason when that fails', async () => {
    get.mockResolvedValue(answer([env(), env({ id: 'q2' }), pr]));
    vi.mocked(api.stopAllQaEnvironments).mockRejectedValue(new Error('no'));
    render(<RunningEnvironmentsSection />);
    fireEvent.click(await screen.findByTestId('stop-all-qa'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Stop all 2 QA environments?');
    fireEvent.click(screen.getByTestId('stop-environment-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('no');
  });

  it('refreshes by itself while open, and stops when closed', async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(answer([]));
    const { unmount } = render(<RunningEnvironmentsSection />);
    await act(() => vi.advanceTimersByTimeAsync(RUNNING_ENVIRONMENTS_POLL_MS));
    expect(get).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(3 * RUNNING_ENVIRONMENTS_POLL_MS);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
