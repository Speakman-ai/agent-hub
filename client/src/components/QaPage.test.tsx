import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinalizeQaProgress } from '@shared/utils/finalizeQaProgress';
import type { QaHistoryEntry, QaHistoryPage } from '@shared/utils/qaHistory';
import type { QaReport } from '@shared/utils/qaReport';

const api = vi.hoisted(() => ({
  listQaHistory: vi.fn(),
  getQaReport: vi.fn(),
  markQaMissed: vi.fn(),
  clearQaMissed: vi.fn(),
  getQaHistoryEntry: vi.fn(),
  resolveQaHistoryLink: vi.fn(),
  getQaRunEvidence: vi.fn(),
  getQaRunEnvironmentLog: vi.fn(),
  fetchQaRunScreenshot: vi.fn(),
  getQaRunVideo: vi.fn(),
  getFinalizeQaRound: vi.fn(),
  getQaReadiness: vi.fn(),
  getFinalizeQaSetup: vi.fn(),
  getQaSetup: vi.fn(),
  getQaSetupLink: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import QaPage, { type QaPageProps } from './QaPage';

const entry = (id: string, over: Partial<QaHistoryEntry> = {}): QaHistoryEntry => ({
  id,
  name: `Change ${id}`,
  open: false,
  result: 'passed',
  tone: 'ok',
  headline: 'All 2 cases passed',
  reason: null,
  mode: 'advisory',
  casesPassed: 2,
  casesTotal: 2,
  fixRounds: 0,
  at: Date.now() - 60_000,
  headSha: 'a'.repeat(40),
  videoMs: null,
  pullRequest: null,
  session: null,
  ...over,
});
const page = (over: Partial<QaHistoryPage> = {}): QaHistoryPage => ({
  open: [],
  entries: [],
  nextCursor: null,
  ...over,
});
const report = (over: Partial<QaReport> = {}): QaReport => {
  const none = { medianMs: null, slowestTenthMs: null, longestMs: null, count: 0 };
  return {
    ...{ days: 30, from: 0, to: 1, mode: 'advisory', partial: false },
    ...{ tested: 12, passed: 9, failed: 0, couldNotTest: 3, nothingToTest: 2 },
    reasons: [{ reason: 'qa_fault', changes: 3 }],
    outages: [{ from: 1_700_000_000_000, to: 1_700_000_600_000, changes: 3, ongoing: false }],
    ...{ caught: 1, caughtUnchecked: 0, wrong: 0, wrongChanges: 0, unsettled: 0 },
    ...{ flaky: 0, testData: 0, missed: 0, missedJudged: 0 },
    ...{ waited: none, fixing: none, startUp: none, testing: none },
    catches: [
      {
        ...{ entryId: '1', change: 'Change 1', caseId: 'c1', title: 'Pay', saw: 'No receipt.' },
        ...{ at: 1, videoRunId: 'q1' },
      },
    ],
    ...over,
  };
};
const round = (qaRunId: string): FinalizeQaProgress =>
  ({
    ...{ runId: 'f1', round: 1, headSha: 'a', mode: 'advisory', active: false },
    ...{ waitingForChecks: false, environment: null, plan: null, recheckQaRunId: null, qaRunId },
    ...{ watchable: false, followUp: null, withheld: false },
    cases: [
      {
        ...{ caseId: 'c1', number: 1, title: 'Pay', steps: 'Click Pay', expected: 'A receipt' },
        attempts: [{ qaRunId, verdict: 'pass' }],
      },
    ],
    outcome: {
      ...{ status: 'passed', mode: 'advisory', headSha: 'a', reasonCode: null, reason: null },
      ...{ qaRunId, cases: [{ caseId: 'c1', result: 'passed' }] },
    },
  }) as unknown as FinalizeQaProgress;

const show = (props: Partial<QaPageProps> = {}) => {
  const all: QaPageProps = {
    projectId: 'proj',
    projectName: 'Shop',
    finalizeQa: { mode: 'advisory' },
    onOpenSetup: vi.fn(),
    onOpenSession: vi.fn(),
    onOpenPull: vi.fn(),
    ...props,
  };
  const view = render(<QaPage {...all} />);
  return { ...all, rerender: (next: object) => view.rerender(<QaPage {...all} {...next} />) };
};
const rows = async () => {
  await screen.findAllByTestId('qa-entry');
  return screen.getAllByTestId('qa-entry');
};

beforeEach(() => {
  vi.resetAllMocks();
  api.listQaHistory.mockResolvedValue(page());
  api.getQaReport.mockReturnValue(new Promise(() => {}));
  api.getQaRunVideo.mockReturnValue(new Promise(() => {}));
  api.getQaReadiness.mockResolvedValue({
    ...{ level: null, canTurnOn: false, outOfDate: false, result: null, running: null },
  });
  api.getFinalizeQaSetup.mockResolvedValue({
    ...{ branch: 'main', environment: 'preview', gaps: [], configError: null },
  });
  api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
  api.getQaSetupLink.mockResolvedValue({ mayStart: true, hidden: false, offered: false });
});

describe('the list', () => {
  it('shows result, cases, fix rounds, video and links of each change', async () => {
    api.listQaHistory.mockResolvedValue(
      page({
        open: [
          entry('now', { open: true, result: 'running', tone: 'active', headline: 'Testing' }),
        ],
        entries: [
          entry('1', {
            result: 'failed',
            tone: 'bad',
            headline: '1 of 2 cases failed',
            casesPassed: 1,
            fixRounds: 3,
            videoMs: 65_000,
            pullRequest: { url: '/projects/proj/pulls/7', number: 7 },
            session: { id: 's1', agentId: 'dev' },
          }),
          entry('2'),
        ],
      }),
    );
    const { onOpenPull, onOpenSession } = show();
    const [now, failed, passed] = await rows();
    expect(screen.getByTestId('qa-open')).toContainElement(now!);
    expect(failed).toHaveTextContent('1 of 2 cases failed');
    expect(failed).toHaveTextContent('1 of 2 cases passed');
    expect(failed).toHaveTextContent('3 fix rounds');
    expect(failed).toHaveTextContent('Video 1:05');
    fireEvent.click(within(failed!).getByText('Pull request #7'));
    expect(onOpenPull).toHaveBeenCalledWith(7);
    fireEvent.click(within(failed!).getByText('Session'));
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's1');
    expect(within(passed!).queryByText('Session')).toBeNull();
  });

  it('asks the server to filter and search', async () => {
    show();
    expect(await screen.findByText(/Nothing has been tested yet/)).toBeInTheDocument();
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', { result: 'tested', q: '' });
    fireEvent.change(screen.getByLabelText('Result'), { target: { value: 'nothing_to_test' } });
    fireEvent.change(screen.getByLabelText('Search by change'), { target: { value: ' pay ' } });
    await waitFor(() =>
      expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', {
        result: 'nothing_to_test',
        q: 'pay',
      }),
    );
    expect(await screen.findByText('No results match.')).toBeInTheDocument();
  });

  it('loads older results behind the ones there, and keeps them over a refresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const at = (n: number) => ({ at: 1_700_000_000_000 - n * 1000 });
      api.listQaHistory.mockResolvedValueOnce(
        page({ entries: [entry('1', at(1)), entry('2', at(2))], nextCursor: 'c2' }),
      );
      show();
      await rows();
      api.listQaHistory.mockResolvedValueOnce(page({ entries: [entry('3', at(3))] }));
      fireEvent.click(screen.getByText('Older results'));
      await waitFor(() => expect(screen.getAllByTestId('qa-entry')).toHaveLength(3));
      expect(api.listQaHistory.mock.calls[1]![1]).toMatchObject({ cursor: 'c2' });
      expect(screen.queryByText('Older results')).toBeNull();

      api.listQaHistory.mockResolvedValueOnce(
        page({ entries: [entry('0', at(0)), entry('1', at(1))], nextCursor: 'c1' }),
      );
      const detail = { type: 'finalize_run_completed', project_id: 'proj' };
      window.dispatchEvent(new CustomEvent('finalize_run_completed', { detail }));
      await act(() => vi.advanceTimersByTimeAsync(2000));
      const names = screen
        .getAllByTestId('qa-entry')
        .map((r) => r.querySelector('button')!.textContent);
      expect(names).toEqual(['Change 0', 'Change 1', 'Change 2', 'Change 3']);

      window.dispatchEvent(
        new CustomEvent('finalize_run_completed', { detail: { ...detail, project_id: 'other' } }),
      );
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(api.listQaHistory).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an answer that comes after another project was opened', async () => {
    let late!: (p: QaHistoryPage) => void;
    api.listQaHistory.mockReturnValueOnce(new Promise((r) => (late = r)));
    const { rerender } = show();
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('new')] }));
    rerender({ projectId: 'other' });
    await rows();
    await act(async () => late(page({ entries: [entry('old')] })));
    expect(screen.queryByText('Change old')).toBeNull();
  });

  it('says so when it cannot be read, and tries again', async () => {
    api.listQaHistory.mockRejectedValueOnce(new Error('x'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
    fireEvent.click(screen.getByText('Try again'));
    await rows();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the setup level and the next step on top', async () => {
    const { onOpenSetup } = show({ finalizeQa: { mode: 'off' } });
    const line = await screen.findByTestId('qa-setup-summary');
    fireEvent.click(within(line).getByText('Open settings'));
    expect(onOpenSetup).toHaveBeenCalled();
  });
});

describe('one result', () => {
  const detail = { entry: entry('1'), rounds: [{ key: 'k', at: 1, progress: round('q1') }] };

  it('shows each case with what QA saw, without the session', async () => {
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
    api.getQaHistoryEntry.mockResolvedValue(detail);
    api.getQaRunEvidence.mockResolvedValue({
      report: {
        cases: [
          {
            number: 1,
            attempts: [
              {
                ...{ qaRunId: 'q1', verdict: 'pass', actual: 'It showed one', notes: '' },
                ...{ evidence: null, screenshots: [] },
              },
            ],
          },
        ],
      },
    });
    show();
    fireEvent.click(within((await rows())[0]!).getByText('Change 1'));
    fireEvent.click(await screen.findByText('1. Pay'));
    expect(screen.getByText('Click Pay')).toBeInTheDocument();
    expect(screen.getByText('A receipt')).toBeInTheDocument();
    expect(await screen.findByText('It showed one')).toBeInTheDocument();
    expect(screen.getByText('Its session is no longer available.')).toBeInTheDocument();
    expect(api.getQaRunEvidence).toHaveBeenCalledWith('proj', 'q1', expect.anything());
    expect(api.getFinalizeQaRound).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('All results'));
    expect(await screen.findByTestId('qa-page')).toBeInTheDocument();
  });

  it('opens from a pull request link, with its video', async () => {
    api.resolveQaHistoryLink.mockResolvedValue({ kind: 'entry', id: '1' });
    api.getQaHistoryEntry.mockResolvedValue(detail);
    const onLinkConsumed = vi.fn();
    const link = { planId: 'p1', runId: 'q1', caseId: null };
    show({ link, onLinkConsumed });
    expect(await screen.findByTestId('qa-video-dialog')).toBeInTheDocument();
    expect(api.resolveQaHistoryLink).toHaveBeenCalledWith('proj', link);
    expect(api.getQaRunVideo).toHaveBeenCalledWith('proj', 'q1');
    expect(onLinkConsumed).toHaveBeenCalled();
  });

  it('opens one player when a later round kept the pass of the linked run', async () => {
    api.resolveQaHistoryLink.mockResolvedValue({ kind: 'entry', id: '1' });
    api.getQaHistoryEntry.mockResolvedValue({
      entry: entry('1'),
      rounds: [
        { key: 'kept', at: 2, progress: { ...round('q1'), round: 2 } },
        { key: 'tested', at: 1, progress: round('q1') },
      ],
    });
    show({ link: { planId: 'p1', runId: 'q1', caseId: null } });
    // `findBy` fails on two.
    expect(await screen.findByTestId('qa-video-dialog')).toHaveTextContent('QA · round 1');
    fireEvent.click(screen.getByLabelText('Close video'));
    expect(screen.queryByTestId('qa-video-dialog')).toBeNull();
    expect(screen.getAllByTestId('qa-detail-round')).toHaveLength(2);
  });

  it('drops an older page that arrives after the list started over', async () => {
    let late!: (p: QaHistoryPage) => void;
    api.listQaHistory
      .mockResolvedValueOnce(page({ entries: [entry('3', { at: 3 })], nextCursor: 'c3' }))
      .mockReturnValueOnce(new Promise((r) => (late = r)))
      .mockResolvedValueOnce(page({ entries: [entry('7', { at: 7 })], nextCursor: 'c7' }));
    show();
    await rows();
    fireEvent.click(screen.getByText('Older results'));
    window.dispatchEvent(new Event('agenthub:ws_reconnected'));
    await screen.findByText('Change 7');
    await act(async () => late(page({ entries: [entry('2', { at: 2 })] })));
    expect(screen.queryByText('Change 2')).toBeNull();
    expect(screen.getByText('Older results')).toBeEnabled();
  });

  it.each([
    ['removed_plan', /hand-written QA plan/],
    ['not_found', /does not exist/],
  ])('explains a link that leads nowhere: %s', async (kind, text) => {
    api.resolveQaHistoryLink.mockResolvedValue({ kind });
    show({ link: { planId: 'p1', runId: null, caseId: null } });
    expect(await screen.findByTestId('qa-link-notice')).toHaveTextContent(text);
    expect(screen.getByTestId('qa-page')).toBeInTheDocument();
  });
});

describe('the report', () => {
  it('advises, and each number shows its changes in the list', async () => {
    api.getQaReport.mockResolvedValue(report());
    show();
    const box = await screen.findByTestId('qa-report');
    expect(api.getQaReport).toHaveBeenCalledWith('proj', 30);
    expect(within(box).getByTestId('qa-report-advice')).toHaveTextContent(/^Stay on Advisory: /);
    expect(within(box).getByTestId('qa-report-could_not_test')).toHaveTextContent('3 of 12');
    expect(within(box).getByTestId('qa-report-outage')).toHaveTextContent('That hit 3 changes');
    expect(within(box).getByTestId('qa-report-missed')).toBeDisabled();

    fireEvent.click(within(box).getByText('QA itself broke: 3'));
    const match = { result: 'all', q: '', group: 'could_not_test.qa_fault', days: 30 };
    await waitFor(() => expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', match));
    expect(screen.getByTestId('qa-match')).toHaveTextContent('QA itself broke, last 30 days');

    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '7' } });
    await waitFor(() => expect(api.getQaReport).toHaveBeenLastCalledWith('proj', 7));
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', { ...match, days: 7 });

    fireEvent.click(screen.getByText('Show all changes'));
    await waitFor(() =>
      expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', { result: 'tested', q: '' }),
    );
    expect(screen.queryByTestId('qa-match')).toBeNull();
  });

  it('opens a caught bug with its video', async () => {
    api.getQaReport.mockResolvedValue(report());
    api.getQaHistoryEntry.mockResolvedValue({
      ...{ entry: entry('1'), rounds: [{ key: 'k', at: 1, progress: round('q1') }] },
    });
    show();
    const catches = await screen.findByTestId('qa-report-catches');
    expect(catches).toHaveTextContent('No receipt.');
    fireEvent.click(within(catches).getByText('Watch video'));
    await screen.findByTestId('qa-detail');
    await waitFor(() => expect(api.getQaRunVideo).toHaveBeenCalled());
    expect(api.getQaRunVideo.mock.calls[0]!.slice(0, 2)).toEqual(['proj', 'q1']);
  });

  it('gives no advice over a part of the project, and says so', async () => {
    api.getQaReport.mockResolvedValue(report({ partial: true }));
    show();
    expect(await screen.findByText(/only the changes you can see/)).toBeInTheDocument();
    expect(screen.queryByTestId('qa-report-advice')).toBeNull();
  });

  it('says when nothing was tested, and leaves the list alone when it cannot be read', async () => {
    const zero = { tested: 0, passed: 0, couldNotTest: 0, nothingToTest: 0, caught: 0 };
    api.getQaReport.mockResolvedValue(report({ ...zero, reasons: [], outages: [], catches: [] }));
    show();
    expect(await screen.findByText(/did not test anything in this period/)).toBeInTheDocument();
    api.getQaReport.mockRejectedValue(new Error('x'));
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '90' } });
    expect(await screen.findByText(/report could not be loaded/)).toBeInTheDocument();
    expect(screen.getByTestId('qa-empty')).toBeInTheDocument();
  });
});

describe('"QA missed this"', () => {
  const open = async (over: Partial<QaHistoryEntry> = {}) => {
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1', over)] }));
    api.getQaHistoryEntry.mockResolvedValue({ entry: entry('1', over), rounds: [] });
    show();
    fireEvent.click(await screen.findByText('Change 1'));
    await screen.findByText('Its session is no longer available.');
  };

  it('is saved with a note, then shows who said so', async () => {
    await open();
    fireEvent.click(screen.getByText('QA missed this'));
    fireEvent.change(screen.getByLabelText('What did it miss? (optional)'), {
      target: { value: 'Wrong total' },
    });
    const missed = { note: 'Wrong total', by: 'ann', at: 1 };
    api.markQaMissed.mockResolvedValue(entry('1', { missed }));
    api.getQaHistoryEntry.mockResolvedValue({ entry: entry('1', { missed }), rounds: [] });
    fireEvent.click(screen.getByText('Mark as missed'));
    expect(await screen.findByText(/Marked by ann/)).toBeInTheDocument();
    expect(api.markQaMissed).toHaveBeenCalledWith('proj', '1', 'Wrong total');

    api.clearQaMissed.mockResolvedValue(entry('1'));
    api.getQaHistoryEntry.mockResolvedValue({ entry: entry('1'), rounds: [] });
    fireEvent.click(screen.getByText('Undo'));
    await waitFor(() => expect(screen.queryByText(/Marked by/)).toBeNull());
    expect(api.clearQaMissed).toHaveBeenCalledWith('proj', '1');
  });

  it('keeps the note when saving fails', async () => {
    await open();
    fireEvent.click(screen.getByText('QA missed this'));
    api.markQaMissed.mockRejectedValue(new Error('x'));
    fireEvent.change(screen.getByLabelText(/What did it miss/), { target: { value: 'Total' } });
    fireEvent.click(screen.getByText('Mark as missed'));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved');
    expect(screen.getByLabelText(/What did it miss/)).toHaveValue('Total');
  });

  it('is not offered for a change QA skipped', async () => {
    await open({ result: 'skipped' });
    expect(screen.queryByTestId('qa-missed')).toBeNull();
  });
});
