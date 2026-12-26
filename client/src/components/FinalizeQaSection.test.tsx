import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FINALIZE_QA_SKIP_MESSAGES, type FinalizeQaGapCode } from '@shared/utils/finalizeQa';

const api = vi.hoisted(() => ({
  updateProject: vi.fn(),
  getFinalizeQaSetup: vi.fn(),
  addQaAgent: vi.fn(),
  listQaEnvironments: vi.fn(),
  createQaEnvironment: vi.fn(),
  deleteQaEnvironment: vi.fn(),
  getQaReadiness: vi.fn(),
  startQaReadiness: vi.fn(),
  cancelQaReadiness: vi.fn(),
  getQaSetup: vi.fn(),
  clearQaSetup: vi.fn(),
  startQaSetup: vi.fn(),
  getQaSetupLink: vi.fn(),
  setQaSetupLinkHidden: vi.fn(),
  fetchQaReadinessScreenshot: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import FinalizeQaSection from './FinalizeQaSection';

function setup(codes: FinalizeQaGapCode[] = [], over = {}) {
  return {
    branch: 'main',
    environment: codes.length ? null : 'dev_server',
    gaps: codes.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
    configError: null,
    ...over,
  };
}

const passed = { id: 'boot', status: 'passed', detail: 'It started.', nextStep: null };
const failedData = {
  id: 'data',
  status: 'failed',
  detail: 'Without data: Orders.',
  nextStep: 'Orders is empty: add orders to the seed.',
};
const check = (over = {}) => ({
  id: 'c1',
  projectId: 'p1',
  sessionId: null,
  branch: 'main',
  headSha: 'abcdef1234',
  status: 'finished',
  step: 'test',
  waitingReason: null,
  level: 'app_runs',
  checks: [passed, failedData],
  screens: [],
  error: null,
  qaRunId: null,
  promotedAt: null,
  startedAt: 1,
  finishedAt: 2,
  ...over,
});
/** The state after a finished check, or of a project that never had one. */
function readiness(result: any = null, over = {}) {
  const level = result?.level ?? null;
  return {
    level,
    outOfDate: false,
    result,
    running: null,
    lastAttempt: result,
    canTurnOn: level === 'testable' || level === 'production_like',
    gap: null,
    ...over,
  };
}
const link = (over = {}) => ({ mayStart: true, hidden: false, offered: false, ...over });

const onProjectsChange = vi.fn();
const onOpenPage = vi.fn();
const onAgentsChange = vi.fn();
const onOpenSession = vi.fn();

async function show(settings?: object) {
  const props = { projectId: 'p1', onProjectsChange, onOpenPage, onAgentsChange, onOpenSession };
  const view = render(<FinalizeQaSection {...props} settings={settings} />);
  await act(async () => {});
  return {
    ...view,
    update: (next: object) => view.rerender(<FinalizeQaSection {...props} settings={next} />),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  api.updateProject.mockResolvedValue({ id: 'p1' });
  api.getFinalizeQaSetup.mockResolvedValue(setup());
  api.listQaEnvironments.mockResolvedValue({ environments: [] });
  api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
  api.getQaReadiness.mockResolvedValue(readiness());
  api.getQaSetupLink.mockResolvedValue(link());
});

describe('FinalizeQaSection', () => {
  it('is off by default, without limits or accounts, and says how it differs from Run QA Tests', async () => {
    await show();
    expect(screen.getByLabelText(/^Off/)).toBeChecked();
    expect(screen.getByText(/"Run QA Tests" on a session is separate/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Advisory \(suggested start\)/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Fix rounds')).toBeNull();
    expect(screen.queryByTestId('finalize-qa-accounts')).toBeNull();
  });

  it('saves a mode, and shows the server error when that fails', async () => {
    await show();
    fireEvent.click(screen.getByLabelText(/^Advisory/));
    await waitFor(() => expect(onProjectsChange).toHaveBeenCalled());
    expect(api.updateProject).toHaveBeenCalledWith('p1', { finalizeQa: { mode: 'advisory' } });

    api.updateProject.mockRejectedValue(new Error('not allowed'));
    fireEvent.click(screen.getByLabelText(/^Required/));
    expect(await screen.findByTestId('finalize-qa-error')).toHaveTextContent('not allowed');
  });

  describe('guided setup', () => {
    const turnOn = (over = {}) => ({
      notApplicable: null,
      turnOn: {
        status: 'waiting_for_merge',
        sessionId: 's1',
        sessionName: '[QA Setup] Shop',
        agentId: 'dev',
        message: null,
        ...over,
      },
    });

    it('starts the session and opens it, and shows why it could not', async () => {
      await show();
      api.startQaSetup.mockRejectedValueOnce(new Error('Admin role required'));
      fireEvent.click(screen.getByText('Set up QA'));
      expect(await screen.findByRole('alert')).toHaveTextContent('Admin role required');
      api.startQaSetup.mockResolvedValue({ sessionId: 's1', agentId: 'dev' });
      fireEvent.click(screen.getByText('Set up QA'));
      await waitFor(() =>
        expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' }),
      );
    });

    it('is not offered where QA does not apply, until a person says it does', async () => {
      api.getQaSetup.mockResolvedValueOnce({
        notApplicable: { reason: 'It is a library.', at: 1 },
        turnOn: null,
      });
      await show();
      expect(screen.getByText(/does not apply to this project. It is a library/)).toBeVisible();
      expect(screen.queryByText('Set up QA')).toBeNull();
      fireEvent.click(screen.getByText('It does apply'));
      expect(await screen.findByText('Set up QA')).toBeInTheDocument();
    });

    it('says when QA will turn on, follows changes, and says why it did not', async () => {
      api.getQaSetup.mockResolvedValue(turnOn());
      await show();
      expect(screen.getByTestId('finalize-qa-next')).toHaveTextContent(
        /"\[QA Setup\] Shop" are merged/,
      );
      fireEvent.click(screen.getByText('Open session'));
      expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' });

      api.getQaSetup.mockResolvedValue(turnOn({ status: 'failed', message: 'Orders is empty.' }));
      const send = (detail: object) =>
        act(async () => void window.dispatchEvent(new CustomEvent('qa_update', { detail })));
      await send({ projectId: 'other', action: 'setup_updated' });
      expect(onProjectsChange).not.toHaveBeenCalled();
      await send({ projectId: 'p1', action: 'setup_updated' });
      expect(onProjectsChange).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('was not turned on. Orders is empty.');
      expect(screen.getByText('Dismiss')).toBeInTheDocument();
    });

    it('tells a person who may not start it who can', async () => {
      api.getQaSetupLink.mockResolvedValue(link({ mayStart: false }));
      await show();
      expect(screen.queryByText('Set up QA')).toBeNull();
      expect(screen.getByTestId('finalize-qa-next')).toHaveTextContent('An Admin can start');
    });
  });

  describe('the readiness display', () => {
    const next = () => screen.getByTestId('finalize-qa-next');
    const state = (key: string) =>
      screen.getByTestId(`finalize-qa-step-${key}`).getAttribute('data-state');
    const refuse = async () => {
      api.updateProject.mockRejectedValueOnce(
        Object.assign(new Error('409: no'), {
          code: 'finalize_qa_not_ready',
          body: { gap: { check: 'data', message: 'm', nextStep: 'n' } },
        }),
      );
      const view = await show();
      fireEvent.click(screen.getByLabelText(/^Required/));
      await waitFor(() =>
        expect(screen.getByTestId('finalize-qa-notice-refused')).toHaveTextContent('still off'),
      );
      return view;
    };

    it('shows the level, the failed check with its next step, and test accounts', async () => {
      api.getQaReadiness.mockResolvedValue(readiness(check()));
      await refuse();
      expect([state('app_runs'), state('testable'), state('production_like')]).toEqual([
        'done',
        'not_done',
        'not_done',
      ]);
      expect(next()).toHaveTextContent('failed at "Main screens show data". Without data: Orders.');
      expect(next()).toHaveTextContent('Orders is empty: add orders to the seed.');
      expect(screen.queryByTestId('finalize-qa-error')).toBeNull();
      expect(screen.getByTestId('finalize-qa-accounts')).toBeInTheDocument();
      expect(screen.queryByLabelText('Fix rounds')).toBeNull();
      api.startQaSetup.mockResolvedValue({ sessionId: 's1', agentId: 'dev' });
      fireEvent.click(screen.getByRole('button', { name: 'Fix it with an agent' }));
      await waitFor(() => expect(onOpenSession).toHaveBeenCalled());
    });

    it('turns the refused mode on anyway when asked to', async () => {
      await refuse();
      fireEvent.click(screen.getByRole('button', { name: 'Turn on anyway' }));
      await waitFor(() => expect(screen.queryByTestId('finalize-qa-notice-refused')).toBeNull());
      expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
        finalizeQa: { mode: 'required', overrideReadiness: true },
      });
    });

    it('runs the check, follows it, can cancel it, and then turns QA on', async () => {
      const running = check({ status: 'running', step: 'boot', level: null, checks: [] });
      api.getQaReadiness.mockResolvedValue(readiness(check()));
      await refuse();
      vi.useFakeTimers();
      try {
        api.startQaReadiness.mockResolvedValue({});
        api.getQaReadiness.mockResolvedValue(readiness(check(), { running }));
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check again' })));
        expect(next()).toHaveTextContent('step 2 of 3. Starting the app.');
        await act(async () =>
          fireEvent.click(screen.getByRole('button', { name: 'Cancel check' })),
        );
        expect(api.cancelQaReadiness).toHaveBeenCalledWith('p1');
        api.getQaReadiness.mockResolvedValue(readiness(check({ level: 'testable', checks: [] })));
        await act(async () => vi.advanceTimersByTimeAsync(3_000));
      } finally {
        vi.useRealTimers();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Turn on required mode' }));
      await waitFor(() =>
        expect(api.updateProject).toHaveBeenLastCalledWith('p1', {
          finalizeQa: { mode: 'required' },
        }),
      );
    });

    it('keeps an out-of-date level visible and offers to check again', async () => {
      const result = check({ level: 'testable', checks: [] });
      api.getQaReadiness.mockResolvedValue(readiness(result, { outOfDate: true }));
      await show({ mode: 'advisory' });
      expect(state('testable')).toBe('done');
      expect(screen.getByTestId('finalize-qa-notice-out_of_date')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(api.startQaReadiness).toHaveBeenCalledWith('p1'));
    });

    it('follows events about this project only', async () => {
      await show();
      api.getQaReadiness.mockResolvedValue(readiness(check({ level: 'testable', checks: [] })));
      const send = (detail: object) =>
        act(async () => void window.dispatchEvent(new CustomEvent('qa_update', { detail })));
      await send({ projectId: 'other', action: 'readiness_updated' });
      expect(state('testable')).toBe('not_checked');
      await send({ projectId: 'p1', action: 'readiness_updated' });
      expect(state('testable')).toBe('done');
    });

    it.each(['event', 'poll'])(
      'drops a gap that was closed elsewhere once a check ends, told by an %s',
      async (how) => {
        const running = check({ id: 'c2', status: 'running', level: null, checks: [] });
        api.getFinalizeQaSetup.mockResolvedValue(setup(['no_environment']));
        api.getQaReadiness.mockResolvedValue(readiness(null, how === 'poll' ? { running } : {}));
        vi.useFakeTimers();
        try {
          await show();
          api.getFinalizeQaSetup.mockResolvedValue(setup());
          api.getQaReadiness.mockResolvedValue(
            readiness(check({ id: 'c2', level: 'testable', checks: [] })),
          );
          await act(async () => {
            if (how === 'poll') await vi.advanceTimersByTimeAsync(3_000);
            else {
              const detail = { projectId: 'p1', action: 'readiness_updated' };
              window.dispatchEvent(new CustomEvent('qa_update', { detail }));
            }
          });
          await act(async () => {});
        } finally {
          vi.useRealTimers();
        }
        expect(state('testable')).toBe('done');
        expect(next()).toHaveAttribute('data-kind', 'turn_on');
      },
    );

    it('opens the screens of the last check, and loads a screenshot only then', async () => {
      const screens = [
        {
          name: 'Orders',
          route: '/orders',
          loaded: true,
          hasData: false,
          emptyByDesign: false,
          missing: 'orders',
          screenshotArtifactId: 'a1',
        },
      ];
      api.getQaReadiness.mockResolvedValue(readiness(check({ screens })));
      api.fetchQaReadinessScreenshot.mockRejectedValue(new Error('none'));
      await show();
      expect(screen.queryByText(/No data: orders/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'What the last check saw' }));
      expect(screen.getByText(/No data: orders/)).toBeInTheDocument();
      expect(api.fetchQaReadinessScreenshot).not.toHaveBeenCalled();
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Show the screenshot of Orders' })),
      );
      expect(api.fetchQaReadinessScreenshot).toHaveBeenCalledWith('p1', 'c1', 'a1');
    });

    it('recommends production-like data as optional, and records that it is there', async () => {
      api.getQaReadiness.mockResolvedValue(readiness(check({ level: 'testable', checks: [] })));
      await show({ mode: 'advisory' });
      const step = screen.getByTestId('finalize-qa-step-production_like');
      expect(step).toHaveTextContent('Recommended, optional');
      expect(step).toHaveTextContent('real volumes and odd values');
      expect(next()).toHaveAttribute('data-kind', 'add_production_data');
      fireEvent.click(screen.getByRole('switch'));
      await waitFor(() =>
        expect(api.updateProject).toHaveBeenCalledWith('p1', {
          finalizeQa: { productionLikeData: true },
        }),
      );
    });

    it('brings the hidden timeline link back', async () => {
      api.getQaSetupLink.mockResolvedValueOnce(link({ hidden: true }));
      await show();
      fireEvent.click(screen.getByRole('button', { name: 'Show it again' }));
      await waitFor(() => expect(screen.queryByText(/link is hidden/)).toBeNull());
      expect(api.setQaSetupLinkHidden).toHaveBeenCalledWith('p1', false);
    });
  });

  it('saves changed limits only, refuses invalid ones, and keeps edits over a mode change', async () => {
    const { update } = await show({ mode: 'advisory', maxCases: 12 });
    const save = screen.getByRole('button', { name: 'Save limits' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Time limit (minutes)'), { target: { value: '500' } });
    fireEvent.click(save);
    expect(screen.getByTestId('finalize-qa-error')).toHaveTextContent('from 1 to 180');
    expect(api.updateProject).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Time limit (minutes)'), { target: { value: '45' } });
    update({ mode: 'required', maxCases: 12 });
    fireEvent.click(save);
    await waitFor(() =>
      expect(api.updateProject).toHaveBeenCalledWith('p1', { finalizeQa: { timeoutMinutes: 45 } }),
    );
  });

  it('mentions merge queues only in required mode', async () => {
    const { update } = await show({ mode: 'advisory' });
    expect(screen.queryByText(/merge queue/)).toBeNull();
    update({ mode: 'required' });
    expect(screen.getByText(/merge queue/)).toBeInTheDocument();
  });

  it('says what QA will start when nothing is missing', async () => {
    await show({ mode: 'advisory' });
    expect(screen.getByTestId('finalize-qa-readiness')).toHaveTextContent(
      'QA starts the app with the dev server set up in Previews. Its settings were read from main.',
    );
  });

  it.each<[FinalizeQaGapCode, Array<[string, string]>]>([
    [
      'no_environment',
      [
        ['Set up a dev server in Previews', 'previews'],
        ['Add a preview stack in Deployments', 'deployments'],
      ],
    ],
    ['browser_tools_off', [['Turn on browser tools in Agents', 'agents']]],
    ['preview_config_unreadable', [['Open Deployments', 'deployments']]],
  ])('explains %s and links to the page that fixes it', async (code, fixes) => {
    api.getFinalizeQaSetup.mockResolvedValue(setup([code], { configError: 'port is required' }));
    await show({ mode: 'required' });
    const next = screen.getByTestId('finalize-qa-next');
    expect(next).toHaveTextContent(FINALIZE_QA_SKIP_MESSAGES[code]);
    // A run that cannot read the config is not skipped: required mode holds its push.
    expect(screen.getByTestId('finalize-qa-notice-cannot_run')).toHaveTextContent(
      code === 'preview_config_unreadable' ? 'ends without a QA result' : 'Finalize skips it',
    );
    expect(screen.queryByText('port is required') !== null).toBe(
      code === 'preview_config_unreadable',
    );
    for (const [label, page] of fixes) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(onOpenPage).toHaveBeenLastCalledWith(page);
    }
    expect(screen.getByLabelText(/^Off/)).toBeEnabled();
  });

  it('adds a missing QA agent in place and reads the setup again', async () => {
    api.getFinalizeQaSetup.mockResolvedValueOnce(setup(['no_qa_agent']));
    api.addQaAgent.mockResolvedValue({ agentId: 'p1-qa' });
    await show({ mode: 'advisory' });
    fireEvent.click(screen.getByRole('button', { name: 'Add QA agent' }));
    expect(await screen.findByText(/QA starts the app/)).toBeInTheDocument();
    expect(api.addQaAgent).toHaveBeenCalledWith('p1');
    expect(onAgentsChange).toHaveBeenCalled();
  });

  it('says when the setup could not be read, and can try again', async () => {
    api.getFinalizeQaSetup.mockRejectedValueOnce(new Error('offline'));
    await show({ mode: 'advisory' });
    expect(screen.getByRole('alert')).toHaveTextContent('offline');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/QA starts the app/)).toBeInTheDocument();
  });

  it('creates and deletes the Finalize test accounts, ignoring deployed environments', async () => {
    const deployed = { id: 'e0', name: 'Staging', accounts: [{}, {}], purpose: 'deployed' };
    api.listQaEnvironments.mockResolvedValue({ environments: [deployed] });
    api.createQaEnvironment.mockImplementation(async (_p: string, input: any) => ({
      environment: {
        ...input,
        id: 'e1',
        accounts: input.accounts.map((a: object) => ({ ...a, id: 'a1', hasPassword: true })),
      },
    }));
    await show({ mode: 'advisory' });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.change(screen.getByLabelText('Account 1 label'), { target: { value: 'Admin' } });
    fireEvent.change(screen.getByLabelText('Account 1 password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('Test accounts (optional): 1 saved')).toBeInTheDocument();
    expect(api.createQaEnvironment).toHaveBeenCalledWith('p1', {
      purpose: 'finalize',
      name: 'Finalize QA',
      baseUrl: '',
      notes: '',
      accounts: [{ label: 'Admin', username: '', password: 'pw', notes: '' }],
    });

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    api.deleteQaEnvironment.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('button', { name: 'Add' })).toBeInTheDocument();
    expect(api.deleteQaEnvironment).toHaveBeenCalledWith('p1', 'e1');
  });
});
