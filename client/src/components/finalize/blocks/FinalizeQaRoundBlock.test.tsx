import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(vi as any).mock('../../../utils/api.js', () => ({
  api: {
    getFinalizeQaRound: vi.fn(),
    getFinalizeQaEnvironmentLog: vi.fn(),
    fetchFinalizeQaScreenshot: vi.fn(),
    getQaSetupLink: vi.fn(),
    setQaSetupLinkHidden: vi.fn(),
    startQaSetup: vi.fn(),
    getQaRunVideo: vi.fn(),
  },
}));
(vi as any).mock('../../../hooks/useFinalizeRun.js', () => ({ useFinalizeRun: vi.fn() }));

import { summarizeFinalizeQa } from '@shared/utils/finalizeQaProgress';
import { useFinalizeRun } from '../../../hooks/useFinalizeRun';
import { api } from '../../../utils/api';
import ChatMessage from '../../ChatMessage';
import FinalizeQaBrowserView from '../FinalizeQaBrowserView';
import FinalizeQaLiveBlock from '../FinalizeQaLiveBlock';

const attempt = (qaRunId: string, verdict: string | null) => ({ qaRunId, verdict });
const caseOf = (number: number, ...attempts: any[]) => ({
  caseId: `c${number}`,
  number,
  title: `Case ${number}`,
  steps: `Steps ${number}`,
  expected: `Expected ${number}`,
  attempts,
});
const judged = (number: number, result: string, over: any = {}) => ({
  caseId: `c${number}`,
  number,
  title: `Case ${number}`,
  result,
  reasonCode: null,
  attempts: [],
  dispute: null,
  ...over,
});
const progress = (over: any = {}) => ({
  runId: 'run-1',
  round: 1,
  headSha: 'a'.repeat(40),
  mode: 'advisory',
  active: false,
  waitingForChecks: false,
  environment: {
    id: 'env-1',
    status: 'stopped',
    waitingReason: null,
    detail: null,
    number: 1,
    startedAt: 1_000,
    readyAt: 41_000,
  },
  plan: { state: 'ready', source: 'agent', reason: null, omittedCases: 0 },
  qaRunId: 'q1',
  recheckQaRunId: null,
  watchable: false,
  cases: [caseOf(1, attempt('q1', 'pass'))],
  outcome: null,
  followUp: { kind: 'none' },
  withheld: false,
  ...over,
});
const outcome = (status: string, over: any = {}) => ({
  status,
  mode: 'advisory',
  headSha: 'a'.repeat(40),
  reasonCode: null,
  reason: null,
  ...over,
});

const show = (p: any, props: any = {}) =>
  render(
    <ChatMessage
      {...props}
      message={{
        id: 'm1',
        session_id: 's1',
        role: 'system',
        content: 'QA · round 1',
        metadata: JSON.stringify({ kind: 'finalize_qa_round', runId: 'run-1', progress: p }),
      }}
    />,
  );
const text = (id: string) => screen.getByTestId(id).textContent;

beforeEach(() => vi.clearAllMocks());

describe('a recorded QA round', () => {
  it('passed', () => {
    show(progress({ outcome: outcome('passed', { cases: [judged(1, 'passed')] }) }));
    expect(text('finalize-qa-headline')).toBe('The only case passed');
    expect(screen.queryByTestId('finalize-qa-consequence')).toBeNull();
  });

  it('marks the cases approved before the build and the ones added from the diff', () => {
    show(
      progress({
        plan: {
          ...{ state: 'ready', source: 'card_plan', reason: null, omittedCases: 0 },
          approvedBy: 'auto',
        },
        cases: [
          { ...caseOf(1), origin: 'approved' },
          { ...caseOf(2), origin: 'diff' },
        ],
      }),
    );
    expect(screen.getAllByTestId('finalize-qa-case-origin').map((e) => e.textContent)).toEqual([
      'Approved before the build',
      'Added from the diff',
    ]);
    expect(text('finalize-qa-stage-cases')).toContain('Approved automatically.');
  });

  it('flaky, and a case QA could not check', () => {
    show(
      progress({
        cases: [caseOf(1), caseOf(2)],
        outcome: outcome('not_verified', {
          reason: '1 of 2 cases could be verified.',
          cases: [judged(1, 'flaky'), judged(2, 'not_verified', { reasonCode: 'blocked' })],
        }),
      }),
    );
    expect(screen.getByText('Passed on the second try')).toBeInTheDocument();
    expect(screen.getByText('QA could not check this')).toBeInTheDocument();
    expect(text('finalize-qa-reason')).toBe('1 of 2 cases could be verified.');
    expect(text('finalize-qa-consequence')).toMatch(/advisory.*not held back/);
    expect(document.body.textContent).not.toMatch(/not_verified|blocked/);
  });

  it('missing test data: says which, and does not call it a failure', async () => {
    const wire = { qaRunId: 'q1', verdict: 'blocked', actual: 'Empty.', notes: '' };
    (api.getFinalizeQaRound as any).mockResolvedValue({
      report: {
        cases: [
          {
            number: 1,
            attempts: [
              { ...wire, missingData: 'An overdue invoice', evidence: null, screenshots: [] },
            ],
          },
        ],
      },
    });
    show(
      progress({
        cases: [caseOf(1, attempt('q1', 'blocked'))],
        outcome: outcome('not_verified', {
          reasonCode: 'missing_test_data',
          cases: [judged(1, 'not_verified', { reasonCode: 'missing_test_data' })],
        }),
      }),
    );
    expect(text('finalize-qa-headline')).toBe('Test data is missing for 1 of 1 case');
    fireEvent.click(screen.getByText('1. Case 1'));
    expect(await screen.findByText('Missing test data')).toBeInTheDocument();
    expect(screen.getByText('An overdue invoice')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/failed|missing_test_data/i);
  });

  it('failed: opens to what QA saw on each try, and loads images only then', async () => {
    const wire = (qaRunId: string, actual: string) => ({
      qaRunId,
      verdict: 'fail',
      actual,
      notes: '',
      evidence: { consoleErrors: ['TypeError: x'], failedRequests: [] },
      screenshots: [{ id: `shot-${qaRunId}`, filename: 'a.png', contentType: 'image/png' }],
    });
    (api.getFinalizeQaRound as any).mockResolvedValue({
      report: { cases: [{ number: 1, attempts: [wire('q1', 'Blank'), wire('q2', 'Still')] }] },
    });
    (api.fetchFinalizeQaScreenshot as any).mockRejectedValue(new Error('none'));
    show(
      progress({
        mode: 'required',
        withheld: true,
        recheckQaRunId: 'q2',
        cases: [caseOf(1, attempt('q1', 'fail'), attempt('q2', 'fail'))],
        outcome: outcome('failed', { reasonCode: 'cases_failed', cases: [judged(1, 'failed')] }),
        followUp: { kind: 'exhausted' },
      }),
    );
    expect(text('finalize-qa-consequence')).toMatch(/nothing was pushed.*run Finalize again/);
    expect(api.getFinalizeQaRound).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('1. Case 1'));
    expect(screen.getByText('Steps 1')).toBeInTheDocument();
    expect(screen.getByText('Expected 1')).toBeInTheDocument();
    const tries = await screen.findAllByTestId('finalize-qa-attempt');
    expect(tries.map((t) => within(t).getByText(/try/).textContent)).toEqual([
      'First try: failed',
      'Second try: failed',
    ]);
    expect(within(tries[0]!).getByText('Blank')).toBeInTheDocument();
    expect((api.fetchFinalizeQaScreenshot as any).mock.calls).toEqual([
      ['s1', 'q1', 'shot-q1'],
      ['s1', 'q2', 'shot-q2'],
    ]);
    fireEvent.click(screen.getByTestId('qa-screenshot-shot-q1'));
    expect(screen.getByTestId('qa-screenshot-viewer')).toBeInTheDocument();
  });

  it('app did not start: names the failure and opens the start log', async () => {
    (api.getFinalizeQaEnvironmentLog as any).mockResolvedValue({ lines: ['==> Migrate', 'Boom'] });
    show(
      progress({
        environment: {
          ...progress().environment,
          status: 'failed',
          readyAt: null,
          detail: '"Migrate" failed (exit 1).',
        },
        cases: [caseOf(1)],
        outcome: outcome('failed', { reasonCode: 'environment_failed', reason: 'x' }),
        followUp: { kind: 'fix', fixRound: 1, maxFixRounds: 3 },
      }),
    );
    expect(text('finalize-qa-headline')).toBe('The app did not start');
    expect(screen.getByText('"Migrate" failed (exit 1).')).toBeInTheDocument();
    expect(screen.getByText('Not tested')).toBeInTheDocument();
    expect(text('finalize-qa-consequence')).toBe('Sent to the agent to fix (fix round 1 of 3).');
    fireEvent.click(screen.getByTestId('finalize-qa-open-log'));
    expect(await screen.findByText('Boom')).toBeInTheDocument();
    expect(api.getFinalizeQaEnvironmentLog).toHaveBeenCalledWith('s1', 'env-1');
  });

  it('disputed: shows both sides and what the person can do', () => {
    const dispute = { finding: 'Unsorted.', reason: 'On purpose.', answer: 'Still unsorted.' };
    show(
      progress({
        mode: 'required',
        outcome: outcome('failed', { cases: [judged(1, 'upheld', { dispute })] }),
        followUp: { kind: 'disputed' },
      }),
    );
    expect(text('finalize-qa-consequence')).toMatch(/until you decide.*push anyway/);
    fireEvent.click(screen.getByText('1. Case 1'));
    const box = screen.getByTestId('finalize-qa-dispute').textContent;
    for (const side of Object.values(dispute)) expect(box).toContain(side);
  });

  it('nothing to test, cancelled and skipped give their reason', () => {
    const nothing = show(
      progress({
        cases: [],
        outcome: outcome('nothing_to_test', { reason: 'Only documentation changed.' }),
      }),
    );
    expect(text('finalize-qa-headline')).toBe('Nothing to test');
    expect(text('finalize-qa-reason')).toBe('Only documentation changed.');
    nothing.unmount();

    const cancelled = show(
      progress({
        outcome: outcome('not_verified', { reasonCode: 'round_ended' }),
        followUp: { kind: 'cancelled', why: 'checks_failed' },
      }),
    );
    expect(text('finalize-qa-headline')).toBe('QA cancelled');
    expect(text('finalize-qa-reason')).toMatch(/CI checks failed/);
    cancelled.unmount();

    show(progress({ outcome: outcome('skipped', { reason: 'This project has no QA agent.' }) }));
    expect(text('finalize-qa-skipped')).toBe('QA skipped. This project has no QA agent.');
    expect(screen.queryByTestId('finalize-qa-round-block')).toBeNull();
  });

  it('hides the plain note that repeats the round', () => {
    const note = (coveredByRound: boolean) => (
      <ChatMessage
        message={{
          id: 'n',
          role: 'system',
          content: 'Finalize QA failed.',
          metadata: JSON.stringify({ kind: 'finalize_qa_outcome', coveredByRound }),
        }}
      />
    );
    const { rerender } = render(note(true));
    expect(screen.queryByText(/Finalize QA failed/)).toBeNull();
    rerender(note(false));
    expect(screen.getByText(/Finalize QA failed/)).toBeInTheDocument();
  });
});

describe('the live QA block', () => {
  const live = (over: any, run: any = { id: 'run-1', status: 'running', phase: 'qa' }) =>
    (useFinalizeRun as any).mockReturnValue({
      run,
      qaProgress: over && progress({ active: true, followUp: null, ...over }),
    });

  it('shows a stage a reload lands in the middle of, and moves with it', () => {
    live({ cases: [caseOf(1, attempt('q1', 'pass')), caseOf(2, attempt('q1', null))] });
    const { rerender } = render(<FinalizeQaLiveBlock sessionId="s1" />);
    expect(text('finalize-qa-stage-tests')).toBe('Testing in a browser: 1 of 2 done');
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    live({
      recheckQaRunId: 'q2',
      cases: [
        caseOf(1, attempt('q1', 'pass')),
        caseOf(2, attempt('q1', 'fail'), attempt('q2', null)),
      ],
    });
    rerender(<FinalizeQaLiveBlock sessionId="s1" />);
    expect(screen.getByText('Failed once, trying again')).toBeInTheDocument();
  });

  it('is absent with QA off and once the run is over', () => {
    live(null);
    const { rerender, container } = render(<FinalizeQaLiveBlock sessionId="s1" />);
    expect(container).toBeEmptyDOMElement();
    live({}, { id: 'run-1', status: 'cancelled', phase: 'qa' });
    rerender(<FinalizeQaLiveBlock sessionId="s1" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('offers watching only while a browser is driven', () => {
    live({ watchable: false });
    const { rerender } = render(<FinalizeQaLiveBlock sessionId="s1" />);
    expect(screen.queryByTestId('finalize-qa-watch-toggle')).toBeNull();
    live({ watchable: true });
    rerender(<FinalizeQaLiveBlock sessionId="s1" />);
    expect(screen.getByTestId('finalize-qa-watch-toggle')).toHaveTextContent('Watch live');
  });

  it('watches without a way to send input', () => {
    const socket: any = { send: vi.fn(), close: vi.fn() };
    const { unmount } = render(
      <FinalizeQaBrowserView sessionId="s1" webSocketFactory={() => socket} />,
    );
    act(() => {
      socket.onopen();
      socket.onmessage({ data: JSON.stringify({ type: 'frame', data: 'AA', url: '/board' }) });
    });
    const view = screen.getByTestId('finalize-qa-watch');
    expect(view).toHaveTextContent('/board');
    fireEvent.click(screen.getByTestId('finalize-qa-watch-frame'));
    fireEvent.keyDown(view, { key: 'a' });
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.send.mock.calls[0][0]).type).toBe('attach');
    unmount();
    expect(socket.close).toHaveBeenCalled();
  });
});

describe('the "Set up QA" link of a skipped round', () => {
  const skipped = (reasonCode: string) =>
    progress({ outcome: outcome('skipped', { reasonCode, reason: 'Skipped.' }) });
  const onOpenSession = vi.fn();
  const open = async (reasonCode: string, offered = true) => {
    (api.getQaSetupLink as any).mockResolvedValue({ mayStart: offered, hidden: false, offered });
    show(skipped(reasonCode), { projectId: 'p1', onOpenSession });
    await act(async () => {});
  };

  it('starts the setup session for people who may', async () => {
    (api.startQaSetup as any).mockResolvedValue({ sessionId: 's9', agentId: 'dev' });
    await open('no_environment');
    await act(async () => fireEvent.click(screen.getByText('Set up QA')));
    expect(api.startQaSetup).toHaveBeenCalledWith('p1');
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's9');
  });

  it('is left out where the server does not offer it, and for other skips', async () => {
    await open('no_environment', false);
    expect(screen.getByTestId('finalize-qa-skipped')).toBeInTheDocument();
    expect(screen.queryByText('Set up QA')).toBeNull();
    (api.getQaSetupLink as any).mockClear();
    await open('review_only_run');
    expect(api.getQaSetupLink).not.toHaveBeenCalled();
    expect(screen.queryByText('Set up QA')).toBeNull();
  });

  it('is hidden for the project, also in a window where someone else is looking', async () => {
    await open('no_qa_agent');
    await act(async () => fireEvent.click(screen.getByText('Hide this link for the project')));
    expect(api.setQaSetupLinkHidden).toHaveBeenCalledWith('p1', true);
    expect(screen.queryByText('Set up QA')).toBeNull();
    const send = () =>
      act(
        async () =>
          void window.dispatchEvent(
            new CustomEvent('qa_update', { detail: { projectId: 'p1', action: 'setup_updated' } }),
          ),
      );
    await send();
    expect(screen.getByText('Set up QA')).toBeInTheDocument();
    (api.getQaSetupLink as any).mockResolvedValue({ mayStart: true, hidden: true, offered: false });
    await send();
    expect(screen.queryByText('Set up QA')).toBeNull();
  });
});

describe('the video of a round', () => {
  const ready = (runId: string) => ({
    runId,
    state: 'ready',
    reason: null,
    durationMs: 60_000,
    sizeBytes: 1,
    parts: [{ index: 0, startMs: 0, durationMs: 60_000, sizeBytes: 1, url: `/${runId}` }],
    cases: [{ caseId: 'c1', ranges: [{ startMs: 9_000, endMs: 20_000 }] }],
    pauses: [],
    urlsExpireAt: null,
    deletedAt: null,
  });
  beforeEach(() => {
    vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(window.HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    (api.getQaRunVideo as any).mockImplementation(async (_p: string, id: string) => ready(id));
  });

  it.each(['passed', 'failed'])('has its button in the result line when QA %s', async (status) => {
    show(
      progress({
        outcome: outcome(status, { qaRunId: 'q1', cases: [judged(1, status)] }),
      }),
      { projectId: 'proj' },
    );
    const button = await screen.findByTestId('qa-video-watch');
    expect(button).toHaveTextContent('Watch video');
    expect(button.closest('header')).toContainElement(screen.getByTestId('finalize-qa-headline'));
    // The link on the row does not open the row.
    fireEvent.click(screen.getByRole('button', { name: 'Watch video: Case 1' }));
    expect(screen.queryByText('Steps 1')).toBeNull();
    expect(screen.getByTestId('qa-video-time')).toHaveTextContent('0:09 / 1:00');
    expect(screen.getByTestId('qa-video-case')).toHaveTextContent(
      status === 'passed' ? '1. Case 1Passed' : '1. Case 1Failed twice',
    );
  });

  it('shows both tries, each with what QA said on it', async () => {
    show(
      progress({
        cases: [
          caseOf(1, attempt('q1', 'fail'), attempt('q2', 'pass')),
          caseOf(2, attempt('q1', 'pass')),
        ],
        outcome: outcome('passed', {
          qaRunId: 'q1',
          recheckQaRunId: 'q2',
          cases: [
            judged(1, 'flaky', { attempts: [attempt('q1', 'fail'), attempt('q2', 'pass')] }),
            judged(2, 'passed', { attempts: [attempt('q1', 'pass')] }),
          ],
        }),
      }),
      { projectId: 'proj' },
    );
    const buttons = await screen.findAllByTestId('qa-video-watch');
    expect(buttons.map((b) => b.textContent)).toEqual([
      'Watch video, first try',
      'Watch video, second try',
    ]);
    const listed = () => screen.getAllByTestId('qa-video-case').map((c) => c.textContent);
    fireEvent.click(buttons[0]!);
    expect(listed()).toEqual(['1. Case 1Failed0:09', '2. Case 2PassedNot in the video']);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Second try' }));
    expect(listed()).toEqual(['1. Case 1Passed0:09']);
  });

  it('asks for none while the round runs', () => {
    show(progress({ active: true }), { projectId: 'proj' });
    expect(api.getQaRunVideo).not.toHaveBeenCalled();
  });

  it('is in the run summary too', async () => {
    render(
      <ChatMessage
        projectId="proj"
        message={{
          id: 'm2',
          role: 'system',
          content: '',
          metadata: JSON.stringify({
            kind: 'finalize_run_summary',
            runId: 'run-1',
            qa: summarizeFinalizeQa(
              outcome('passed', { qaRunId: 'q1', cases: [judged(1, 'passed')] }) as any,
            ),
          }),
        }}
      />,
    );
    const section = screen.getByTestId('finalize-summary-qa');
    fireEvent.click(await within(section).findByTestId('qa-video-watch'));
    expect(screen.getByTestId('qa-video-case')).toHaveTextContent('1. Case 1Passed');
  });
});
